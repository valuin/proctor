// Speculative shadow pre-execution (`proctor shadow`):
// Triggered after edits (e.g. from editor save or agent PostToolUse hooks), runs affected
// tests/checks at idle QoS in the background directly into proctor's normal CAS/RTS store.
// Newer edits cancel stale shadow runs; foreground runs either hit the completed verdict
// instantly or join the in-flight shadow run via single-flight with zero duplicate work.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { readPackage, tokenizeSimpleCommand } from "./command.ts";
import { sampleMemoryPressure } from "./pressure.ts";
import { gitPlace } from "./runs.ts";
import { readJson, writeAtomic } from "./store.ts";

const ShadowRecord = v.object({
  pid: v.number(),
  token: v.string(),
  worktree: v.string(),
  cmd: v.array(v.string()),
  at: v.number(),
});
type ShadowRecord = v.InferOutput<typeof ShadowRecord>;

const DEFAULT_DEBOUNCE_MS = 350;

function shadowDir(home: string): string {
  return path.join(home, "shadow");
}

function recordPath(home: string, worktree: string): string {
  const id = createHash("sha256").update(worktree).digest("hex").slice(0, 16);
  return path.join(shadowDir(home), `${id}.json`);
}

function killGroup(pid: number): boolean {
  let killed = false;
  try {
    process.kill(-pid, "SIGTERM");
    killed = true;
  } catch {
    try {
      process.kill(pid, "SIGTERM");
      killed = true;
    } catch { /* already dead */ }
  }
  return killed;
}

function defaultShadowCommand(cwd: string): string[] {
  const pkg = readPackage(cwd);
  if (typeof pkg?.scripts?.test === "string") {
    const words = tokenizeSimpleCommand(pkg.scripts.test);
    if (words && words.length > 0) return words;
  }
  return ["bun", "test"];
}

/** Stops all active speculative shadow runs under `home`. */
export function stopShadowRuns(home: string): number {
  const dir = shadowDir(home);
  if (!existsSync(dir)) return 0;
  let stopped = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    const rec = readJson(p, ShadowRecord);
    if (rec && killGroup(rec.pid)) stopped++;
    rmSync(p, { force: true });
  }
  return stopped;
}

/**
 * Handles `proctor shadow`:
 * - `proctor shadow [dir] [--debounce <ms>] [-- <command...>]`  launch/replace background shadow pre-run
 * - `proctor shadow stop`                                       stop all active shadow pre-runs
 * - `proctor shadow --worker ...`                               internal detached worker
 */
export async function shadowCmd(argv: string[], { home, cliFile }: { home: string; cliFile: string }): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: proctor shadow [dir] [--debounce <ms>] [-- <command...>] | proctor shadow stop");
    return;
  }
  if (argv[0] === "stop") {
    const n = stopShadowRuns(home);
    console.log(n > 0 ? `shadow: stopped ${n}` : "No active shadow runs.");
    return;
  }

  // Internal detached worker invoked by the outer launcher below.
  if (argv[0] === "--worker") {
    const dash = argv.indexOf("--");
    const flags = dash >= 0 ? argv.slice(1, dash) : argv.slice(1);
    const cmdArgv = dash >= 0 ? argv.slice(dash + 1) : [];
    const flagOf = (k: string) => { const i = flags.indexOf(k); return i >= 0 ? flags[i + 1] : undefined; };
    const worktree = flagOf("--worktree");
    const cwd = flagOf("--cwd");
    const token = flagOf("--token") ?? "";
    const debounceMs = Math.max(0, Number(flagOf("--debounce") ?? "0") || 0);
    if (!worktree || !cwd || !token || cmdArgv.length === 0) process.exit(2);

    const recFile = recordPath(home, worktree);
    if (debounceMs > 0) await new Promise((r) => setTimeout(r, debounceMs));

    // Bail if a newer edit already superseded this worker.
    const latest = readJson(recFile, ShadowRecord);
    if (!latest || latest.token !== token) process.exit(0);

    // Run proctor in low-QoS background mode (`PROCTOR_ROLE=bg`, `PROCTOR_CAS_QUIET=1`).
    const runner = process.execPath;
    const runArgs = [cliFile, "run", "--tier", "inner", "--", ...cmdArgv];
    const [execBin, execArgs] =
      process.platform === "darwin"
        ? ["taskpolicy", ["-b", runner, ...runArgs]]
        : process.platform === "linux"
          ? ["nice", ["-n", "19", runner, ...runArgs]]
          : [runner, runArgs];

    const child = spawn(execBin, execArgs, {
      cwd,
      stdio: "ignore",
      env: {
        ...process.env,
        PROCTOR_HOME: home,
        PROCTOR_ROLE: "bg",
        PROCTOR_CAS_QUIET: "1",
        PROCTOR_TIER: "inner",
        PROCTOR_JOB: "",
      },
    });
    const forward = (sig: NodeJS.Signals) => { try { child.kill(sig); } catch { /* ignore */ } };
    process.on("SIGTERM", () => forward("SIGTERM"));
    process.on("SIGINT", () => forward("SIGINT"));
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    const cur = readJson(recFile, ShadowRecord);
    if (cur?.token === token) rmSync(recFile, { force: true });
    process.exit(0);
  }

  // Outer launcher: returns immediately (~15 ms) so editor/agent hooks never block.
  const dash = argv.indexOf("--");
  const headArgs = dash >= 0 ? argv.slice(0, dash) : argv;
  let cmdArgv = dash >= 0 ? argv.slice(dash + 1) : [];
  let targetDir = process.cwd();
  let debounceMs = DEFAULT_DEBOUNCE_MS;

  for (let i = 0; i < headArgs.length; i++) {
    const a = headArgs[i]!;
    if (a === "--debounce") {
      const val = Number(headArgs[++i]);
      if (Number.isFinite(val) && val >= 0) debounceMs = val;
    } else if (!a.startsWith("-")) {
      targetDir = path.resolve(a);
    }
  }

  const place = gitPlace(targetDir);
  if (!place?.worktree) return;
  if (sampleMemoryPressure({ home }).tier === "critical") return;
  if (cmdArgv.length === 0) cmdArgv = defaultShadowCommand(targetDir);

  const recFile = recordPath(home, place.worktree);
  const prev = readJson(recFile, ShadowRecord);
  if (prev && prev.pid > 0) killGroup(prev.pid);

  mkdirSync(shadowDir(home), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // Write the token BEFORE spawning so a 0 ms debounce worker never races the record file.
  writeAtomic(recFile, JSON.stringify({ pid: 0, token, worktree: place.worktree, cmd: cmdArgv, at: Date.now() } satisfies ShadowRecord));
  const child = spawn(
    process.execPath,
    [cliFile, "shadow", "--worker", "--worktree", place.worktree, "--cwd", targetDir, "--token", token, "--debounce", String(debounceMs), "--", ...cmdArgv],
    {
      cwd: targetDir,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PROCTOR_HOME: home },
    },
  );
  child.unref();
  if (child.pid) {
    const cur = readJson(recFile, ShadowRecord);
    if (cur?.token === token) {
      writeAtomic(recFile, JSON.stringify({ pid: child.pid, token, worktree: place.worktree, cmd: cmdArgv, at: cur.at } satisfies ShadowRecord));
    }
  }
}
