import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { keeperAlive, spawnTree, startOf } from "../src/tree.js";

const env = process.env;

const gone = async (alive: () => boolean) => {
  for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(20);
  return !alive();
};

const pidRuns = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a tree pipes its output and settles with its exit code", async () => {
  const tree = spawnTree(["sh", "-c", "echo out; echo err >&2; exit 3"], { env, stdio: "pipe" });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  tree.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
  tree.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
  const exit = await tree.exited;
  expect(exit).toEqual({ code: 3, signal: null, usage: {} });
  expect(Buffer.concat(out).toString()).toBe("out\n");
  expect(Buffer.concat(err).toString()).toBe("err\n");
});

test("a command that cannot start has no keeper and settles with 127", async () => {
  const tree = spawnTree(["/nonexistent/proctor-tree-test"], { env, stdio: "pipe" });
  expect(tree.keeper).toBeUndefined();
  expect((await tree.exited).code).toBe(127);
  tree.stop();
});

test("stopping a tree reaches the processes its command started", async () => {
  const tree = spawnTree(["sh", "-c", "sleep 30 & echo $!; wait"], { env, stdio: "pipe" });
  const grandchild = await new Promise<number>((resolve) => tree.stdout?.once("data", (chunk: Buffer) => resolve(Number(chunk.toString()))));
  expect(pidRuns(grandchild)).toBe(true);
  const keeper = tree.keeper;
  if (!keeper) throw new Error("no keeper");
  expect(keeperAlive(keeper)).toBe(true);
  tree.stop("SIGTERM");
  expect((await tree.exited).signal).toBe("SIGTERM");
  expect(await gone(() => pidRuns(grandchild))).toBe(true);
  expect(await gone(() => keeperAlive(keeper))).toBe(true);
});

test.if(process.platform !== "win32")("a process started during cancellation cannot hold a stopped tree's pipes open", async () => {
  // Model a fork racing the signal to the process group. The new child has
  // inherited the pipe, but wasn't in the group when the first signal arrived.
  const script = `
    process.once("SIGTERM", () => {
      require("node:child_process").spawn("sleep", ["4"], { stdio: "inherit" });
      process.kill(process.pid, "SIGTERM");
    });
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const tree = spawnTree(["node", "-e", script], { env, stdio: "pipe" });
  await new Promise((resolve) => tree.stdout!.once("data", resolve));
  const start = performance.now();
  tree.stop("SIGTERM");
  expect((await tree.exited).signal).toBe("SIGTERM");
  expect(performance.now() - start).toBeLessThan(2000);
});

test("a tree reports its peak memory and mean cores, and nothing when it ends before the first look", async () => {
  const long = await spawnTree(["sh", "-c", "sleep 1.5"], { env, stdio: "inherit", usage: true }).exited;
  expect(long.usage.peakRssMb).toBeGreaterThan(0);
  expect(long.usage.avgCores).toBeGreaterThanOrEqual(0);
  const short = await spawnTree(["true"], { env, stdio: "inherit", usage: true }).exited;
  expect(short.usage).toEqual({});
});

test("usage counts a process that left the command's group", async () => {
  const busy = `const end = Date.now() + 2500; while (Date.now() < end);`;
  const parent = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(busy)}], { detached: true, stdio: "ignore" }).on("exit", () => process.exit(0))`;
  const { usage } = await spawnTree(["node", "-e", parent], { env, stdio: "ignore", usage: true }).exited;
  expect(usage.avgCores).toBeGreaterThan(0);
});

const priOf = (pid: number) => spawnSync("ps", ["-o", "pri=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
/** Starts a tree with a process in its own group, puts both in the background and gives their pids. */
const demoted = async (lift: (() => boolean) | undefined) => {
  const script = `const c = require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000)`;
  const tree = spawnTree(["node", "-e", script], { env, stdio: "pipe", usage: true, lift });
  const child = await new Promise<number>((resolve) => tree.stdout?.once("data", (chunk: Buffer) => resolve(Number(chunk.toString()))));
  const keeper = tree.keeper;
  if (!keeper || !("group" in keeper)) throw new Error("expected a group keeper");
  const pids = [keeper.group, child];
  for (const pid of pids) spawnSync("/usr/sbin/taskpolicy", ["-b", "-p", String(pid)]);
  return { pids, end: async () => (process.kill(child, "SIGKILL"), tree.stop("SIGKILL"), (await tree.exited).usage) };
};

test.if(process.platform === "darwin")("lift puts a tree another program moved to the background back at normal priority", async () => {
  const { pids, end } = await demoted(() => true);
  for (let i = 0; i < 80 && pids.some((pid) => priOf(pid) === "4"); i++) await Bun.sleep(50);
  expect(pids.map(priOf)).not.toContain("4");
  await end();
});

test.if(process.platform === "darwin")("without lift, or while it says no, the tree stays in the background and usage says so", async () => {
  for (const lift of [undefined, () => false]) {
    const { pids, end } = await demoted(lift);
    await Bun.sleep(1_500);
    expect(pids.map(priOf)).toEqual(["4", "4"]);
    expect((await end()).throttled).toBeGreaterThan(0);
  }
});

test("a process keeper lives only while a process with its pid runs that started no later than it says", async () => {
  const tree = spawnTree(["sleep", "30"], { env, stdio: "pipe" });
  const keeper = tree.keeper;
  if (!keeper || !("group" in keeper)) throw new Error("expected a group keeper");
  const pid = keeper.group;
  try {
    await Bun.sleep(1_100);
    const start = startOf(pid);
    expect(Math.abs(start - Date.now())).toBeLessThan(5_000);
    expect(keeperAlive({ pid, start })).toBe(true);
    expect(keeperAlive({ pid, start: 0 })).toBe(true);
    // A keeper written before this process started names a dead process that had its pid.
    expect(keeperAlive({ pid, start: start - 60_000 })).toBe(false);
  } finally {
    tree.stop("SIGKILL");
  }
  await tree.exited;
  expect(await gone(() => keeperAlive({ pid, start: 0 }))).toBe(true);
  expect(startOf(pid)).toBe(0);
  expect(keeperAlive({ group: 0 })).toBe(false);
});

// The Windows adapter, driven through the POSIX stand-in for proctor-helper. What only a real
// Job Object proves (kill on helper death, no breakaway, .cmd resolution) is not covered here.
describe("through proctor-helper", () => {
  const fake = path.join(import.meta.dir, "..", "native", "fake-helper.mjs");
  beforeAll(() => {
    process.env.PROCTOR_HELPER = fake;
  });
  afterAll(() => {
    delete process.env.PROCTOR_HELPER;
  });

  test("the helper is the keeper, and the tree pipes its output and settles with its exit code", async () => {
    const tree = spawnTree(["sh", "-c", "echo out; sleep 0.3; exit 3"], { env, stdio: "pipe" });
    const keeper = tree.keeper;
    if (!keeper || !("pid" in keeper)) throw new Error("expected a process keeper");
    expect(keeperAlive(keeper)).toBe(true);
    const out: Buffer[] = [];
    tree.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    expect(await tree.exited).toEqual({ code: 3, signal: null, usage: {} });
    expect(Buffer.concat(out).toString()).toBe("out\n");
    expect(await gone(() => keeperAlive(keeper))).toBe(true);
  });

  test("a stop request reaches the processes the command started", async () => {
    const tree = spawnTree(["sh", "-c", "sleep 30 & echo $!; wait"], { env, stdio: "pipe" });
    const grandchild = await new Promise<number>((resolve) => tree.stdout?.once("data", (chunk: Buffer) => resolve(Number(chunk.toString()))));
    tree.stop("SIGTERM");
    const exit = await tree.exited;
    expect(exit.code).toBeGreaterThan(0);
    expect(await gone(() => pidRuns(grandchild))).toBe(true);
  });

  test("a stop request sent before the channel connects still stops the tree", async () => {
    const tree = spawnTree(["sleep", "30"], { env, stdio: "ignore" });
    tree.stop("SIGKILL");
    expect((await tree.exited).code).toBe(128 + 9);
  });

  test("usage comes from the helper's exit event, and only when asked for", async () => {
    expect((await spawnTree(["true"], { env, stdio: "ignore", usage: true }).exited).usage).toEqual({ peakRssMb: 0, avgCores: 0 });
    expect((await spawnTree(["true"], { env, stdio: "ignore" }).exited).usage).toEqual({});
  });

  /**
   * Runs `argv` as a tree in a fresh Node process, which exits 13 if `exited` is left
   * unsettled when its event loop drains. `breakChannel` destroys the control socket with
   * ECONNRESET once it connects, as a broken pipe does on Windows.
   */
  const settleInNode = (argv: string[], { helper = fake, breakChannel = false }: { helper?: string; breakChannel?: boolean } = {}) => {
    const script = `import net from "node:net";
if (${breakChannel}) {
  const connect = net.connect;
  net.connect = (...args) => {
    const socket = connect(...args);
    socket.once("connect", () => setTimeout(() => socket.destroy(Object.assign(new Error("reset"), { code: "ECONNRESET" })), 50));
    return socket;
  };
}
const { spawnTree } = await import(${JSON.stringify(path.join(import.meta.dir, "..", "src", "tree.js"))});
const exit = await spawnTree(${JSON.stringify(argv)}, { env: process.env, stdio: "ignore", usage: true }).exited;
process.stdout.write(String(exit.code));`;
    const res = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, PROCTOR_HELPER: helper } });
    return { code: res.stdout, status: res.status };
  };

  test("a helper that exits before its channel connects still settles the tree", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "proctor-early-helper-"));
    const early = path.join(dir, "early-helper.mjs");
    writeFileSync(early, "#!/usr/bin/env node\nprocess.exit(127);\n");
    chmodSync(early, 0o755);
    try {
      expect(settleInNode(["true"], { helper: early })).toEqual({ code: "127", status: 0 });
      expect(settleInNode(["/nonexistent/proctor-tree-test"])).toEqual({ code: "127", status: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a channel that breaks once connected loses only the exit event", () => {
    expect(settleInNode(["sleep", "0.5"], { breakChannel: true })).toEqual({ code: "0", status: 0 });
  });

  test("startOf asks the helper", () => {
    expect(Math.abs(startOf(process.pid) - performance.timeOrigin)).toBeLessThan(2_000);
    expect(startOf(999_999_999)).toBe(0);
  });
});
