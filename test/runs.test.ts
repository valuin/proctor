import { afterEach, beforeEach, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { hasMemoryRoom } from "../src/pressure.ts";
import { takeSlot } from "../src/slots.js";
import { configOf } from "../src/config.ts";
import {
  admissionLaneOf,
  armOf,
  commandFor,
  commandTimes,
  formatDemand,
  gitPlace,
  goThreadsFor,
  injectBunParallel,
  laneOf,
  lightTimedRun,
  recordCmdDuration,
  repoConfigOf,
  roleOf,
  scriptDemand,
  scriptHistory,
  shortTimedTest,
  slotPolicyForLane,
  timedTestHistory,
} from "../src/runs.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
let home: string;
let repo: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git("worktree", "add", "-q", path.join(repo, "wt"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

const logged = () =>
  readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("a linked worktree is background, the main checkout foreground, and PROCTOR_ROLE wins", () => {
  expect(roleOf(gitPlace(repo), {})).toBe("fg");
  expect(roleOf(gitPlace(path.join(repo, "wt")), {})).toBe("bg");
  expect(roleOf(gitPlace(path.join(repo, "wt")), { PROCTOR_ROLE: "fg" })).toBe("fg");
  expect(roleOf(undefined, {})).toBe("fg");
});

test("PROCTOR_CLAMP defaults to off, and hourly opt-in shares an arm per hour", () => {
  const at = (h: number, m: number) => new Date(2026, 10, 27, h, m);
  // Default is unclamped so active verification runs are never starved by taskpolicy.
  expect(armOf(at(0, 0), {})).toBe("none");
  expect(armOf(at(12, 0), {})).toBe("none");
  for (let h = 0; h < 24; h++) {
    expect(armOf(at(h, 0), { PROCTOR_CLAMP: "hourly" })).toBe(armOf(at(h, 59), { PROCTOR_CLAMP: "hourly" }));
  }
  const arms = new Set(Array.from({ length: 48 }, (_, h) => armOf(at(h, 0), { PROCTOR_CLAMP: "hourly" })));
  expect(arms).toEqual(new Set(["clamp", "none"]));
  expect(armOf(at(0, 0), { PROCTOR_CLAMP: "on" })).toBe("clamp");
  expect(armOf(at(0, 0), { PROCTOR_CLAMP: "off" })).toBe("none");
});

test("2-lane classification separates fast checks from heavy test/e2e runs", () => {
  expect(laneOf(invocationOf(["bun", "run", "check"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["/opt/homebrew/bin/bun", "run", "lint"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["bun", "run", "typecheck"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["oxlint", "src"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["tsrs"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["tsgo", "--noEmit"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["bun", "run", "knip"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["bunx", "knip"]), {})).toBe("fast");
  expect(laneOf(invocationOf(["bun", "run", "build"]), {})).toBe("heavy");

  expect(laneOf(invocationOf(["bun", "test"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "test", "foo.test.ts"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "test"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "test:affected"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "e2e"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "e2e:smoke"]), {})).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "test"]), { PROCTOR_LANE: "fast" })).toBe("fast");
});

test.each([
  // [argv, tool, script, launched tool, lane]
  [["C:\\Program Files\\bun\\bun.exe", "run", "typecheck"], "bun", "typecheck", undefined, "fast"],
  [["C:\\x\\Bun.EXE", "test"], "bun", undefined, undefined, "heavy"],
  [["D:\\repo\\node_modules\\.bin\\tsc.cmd", "--noEmit"], "tsc", undefined, "tsc", "fast"],
  [["TSC.CMD", "-p", "."], "tsc", undefined, "tsc", "fast"],
  [["C:/tools/npx.cmd", "--yes", "eslint.cmd", "."], "npx", undefined, "eslint", "fast"],
  [["bunx.exe", "--bun", "Vitest.ps1", "run"], "bunx", undefined, "vitest", "heavy"],
  [["C:\\pnpm.bat", "exec", "biome", "check"], "pnpm", undefined, "biome", "fast"],
  [["C:\\bun.exe", "--filter", "web", "run", "lint:css"], "bun", "lint:css", undefined, "fast"],
  [["yarn.cmd", "oxlint"], "yarn", undefined, "oxlint", "fast"],
  [["/usr/local/bin/bun", "run", "dev"], "bun", "dev", undefined, "heavy"],
  [["C:\\x\\bun.exe", "install"], "bun", undefined, undefined, "heavy"],
] as const)("%j reads as tool %s, script %s, launching %s, in the %s lane", (argv, tool, script, launched, lane) => {
  const inv = invocationOf([...argv]);
  expect(inv.argv[0]).toBe(argv[0]);
  expect(inv.tool).toBe(tool);
  expect(inv.script?.name).toBe(script);
  expect(inv.launches?.tool).toBe(launched);
  expect(laneOf(inv, {})).toBe(lane);
});

test("Windows paths cache and expand like their POSIX names", () => {
  expect(invocationOf(["C:\\x\\npx.cmd", "playwright", "test"]).e2e).toBe(true);
  expect(injectBunParallel(invocationOf(["C:\\x\\bun.exe", "test"]), 4)).toEqual(["C:\\x\\bun.exe", "test", "--parallel=4"]);
});

test("a repo's declared lane and a slow run history override a fast script name", () => {
  expect(invocationOf(["bun", "run", "check"]).script?.name).toBe("check");
  expect(invocationOf(["bun", "run", "--filter", "x", "check:affected"]).script?.name).toBe("check:affected");
  expect(invocationOf(["bun", "test"]).script?.name).toBeUndefined();

  // Declared by the repository: wins over the name and the history.
  expect(laneOf(invocationOf(["bun", "run", "check"]), {}, { lanes: { check: "heavy" } })).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "check"]), {}, { lanes: { check: "fast" }, typicalMs: 600_000 })).toBe("fast");
  // A whole-repo check that usually takes minutes is heavy; a 3 s one stays fast.
  expect(laneOf(invocationOf(["bun", "run", "check"]), {}, { typicalMs: 658_000 })).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "check"]), {}, { typicalMs: 3_000 })).toBe("fast");
  // The diff-scoped fast path stays fast however long a big diff once made it.
  expect(laneOf(invocationOf(["bun", "run", "check:affected"]), {}, { typicalMs: 120_000 })).toBe("fast");
  // History never demotes a heavy name, and PROCTOR_LANE still wins.
  expect(laneOf(invocationOf(["bun", "run", "test:affected"]), {}, { typicalMs: 1_000 })).toBe("heavy");
  expect(laneOf(invocationOf(["bun", "run", "check"]), { PROCTOR_LANE: "fast" }, { lanes: { check: "heavy" } })).toBe("fast");
});

test("commandTimes takes the middle of a command's recent real runs in one repo", () => {
  const log = path.join(home, "runs.jsonl");
  const row = (repo: string, cmd: string, ms: number, cas = "miss") => JSON.stringify({ repo, cmd, ms, cas, exit: 0 });
  writeFileSync(
    log,
    [
      row("peg", "bun run check", 600_000),
      // Counting either pair of decoys would move the median.
      row("peg", "bun run check", 1_000, "hit"),
      row("peg", "bun run check", 1_000, "hit"),
      row("peg", "bun run check", 1_000, "joined"),
      row("peg", "bun run check", 1_000, "joined"),
      row("other", "bun run check", 2_000),
      row("peg", "bun run check", 400_000),
      row("peg", "bun run check:affected", 5_000),
      row("peg", "bun run check:affected", 5_000),
      row("peg", "bun run check", 700_000),
    ].join("\n") + "\n",
  );
  expect(commandTimes(log, { repo: "peg", cmd: "bun run check" }).local).toBe(600_000);
  expect(commandTimes(log, { repo: "other", cmd: "bun run check" }).local).toBeUndefined();
  expect(commandTimes(path.join(home, "missing.jsonl"), { repo: "peg", cmd: "bun run check" }).local).toBeUndefined();
});

test("a replayed pass doesn't cost the index the other commands' durations", () => {
  const log = path.join(home, "runs.jsonl");
  const index = path.join(home, "cmd-medians.json");
  writeFileSync(log, "");
  for (const ms of [4_000, 5_000, 6_000]) recordCmdDuration(log, { repo: "peg", cmd: "bun run lint", ms, exit: 0 });
  // A hit is logged after the last recorded duration, so the log is newer than the index.
  writeFileSync(log, `${JSON.stringify({ repo: "peg", cmd: "bun run lint", ms: 0, cas: "hit" })}\n`);
  utimesSync(index, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

  expect(commandTimes(log, { repo: "peg", cmd: "bun run check" }).local).toBeUndefined();
  expect(commandTimes(log, { repo: "peg", cmd: "bun run lint" }).local).toBe(5_000);
});

test("local and remote estimates stay separate by workspace package in the index and log tail", () => {
  const log = path.join(home, "runs.jsonl");
  const job = { repo: "shop", cmd: "bun test", dir: "api" };
  const sample = { ...job, worktree: "/one", cwd: "/one/api", exit: 0, cas: "bypass", ms: 420 };
  const remote = { ...sample, remote: "full", prepareMs: 200, ms: 5000 };
  const noise = [
    { ...sample, cwd: "/one/web", ms: 60000 }, { ...sample, cas: "partial", ms: 1 },
    { ...sample, exit: undefined, ms: 2 }, { ...sample, casVerify: "mismatch", ms: 12 }, { ...sample, tier: "gate" as const, ms: 62000 },
    { ...sample, exit: 1, ms: 3 }, { ...remote, remote: "hybrid", ms: 20 },
    { ...remote, exit: 75, fallback: "local", ms: 20 }, { ...remote, split: {}, ms: 20 },
    { ...remote, cas: "hit", ms: 1 }, { ...remote, cas: "joined", ms: 4 },
  ];
  const rows = Array.from({ length: 3 }, () => [sample, remote, ...noise]).flat();
  writeFileSync(log, rows.map((row) => JSON.stringify(row)).join("\n"));
  // A pre-upgrade index mixes sites and packages.
  writeFileSync(path.join(home, "cmd-medians.json"), JSON.stringify({ ["shop\0bun test"]: [1, 2, 3] }));
  const check = () => {
    expect(commandTimes(log, job).local).toBe(420);
    expect(commandTimes(log, { ...job, tier: "gate" }).local).toBe(62000);
    expect(commandTimes(log, job, true).remote).toBe(5200);
    expect(commandTimes(log, { ...job, dir: "web" }).local).toBe(60000);
    expect(commandTimes(log, { ...job, dir: "" }).local).toBeUndefined();
  };
  check();
  writeFileSync(log, "");
  writeFileSync(path.join(home, "cmd-medians.json"), "{}");
  for (const row of rows) recordCmdDuration(log, row);
  check();
});

test("overflow finds a sparse package behind unrelated failures and warms both site medians", () => {
  const log = path.join(home, "runs.jsonl");
  const cmd = { repo: "school", cmd: "bun test", dir: "packages/domain" };
  const local = { ...cmd, worktree: "/one", cwd: "/one/packages/domain", ms: 207, exit: 0 };
  const rows = [local, { ...local, remote: "queued", prepareMs: 100, ms: 9320 }];
  const noise = JSON.stringify({ cwd: "/", cmd: "bun run check", exit: 1, padding: "x".repeat(960) }) + "\n";
  writeFileSync(log, rows.map((r) => JSON.stringify(r) + "\n").join("").repeat(3) + noise.repeat(4800));
  expect(commandTimes(log, cmd).local).toBeUndefined();
  expect(commandTimes(log, cmd, true)).toEqual({ local: 207, remote: 9420 });
  writeFileSync(log, "");
  expect(commandTimes(log, cmd, true)).toEqual({ local: 207, remote: 9420 });
});

test("a heavy command that has been short waits in the fast lane, except a browser or diff-scoped run", () => {
  const lane = (cmd: string[], ms: number | undefined) => admissionLaneOf(invocationOf(cmd), laneOf(invocationOf(cmd), {}), () => ms);
  expect(lane(["npm", "test"], 2_000)).toBe("fast");
  expect(lane(["npm", "test"], 16_000)).toBe("heavy");
  expect(lane(["npm", "test"], undefined)).toBe("heavy");
  expect(lane(["bun", "run", "test:affected"], 2_000)).toBe("heavy");
  expect(lane(["bunx", "playwright", "test"], 2_000)).toBe("heavy");
});

test("only the report destination varies in a timed Bun test's history", () => {
  const prefix = ["/usr/bin/time", "-l", "-o", "a", "bun"];
  const key = timedTestHistory([...prefix, "test", "one two"], "pkg", {}, { PROCTOR_SLOTS: "auto" })?.();
  expect(key).toBeDefined();
  expect(timedTestHistory([...prefix, "test", "one", "two"], "pkg", {}, { PROCTOR_SLOTS: "auto" })?.()).not.toBe(key);
  expect(timedTestHistory([...prefix, "test", "one two"], "other", {}, { PROCTOR_SLOTS: "auto" })?.()).not.toBe(key);
  for (const name of ["build", "test:affected", "test:e2e", "test:playwright", "test:pinned"]) {
    expect(timedTestHistory([...prefix, "run", name], "", { "test:pinned": "heavy" }, { PROCTOR_SLOTS: "auto" })).toBeUndefined();
  }
  const log = path.join(home, "runs.jsonl");
  writeFileSync(log, "");
  const record = (ms: number) => recordCmdDuration(log, { repo, cmd: "same report", ms, exit: 0 }, { key: key!, light: true });
  record(500);
  record(600);
  expect(shortTimedTest(log, repo, key!)).toBe(false);
  record(15_000);
  expect(shortTimedTest(log, repo, key!)).toBe(true);
  expect(shortTimedTest(log, "other", key!)).toBe(false);
  expect(commandTimes(log, { repo, cmd: "same report" }).local).toBe(600);
  record(15_001);
  expect(shortTimedTest(log, repo, key!)).toBe(false);
});

test("backfill needs a light history and an automatic fast pool", () => {
  const argv = ["/usr/bin/time", "-l", "-o", "out", "bun", "run", "test:screens"];
  for (const env of [{ PROCTOR_BACKFILL: "off" }, { PROCTOR_FAST_SLOTS: "4" }, { PROCTOR_FAST_SLOTS: "off" }]) {
    expect(timedTestHistory(argv, "", {}, { PROCTOR_SLOTS: "auto", ...env })).toBeUndefined();
  }
  const key = timedTestHistory(argv, "", {}, { PROCTOR_SLOTS: "auto" })!();
  expect(timedTestHistory(argv, "", {}, { PROCTOR_SLOTS: "auto", PWD: "/different" })?.()).toBe(key);
  const changed = timedTestHistory(argv, "", {}, { PROCTOR_SLOTS: "auto", TEST_WORKERS: "many-workers" })?.();
  expect(changed).not.toBe(key);
  expect(changed).not.toContain("many-workers");
  const log = path.join(home, "runs.jsonl");
  writeFileSync(log, "");
  const run = { repo, cmd: "timed", ms: 650, exit: 0 };
  for (let i = 0; i < 3; i++) recordCmdDuration(log, run, { key, light: true });
  expect(shortTimedTest(log, repo, key)).toBe(true);
  recordCmdDuration(log, run, { key, light: false });
  expect(shortTimedTest(log, repo, key)).toBe(false);
});

test("predicted work needs spare memory and cannot cross a pressure threshold", () => {
  const gb = 1024 ** 3;
  const stable = { level: 1, totalMemBytes: 16 * gb, compressedRatio: 0.16, tier: "elevated" as const, swapoutsPerSec: 0, compressionsPerSec: 0 };
  expect(hasMemoryRoom(stable, gb, 256)).toBe(true);
  expect(hasMemoryRoom(stable, gb, 513)).toBe(false);
  expect(hasMemoryRoom(stable, 3 * gb, 1024)).toBe(false);
  expect(hasMemoryRoom({ ...stable, swapoutsPerSec: 1 }, gb, 256)).toBe(false);
  expect(hasMemoryRoom({ ...stable, compressionsPerSec: 2000 }, gb, 256)).toBe(false);
  expect(hasMemoryRoom({ ...stable, tier: "warn", compressedRatio: 0.23 }, gb, 256)).toBe(false);
});

test("only bounded local formatter inputs get a cold prediction", () => {
  const predict = (...args: string[]) => formatDemand(["bunx", "oxfmt", ...args], repo);
  writeFileSync(path.join(repo, "one.ts"), "const x=1");
  expect(predict("--write", "one.ts")).toBeUndefined();
  mkdirSync(path.join(repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(path.join(repo, "node_modules/.bin/oxfmt"), "");
  expect(predict("--check", "one.ts")).toEqual({ cores: 2, rssMb: 256 });
  writeFileSync(path.join(repo, "two.js"), Buffer.alloc(256 * 1024));
  expect(predict("--write", "two.js")).toBeDefined();
  for (const args of [[], ["."], ["*.ts"], ["missing.ts"], ["--ignore-path", "one.ts"], ["one.ts", "two.js"], Array(5).fill("one.ts")]) {
    expect(predict("--write", ...args)).toBeUndefined();
  }
});

test("direct scripts need two fresh, complete, light observations of the same input", () => {
  const log = path.join(home, "runs.jsonl");
  const argv = ["bun", "one.ts", "a b"];
  writeFileSync(path.join(home, "one.ts"), "console.log(1)");
  const key = scriptHistory(argv, home, {})!()!;
  expect(key).toHaveLength(64);
  expect(scriptHistory(["bun", "one.ts", "a", "b"], home, {})!()).not.toBe(key);
  expect(scriptHistory(argv, home, { WORKERS: "8" })!()).not.toBe(key);
  expect(scriptHistory(["bun", "run-e2e.ts"], home)).toBeUndefined();
  expect(scriptHistory(["node", "-e", "foo"], home)).toBeUndefined();
  const row = { scriptKey: key, at: new Date().toISOString(), exit: 0, ms: 900, avgCores: 0.2, peakRssMb: 20 };
  const write = (...rows: unknown[]) => writeFileSync(log, rows.map((r) => JSON.stringify(r)).join("\n"));
  write(row);
  expect(scriptDemand(log, key)).toBeUndefined();
  write({ ...row, avgCores: 0.9, peakRssMb: 220 }, row);
  expect(scriptDemand(log, key)).toEqual({ cores: 2, rssMb: 440 });
  for (const change of [{ exit: 1 }, { signal: "SIGTERM" }, { avgCores: undefined }, { peakRssMb: 0 }, { peakRssMb: 513 },
    { avgCores: 1.1 }, { ms: 5001 }, { at: "invalid" }, { at: new Date(Date.now() - 3_601_000).toISOString() }]) {
    write(row, row, { ...row, ...change });
    expect(scriptDemand(log, key)).toBeUndefined();
  }
  writeFileSync(path.join(home, "one.ts"), "console.log(123)");
  expect(scriptHistory(argv, home, {})!()).not.toBe(key);
});

test("a subsecond command can use multiple cores before the first tree sample", () => {
  const file = path.join(home, "report");
  const report = (user: string, rss = 12345678) => writeFileSync(file,
    `  0.67 real    ${user} user    0.05 sys\n    ${rss}  maximum resident set size\n`);
  expect(lightTimedRun(file, 0, {})).toBe(false);
  report("2.94");
  expect(lightTimedRun(file, 0, {})).toBe(false);
  report("0.10", 2 ** 31);
  expect(lightTimedRun(file, 0, {})).toBe(false);
  report("0.10");
  expect(lightTimedRun(file, 0, {})).toBe(true);
  expect(lightTimedRun(file, Date.now() + 10_000, {})).toBe(false);
  expect(lightTimedRun(file, 0, { avgCores: 2 })).toBe(false);
  expect(lightTimedRun(file, 0, { peakRssMb: 2048 })).toBe(false);
  writeFileSync(file, "truncated");
  expect(lightTimedRun(file, 0, {})).toBe(false);
});

test.skipIf(process.platform !== "darwin")("backfill leaves the full fast pool available and releases its lease", async () => {
  const env = {
    ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_CAS: "off", PROCTOR_REMOTE: "",
    PROCTOR_HEAVY_SLOTS: "1", PROCTOR_FAST_SLOTS: "auto", PROCTOR_BACKFILL: "",
  };
  // Hold machine inputs constant even on a busy test runner.
  const machine = path.join(home, "room.mjs");
  writeFileSync(machine, `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    os.loadavg = () => [1,1,1];
    os.availableParallelism = () => 16;
    syncBuiltinESMExports();
  `);
  writeFileSync(path.join(repo, "one.test.ts"), `
    import { test, expect } from "bun:test";
    import { countHeldSlots, takeSlot } from ${JSON.stringify(path.join(import.meta.dir, "../src/slots.js"))};
    import { existsSync } from "node:fs";
    test("all six fast slots are usable during backfill", async () => {
      const root = ${JSON.stringify(path.join(home, "lane-slots", "fast"))};
      await Bun.sleep(75);
      if (!existsSync(root + "/backfill")) return;
      const releases = [];
      try {
        for (let i = 0; i < 6; i++) releases.push(await takeSlot({root, count: 6}));
        expect(countHeldSlots(root)).toBe(6);
      } finally {
        for (const release of releases) release();
      }
    });
  `);
  const run = (name: string) => {
    writeFileSync(path.join(home, "pressure-cache.json"), JSON.stringify({
      at: Date.now(), level: 1, compressedRatio: 0, totalMemBytes: 48 * 1024 ** 3, tier: "normal",
      swapouts: 0, compressions: 0, swapoutsPerSec: 0, compressionsPerSec: 0,
    }));
    const report = path.join(home, name);
    const argv = ["/usr/bin/time", "-l", "-o", report, "bun", "test", "one.test.ts"];
    const result = spawnSync("node", ["--import", machine, cli, "run", "--no-cas", "--", ...argv], { cwd: repo, env, encoding: "utf8", timeout: 4_000 });
    expect(result.stderr).toContain("1 pass");
    expect(readFileSync(report, "utf8")).toContain("maximum resident");
    const row = logged().at(-1);
    expect(row).toMatchObject({ argv, lane: "heavy", exit: 0 });
    return row;
  };
  for (let i = 0; i < 4; i++) expect(run("warm " + i).admittedLane).toBeUndefined();
  const release = await takeSlot({ root: path.join(home, "lane-slots", "heavy"), count: 1 });
  try {
    expect(run("new report")).toMatchObject({ admittedLane: "backfill", slotCount: 1 });
    expect(existsSync(path.join(home, "lane-slots", "fast", "backfill"))).toBe(false);
  } finally {
    release();
  }
}, 15_000);

test.skipIf(process.platform !== "darwin")("small format jobs and measured foreground scripts in Git can borrow a slot", async () => {
  const machine = path.join(home, "machine.mjs");
  writeFileSync(machine, `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    os.loadavg = () => [1,1,1];
    os.availableParallelism = () => 16;
    os.freemem = () => 4 * 1024 ** 3;
    syncBuiltinESMExports();
  `);
  const bin = path.join(repo, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "oxfmt"), "#!/bin/sh\ncat \"$2\"\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "bunx"), "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
  const env = {
    ...process.env, PATH: bin + ":" + process.env.PATH, PROCTOR_HOME: home, PROCTOR_ROLE: "fg", PROCTOR_SWEEP: "off",
    PROCTOR_REMOTE: "", PROCTOR_BACKFILL: "on", PROCTOR_HEAVY_SLOTS: "auto", PROCTOR_FAST_SLOTS: "auto",
  };
  const root = path.join(home, "lane-slots", "heavy");
  const releases = [];
  try {
    for (let i = 0; i < 3; i++) releases.push(await takeSlot({ root, count: 3 }));
    for (const file of ["one.ts", "two.ts"]) {
      writeFileSync(path.join(repo, file), file);
      writeFileSync(path.join(home, "pressure-cache.json"), JSON.stringify({
        at: Date.now(), level: 1, compressedRatio: 0.16, totalMemBytes: 48 * 1024 ** 3, tier: "elevated",
        swapouts: 0, compressions: 0, swapoutsPerSec: 0, compressionsPerSec: 0,
      }));
      const out = spawnSync("node", ["--import", machine, cli, "run", "--no-cas", "--", "bunx", "oxfmt", "--write", file],
        { env, cwd: repo, timeout: 4000, encoding: "utf8" });
      expect(out.stdout).toBe(file);
      expect(logged().at(-1)).toMatchObject({ lane: "heavy", admittedLane: "backfill", exit: 0, slotCount: 1 });
      expect(existsSync(path.join(home, "lane-slots/fast/backfill"))).toBe(false);
    }
    // Two measured runs can qualify a foreground script in a checkout
    // before it has the three observations required for a fast-lane median.
    writeFileSync(path.join(repo, "tiny.mjs"), 'console.log("tiny")');
    const argv = ["node", "tiny.mjs"];
    const key = scriptHistory(argv, realpathSync(repo), env)!()!;
    const sample = { at: new Date().toISOString(), scriptKey: key, exit: 0, ms: 520, avgCores: 0.25, peakRssMb: 120 };
    writeFileSync(path.join(home, "runs.jsonl"), (JSON.stringify(sample) + "\n").repeat(2));
    const out = spawnSync("node", ["--import", machine, cli, "run", "--no-cas", "--", ...argv],
      { env, cwd: repo, timeout: 4000, encoding: "utf8" });
    expect(out.stdout.trim()).toBe("tiny");
    expect(logged().at(-1)).toMatchObject({ admittedLane: "backfill", scriptKey: key, slotCount: 1, exit: 0 });
  } finally {
    for (const release of releases) release();
  }
}, 12_000);

test("a short heavy command runs while a long one holds the only heavy slot", async () => {
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "test:unit": "echo tested" } }));
  const row = JSON.stringify({ repo: path.basename(repo), cmd: "bun run test:unit", ms: 900, cas: "miss", exit: 0 });
  writeFileSync(path.join(home, "runs.jsonl"), `${row}\n${row}\n${row}\n`);
  const env = {
    ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_CAS: "off", PROCTOR_REMOTE: "",
    PROCTOR_HEAVY_SLOTS: "1", PROCTOR_FAST_SLOTS: "2",
  };
  const blocker = spawn("node", [cli, "run", "--lane", "heavy", "--", "sleep", "60"], { cwd: repo, env, stdio: "ignore" });
  try {
    const slots = path.join(home, "active");
    while (!existsSync(slots) || readdirSync(slots).length === 0) await Bun.sleep(20);
    const res = spawnSync("node", [cli, "run", "--", "bun", "run", "test:unit"], { cwd: repo, encoding: "utf8", env, timeout: 30_000 });
    expect(res.stdout).toContain("tested");
    const last = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
    expect(last).toMatchObject({ cmd: "bun run test:unit", lane: "heavy", admittedLane: "fast", exit: 0 });
  } finally {
    blocker.kill();
  }
}, 45_000);

test("whole Bun tests with one direct file can start fast, except for gates, pins and known slow tests", () => {
  const name = "one.test.ts";
  writeFileSync(path.join(repo, name), 'import { test } from "bun:test"; test("runs", () => {});');
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_CAS: "off", PROCTOR_SWEEP: "off", PROCTOR_SLOTS: "1" };
  const check = (flags: string[], ...args: string[]) => {
    const child = spawnSync("node", [cli, "run", ...flags, "--", "bun", "test", ...args, name], { cwd: repo, env, encoding: "utf8" });
    expect(child.status).toBe(0);
    return logged().at(-1).admittedLane;
  };
  expect(check([])).toBe("fast");
  expect(check(["--tier", "gate"])).toBeUndefined();
  expect(check(["--lane", "heavy"])).toBeUndefined();
  expect(check([], "--bail")).toBeUndefined();
  const row = { repo: path.basename(repo), cmd: "bun test " + name, ms: 60_000, exit: 0 };
  writeFileSync(path.join(home, "runs.jsonl"), (JSON.stringify(row) + "\n").repeat(5));
  expect(check([])).toBeUndefined();
});

test("repoConfigOf reads the package.json proctor field", () => {
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ proctor: { lanes: { check: "heavy" } } }));
  expect(repoConfigOf(repo)).toEqual({ lanes: { check: "heavy" } });
  expect(repoConfigOf(home)).toEqual({});
});

test("proctor run sends a check with minutes of history to the heavy lane", () => {
  const wt = path.join(repo, "wt");
  writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { check: "echo checked" } }));
  const repoName = path.basename(repo);
  const rows = [1, 2, 3].map(() => JSON.stringify({ repo: repoName, cmd: "bun run check", ms: 300_000, cas: "miss", exit: 0 }));
  writeFileSync(path.join(home, "runs.jsonl"), `${rows.join("\n")}\n`);
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_CAS: "off" };
  const res = spawnSync("node", [cli, "run", "--", "bun", "run", "check"], { cwd: wt, encoding: "utf8", env });
  expect(res.status).toBe(0);
  expect(logged().at(-1).lane).toBe("heavy");
});

test("slotPolicyForLane gives fast checks their own pool when PROCTOR_SLOTS is enabled", () => {
  expect(slotPolicyForLane("fast", {})).toBeUndefined();
  expect(slotPolicyForLane("fast", { PROCTOR_SLOTS: "2" })).toEqual({ min: 2, max: 6 });
  expect(slotPolicyForLane("fast", { PROCTOR_SLOTS: "2", PROCTOR_FAST_SLOTS: "4" })).toEqual({ min: 4, max: 4 });
});

test("injectBunParallel adds --parallel=N only to bun test without existing --parallel", () => {
  expect(injectBunParallel(invocationOf(["/usr/bin/bun", "test", "a.test.ts"]), 4)).toEqual([
    "/usr/bin/bun",
    "test",
    "--parallel=4",
    "a.test.ts",
  ]);
  expect(injectBunParallel(invocationOf(["bun", "test", "--parallel=2", "a.test.ts"]), 4)).toEqual([
    "bun",
    "test",
    "--parallel=2",
    "a.test.ts",
  ]);
  expect(injectBunParallel(invocationOf(["bun", "run", "check"]), 4)).toEqual(["bun", "run", "check"]);
});

test("fast lane job does not wait behind a saturated heavy lane", async () => {
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SLOTS: "1", PROCTOR_SWEEP: "off" };
  const heavySlot = path.join(home, "lane-slots", "heavy", "slot-0");
  const heavy = new Promise((resolve) =>
    spawn("node", [cli, "run", "--lane", "heavy", "--no-cas", "--", "sleep", "1.5"], { cwd: repo, env }).on("exit", resolve),
  );
  for (let i = 0; i < 200 && !existsSync(heavySlot); i++) await Bun.sleep(25);
  const t0 = Date.now();
  const fast = spawnSync("node", [cli, "run", "--lane", "fast", "--no-cas", "--", "sh", "-c", "echo fast-ok"], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  const fastElapsed = Date.now() - t0;
  await heavy;
  expect(fast.status).toBe(0);
  expect(fast.stdout).toContain("fast-ok");
  expect(fastElapsed).toBeLessThan(1200);
  const fastRow = logged().find((r: any) => r.lane === "fast");
  expect(fastRow.waitMs).toBeLessThan(500);
});

test("only a clamped background job on macOS runs under taskpolicy", () => {
  expect(commandFor(["bun", "run", "check"], "bg", "clamp", "darwin")).toEqual(["taskpolicy", "-c", "utility", "bun", "run", "check"]);
  expect(commandFor(["x"], "fg", "clamp", "darwin")).toEqual(["x"]);
  expect(commandFor(["x"], "bg", "none", "darwin")).toEqual(["x"]);
  expect(commandFor(["x"], "bg", "clamp", "linux")).toEqual(["x"]);
});

test("run passes the exit code through and logs one line", () => {
  const { GOMAXPROCS: _, ...env } = process.env;
  const result = spawnSync("node", [cli, "run", "--", "sh", "-c", 'printf "$GOMAXPROCS"; exit 3'], {
    cwd: path.join(repo, "wt"),
    encoding: "utf8",
    env: { ...env, PROCTOR_HOME: home, PROCTOR_CLAMP: "on" },
  });
  expect(result.status).toBe(3);
  const [line] = logged();
  expect(line).toMatchObject({ role: "bg", arm: "clamp", exit: 3, activeBg: 0 });
  expect(line.clamped).toBe(process.platform === "darwin");
  expect(result.stdout).toBe(String(line.goThreads));
  expect(line.pri).toBeNumber();
  if (process.platform === "darwin") expect(line.memFree).toBeNumber();
});

test("stopping a run stops every process it started", { timeout: 20_000 }, async () => {
  // A duration no other process on the machine is likely to sleep for.
  const nap = `sleep 37.${process.pid % 1000}`;
  const count = () =>
    spawnSync("ps", ["-Ao", "command="]).stdout.toString().split("\n").filter((line) => line.trim() === nap).length;
  const child = spawn("node", [cli, "run", "--", "sh", "-c", `${nap} & ${nap}`], {
    cwd: repo,
    env: { ...process.env, PROCTOR_HOME: home },
  });
  for (let waited = 0; count() < 2 && waited < 10_000; waited += 100) await Bun.sleep(100);
  expect(count()).toBe(2);
  child.kill("SIGTERM");
  await new Promise((resolve) => child.on("exit", resolve));
  for (let waited = 0; count() > 0 && waited < 2_000; waited += 100) await Bun.sleep(100);
  // Both sleeps are gone, including the one the shell put in the background.
  expect(count()).toBe(0);
  expect(logged()[0]).toMatchObject({ signal: "SIGTERM" });
});

test("background jobs get a third of the cores for Go threads, unless GOMAXPROCS is set", () => {
  expect(goThreadsFor("bg", 18, {})).toBe(6);
  expect(goThreadsFor("bg", 8, {})).toBe(4);
  expect(goThreadsFor("fg", 18, {})).toBeUndefined();
  expect(goThreadsFor("bg", 18, { GOMAXPROCS: "2" })).toBeUndefined();
});

test("PROCTOR_SLOTS is off by default, a fixed cap, or auto", () => {
  expect(slotPolicyForLane("heavy", {})).toBeUndefined();
  expect(slotPolicyForLane("heavy", { PROCTOR_SLOTS: "0" })).toBeUndefined();
  expect(slotPolicyForLane("heavy", { PROCTOR_SLOTS: "3" })).toEqual({ min: 3, max: 3 });
  expect(slotPolicyForLane("heavy", { PROCTOR_SLOTS: "auto" })).toEqual({ min: 2, max: 4 });
  expect(() => slotPolicyForLane("heavy", { PROCTOR_SLOTS: "two" })).toThrow("PROCTOR_SLOTS");
});

test("with one slot, a second run waits for the first and logs the wait", async () => {
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SLOTS: "1", PROCTOR_SWEEP: "off" };
  const heavySlot = path.join(home, "lane-slots", "heavy", "slot-0");
  const go = () =>
    new Promise((resolve) => spawn("node", [cli, "run", "--", "sleep", "1"], { cwd: repo, env }).on("exit", resolve));
  const first = go();
  // Wait until the first run actually holds slot-0 before launching the second.
  for (let i = 0; i < 200 && !existsSync(heavySlot); i++) await Bun.sleep(25);
  await Promise.all([first, go()]);
  const [a, b] = logged().sort((x, y) => x.waitMs - y.waitMs);
  expect(a).toMatchObject({ slots: 1, slotCount: 1, exit: 0 });
  expect(a.waitMs).toBeLessThan(b.waitMs);
  // It queued for most of the first run's second.
  expect(b.waitMs).toBeGreaterThan(500);
  expect(b.ms).toBeGreaterThan(900);
});

test("e2e names e2e scripts and playwright test, but not a script that only serves", () => {
  for (const argv of [
    ["bun", "run", "e2e"],
    ["bun", "scripts/run-e2e.ts"],
    ["bun", "run", "./apps/web/scripts/run-e2e.ts"],
    ["bun", "run", "--filter", "web", "e2e:isolated", "--", "--last-failed"],
    ["/opt/bin/playwright", "test"],
    ["bunx", "--bun", "playwright", "test", "e2e/login.e2e.ts"],
    ["bun", "x", "playwright", "test"],
    ["bun", "x", "--bun", "playwright", "test"],
    ["npm", "exec", "--package", "@playwright/test", "--", "playwright", "test"],
    ["npx", "-p", "@playwright/test", "playwright", "test"],
  ]) {
    expect(invocationOf(argv).e2e).toBe(true);
  }
  for (const argv of [
    ["bun", "run", "e2e:serve"],
    ["bun", "run", "test"],
    ["bun", "test", "playwright", "test"],
    ["bun", "test", "scripts/run-e2e.ts"],
    ["npx", "playwright", "install"],
  ]) {
    expect(invocationOf(argv).e2e).toBe(false);
  }
});

test("end-to-end runs go one at a time, and other heavy jobs still run beside them", { timeout: 20_000 }, async () => {
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { e2e: "sleep 1", "e2e:serve": "sleep 1", unit: "sleep 1" } }));
  const run = (extra: Record<string, string>, scripts: string[]) =>
    Promise.all(
      scripts.map(
        (script) =>
          new Promise((resolve) =>
            spawn("node", [cli, "run", "--no-cas", "--", "bun", "run", script], {
              cwd: repo,
              stdio: "ignore",
              env: { ...process.env, PROCTOR_HOME: home, PROCTOR_SLOTS: "4", PROCTOR_SWEEP: "off", ...extra },
            }).on("exit", resolve),
          ),
      ),
    );
  const waits = (script: string) =>
    logged()
      .filter((r: any) => r.cmd === `bun run ${script}`)
      .map((r: any) => r.waitMs)
      .sort((a: number, b: number) => a - b);

  await run({}, ["e2e", "e2e", "unit", "e2e:serve"]);
  const [first, second] = waits("e2e");
  // The second e2e run queued for most of the first one's second; nothing else waited on it.
  expect(second - first).toBeGreaterThan(600);
  expect(waits("unit")[0]).toBeLessThan(first + 400);
  expect(waits("e2e:serve")[0]).toBeLessThan(first + 400);

  rmSync(path.join(home, "runs.jsonl"));
  await run({ PROCTOR_E2E_SLOTS: "off" }, ["e2e", "e2e"]);
  const [a, b] = waits("e2e");
  expect(b - a).toBeLessThan(400);
});

test("last-fail prints the newest failed run here, its failure lines and the exact rerun", () => {
  const wt = path.join(repo, "wt");
  const proctor = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("node", [cli, ...args], {
      cwd: wt,
      encoding: "utf8",
      env: { ...process.env, PROCTOR_HOME: home, PROCTOR_TEE: "1", PROCTOR_SLOTS: "off", PROCTOR_SWEEP: "off", ...env },
    });
  const script = 'echo "── FAIL lint (2.0s) ──"; echo "ok line"; exit $CODE';

  expect(proctor(["last-fail"]).stdout).toContain("No failed run");
  expect(proctor(["run", "--", "sh", "-c", script], { CODE: "3" }).status).toBe(3);
  // A failure in another worktree is not this one's.
  spawnSync("node", [cli, "run", "--", "false"], { cwd: repo, env: { ...process.env, PROCTOR_HOME: home } });

  let out = proctor(["last-fail"]).stdout;
  expect(out).toContain("exit 3");
  expect(out).toContain("── FAIL lint (2.0s) ──");
  expect(out).not.toContain("\n  ok line");
  expect(out).toContain(`rerun: cd ${realpathSync(wt)} && sh -c '${script}'`);
  expect(out).not.toContain("passed since");

  expect(proctor(["run", "--", "sh", "-c", script], { CODE: "0" }).status).toBe(0);
  out = proctor(["last-fail"]).stdout;
  expect(out).toContain("exit 3");
  expect(out).toContain("It has passed since.");
}, 30_000);

test("report skips a torn run-log line instead of losing every row", () => {
  const row = (ms: number) =>
    JSON.stringify({ at: new Date().toISOString(), repo: "r", lane: "fast", role: "bg", arm: "none", cmd: "bun test", ms, exit: 0 });
  writeFileSync(path.join(home, "runs.jsonl"), `${row(1000)}\n{"at":"2026-01-01","cm\n${row(3000)}\n`);
  const out = spawnSync("node", [cli, "report"], { encoding: "utf8", env: { ...process.env, PROCTOR_HOME: home } });
  expect(out.stdout).toContain("r  fast  bg  bun test | 2 ");
});

test("unset and empty settings take their defaults", () => {
  for (const env of [{}, { PROCTOR_CAS: "", PROCTOR_SLOTS: "", PROCTOR_CAS_VERIFY: "" }]) {
    expect(configOf(env)).toMatchObject({
      PROCTOR_CAS: "on",
      PROCTOR_CAS_VERIFY: 10,
      PROCTOR_SLOTS: 0,
      PROCTOR_BACKFILL: true,
      PROCTOR_E2E_SLOTS: 1,
      PROCTOR_PARALLEL: "auto",
      PROCTOR_PGLITE_SNAP: "auto",
      PROCTOR_RTS: true,
      PROCTOR_TEE: false,
      PROCTOR_REMOTE_SSH: "ssh",
      PROCTOR_REMOTE_UPLOAD_LIMIT: 60,
    });
  }
});

test("settings parse to the values their readers use", () => {
  expect(
    configOf({
      PROCTOR_SLOTS: "auto",
      PROCTOR_HEAVY_SLOTS: "off",
      PROCTOR_FAST_SLOTS: "3",
      PROCTOR_E2E_SLOTS: "off",
      PROCTOR_CAS_VERIFY: "0",
      PROCTOR_RTS: "0",
      PROCTOR_TEE: "1",
      PROCTOR_PGLITE_SNAP: "on",
      PROCTOR_REMOTE_REPOS: "a, b",
    }),
  ).toMatchObject({
    PROCTOR_SLOTS: "auto",
    PROCTOR_HEAVY_SLOTS: 0,
    PROCTOR_FAST_SLOTS: 3,
    PROCTOR_E2E_SLOTS: 0,
    PROCTOR_CAS_VERIFY: 0,
    PROCTOR_RTS: false,
    PROCTOR_TEE: true,
    PROCTOR_PGLITE_SNAP: true,
    PROCTOR_REMOTE_REPOS: ["a", "b"],
  });
});

test("a value a setting does not take throws, naming every such setting", () => {
  expect(() => configOf({ PROCTOR_LANE: "medium", PROCTOR_E2E_SLOTS: "many", PROCTOR_CAS_VERIFY: "often" })).toThrow(
    [
      'PROCTOR_LANE must be fast or heavy, not "medium"',
      'PROCTOR_E2E_SLOTS must be off or a whole number, not "many"',
      'PROCTOR_CAS_VERIFY must be a whole number, not "often"',
    ].join("\n"),
  );
  // Past 15 digits a number is no longer exact, so it is refused rather than rounded.
  expect(configOf({ PROCTOR_SLOTS: "9".repeat(15) }).PROCTOR_SLOTS).toBe(999_999_999_999_999);
  expect(() => configOf({ PROCTOR_SLOTS: "9".repeat(16) })).toThrow("PROCTOR_SLOTS must be off, auto or a whole number");
});
