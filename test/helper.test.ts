import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

import { controlPath, helperPath } from "../src/helper.js";

const ROOT = path.join(import.meta.dir, "..");
const FAKE = path.join(ROOT, "native", "fake-helper.mjs");

test("PROCTOR_HELPER names the binary before any package", () => {
  expect(helperPath({ PROCTOR_HELPER: "C:\\tools\\proctor-helper.exe" }, "win32", "x64")).toBe(
    "C:\\tools\\proctor-helper.exe",
  );
});

test("without the platform package there is no helper", () => {
  expect(helperPath({}, "win32", "ia32")).toBeUndefined();
});

test("the control channel is a named pipe on Windows and a socket elsewhere", () => {
  expect(controlPath("job-1", "win32")).toBe("\\\\.\\pipe\\job-1");
  expect(controlPath("job-1", "linux").endsWith(`${path.sep}job-1.sock`)).toBe(true);
});

test("platform packages, optionalDependencies and the crate share one version", () => {
  const root = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const packages = readdirSync(path.join(ROOT, "npm"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => JSON.parse(readFileSync(path.join(ROOT, "npm", d.name, "package.json"), "utf8")));
  expect(Object.fromEntries(packages.map((p) => [p.name, p.version]))).toEqual(root.optionalDependencies);
  for (const p of packages) {
    expect(p.version).toBe(root.version);
    expect(p.name).toBe(`@valuinn/proctor-${p.os[0]}-${p.cpu[0]}`);
  }
  const crate = readFileSync(path.join(ROOT, "native", "Cargo.toml"), "utf8");
  expect(crate).toContain(`\nversion = "${root.version}"\n`);
});

function fake(args: string[]) {
  const child = spawn("node", [FAKE, ...args], { stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, exited };
}

test.skipIf(process.platform === "win32")("the fake helper passes exit codes through", async () => {
  expect(await fake(["run", "--", "sh", "-c", "exit 7"]).exited).toBe(7);
  expect(await fake(["run", "--", "proctor-no-such-command"]).exited).toBe(127);
  expect(await fake(["run", "sh"]).exited).toBe(125);
});

test.skipIf(process.platform === "win32")("the fake helper reports started and exit, and stops the group", async () => {
  const name = `proctor-fake-${process.pid}-${Date.now()}`;
  const { exited } = fake(["run", "--usage", "--control", name, "--", "sh", "-c", "sleep 30 & sleep 30"]);
  let socket: net.Socket | undefined;
  for (let i = 0; i < 100 && !socket; i++) {
    socket = await new Promise<net.Socket | undefined>((resolve) => {
      const s = net.connect(controlPath(name));
      s.once("connect", () => resolve(s));
      s.once("error", () => setTimeout(() => resolve(undefined), 20));
    });
  }
  if (!socket) throw new Error("could not connect to the fake helper");
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const next = async () => {
    const line = await lines.next();
    if (line.done) throw new Error("the control channel closed early");
    return JSON.parse(line.value);
  };
  const started = await next();
  expect(started).toEqual({ event: "started", pid: expect.any(Number) });
  socket.write(`${JSON.stringify({ op: "stop", graceMs: 200 })}\n`);
  const exit = await next();
  expect(exit).toMatchObject({ event: "exit", peakMemMb: 0, cpuMs: 0, wallMs: expect.any(Number) });
  expect(await exited).toBe(exit.code);
  expect(() => process.kill(-started.pid, 0)).toThrow();
});
