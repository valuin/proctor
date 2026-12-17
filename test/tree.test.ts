import { expect, test } from "bun:test";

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

test("a tree reports its peak memory and mean cores, and nothing when it ends before the first look", async () => {
  const long = await spawnTree(["sh", "-c", "sleep 1.5"], { env, stdio: "inherit", usage: true }).exited;
  expect(long.usage.peakRssMb).toBeGreaterThanOrEqual(0);
  expect(long.usage.avgCores).toBeGreaterThanOrEqual(0);
  const short = await spawnTree(["true"], { env, stdio: "inherit", usage: true }).exited;
  expect(short.usage).toEqual({});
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
