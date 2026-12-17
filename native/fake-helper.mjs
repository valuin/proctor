#!/usr/bin/env node
// A stand-in for proctor-helper on macOS and Linux, so the JS side of docs/helper-protocol.md can
// be exercised without Windows: point PROCTOR_HELPER at this file. It speaks the same protocol
// (subcommands, options, exit codes, control messages) over a Unix socket at controlPath(name),
// but holds the tree as a process group instead of a Job Object:
//
// - "the whole tree" is the command's process group, so a descendant that calls setsid escapes;
// - stop sends SIGTERM to the group (the stand-in for CTRL_BREAK_EVENT), then SIGKILL after graceMs;
// - killing this process does NOT kill the tree (no kill-on-close);
// - --usage reports peakMemMb and cpuMs as 0; --background is accepted and ignored;
// - health fills commit fields with 0 and derives ticks from os.cpus().
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { createInterface } from "node:readline";
import { controlPath } from "../src/helper.js";

const NOT_FOUND = 127;
const CANNOT_START = 126;
const HELPER_FAILED = 125;

const [subcommand, ...args] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`proctor-helper (fake): ${message}\n`);
  process.exit(HELPER_FAILED);
}

if (subcommand === "start-time") {
  const pid = Number(args[0]);
  if (!Number.isInteger(pid) || pid <= 0) fail("start-time needs a pid");
  let ms = 0;
  try {
    const lstart = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    ms = Date.parse(lstart) || 0;
  } catch {}
  process.stdout.write(`${ms}\n`);
} else if (subcommand === "health") {
  const ticks = { idle: 0, kernel: 0, user: 0 };
  for (const { times } of os.cpus()) {
    ticks.idle += times.idle * 10_000;
    ticks.kernel += (times.sys + times.idle) * 10_000;
    ticks.user += (times.user + times.nice) * 10_000;
  }
  process.stdout.write(
    `${JSON.stringify({
      totalBytes: os.totalmem(),
      availBytes: os.freemem(),
      commitTotalBytes: 0,
      commitLimitBytes: 0,
      idleTicks: ticks.idle,
      kernelTicks: ticks.kernel,
      userTicks: ticks.user,
    })}\n`,
  );
} else if (subcommand === "run") {
  run(args);
} else {
  fail("usage: run [--usage] [--background] [--control <name>] -- <argv...> | start-time <pid> | health");
}

function run(args) {
  const opts = { usage: false, control: undefined, argv: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--usage") opts.usage = true;
    else if (arg === "--background") continue;
    else if (arg === "--control") {
      opts.control = args[++i];
      if (!opts.control) fail("--control needs a pipe name");
    } else if (arg === "--") {
      opts.argv = args.slice(i + 1);
      break;
    } else fail(`unknown option ${arg}; put the command after --`);
  }
  if (opts.argv.length === 0) fail("no command after --");
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});

  const startedAt = Date.now();
  /** @type {Set<net.Socket>} */
  const clients = new Set();
  let pid;
  let stopping = false;
  const socketPath = opts.control === undefined ? undefined : controlPath(opts.control);

  const server =
    socketPath &&
    net.createServer((socket) => {
      clients.add(socket);
      socket.on("close", () => clients.delete(socket));
      socket.on("error", () => clients.delete(socket));
      if (pid !== undefined) socket.write(`${JSON.stringify({ event: "started", pid })}\n`);
      createInterface({ input: socket }).on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (message?.op === "stop") stop(Math.max(0, Number(message.graceMs) || 0));
      });
    });

  function signalGroup(signal) {
    try {
      process.kill(-pid, signal);
    } catch {}
  }

  function stop(graceMs) {
    if (pid === undefined) return;
    if (graceMs === 0) return signalGroup("SIGKILL");
    if (!stopping) signalGroup("SIGTERM");
    stopping = true;
    setTimeout(() => signalGroup("SIGKILL"), graceMs).unref();
  }

  function groupAlive() {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      return /** @type {NodeJS.ErrnoException} */ (e).code === "EPERM";
    }
  }

  function start() {
    const child = spawn(opts.argv[0], opts.argv.slice(1), { detached: true, stdio: "inherit" });
    child.on("error", (e) => {
      process.stderr.write(`proctor-helper (fake): cannot start ${opts.argv[0]}: ${e.message}\n`);
      finish(/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT" ? NOT_FOUND : CANNOT_START, false);
    });
    child.on("spawn", () => {
      pid = child.pid;
      for (const socket of clients) socket.write(`${JSON.stringify({ event: "started", pid })}\n`);
    });
    child.on("exit", (code, signal) => {
      const exitCode = code ?? 128 + (os.constants.signals[/** @type {NodeJS.Signals} */ (signal)] ?? 0);
      const poll = setInterval(() => {
        if (groupAlive()) return;
        clearInterval(poll);
        finish(exitCode, true);
      }, 50);
    });
  }

  async function finish(code, started) {
    if (started) {
      const event = { event: "exit", code };
      if (opts.usage) Object.assign(event, { peakMemMb: 0, cpuMs: 0 });
      Object.assign(event, { wallMs: Date.now() - startedAt });
      const line = `${JSON.stringify(event)}\n`;
      const flushed = [...clients].map((socket) => new Promise((resolve) => socket.end(line, () => resolve(undefined))));
      await Promise.race([Promise.all(flushed), new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
    if (socketPath) rmSync(socketPath, { force: true });
    process.exit(code);
  }

  if (!server) return start();
  server.on("error", (e) => fail(`control socket ${socketPath}: ${e.message}`));
  server.listen(socketPath, start);
}
