import { afterEach, beforeEach, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { configOf } from "../src/config.ts";
import {
  admissionLaneOf,
  armOf,
  commandFor,
  gitPlace,
  goThreadsFor,
  injectBunParallel,
  laneOf,
  recordCmdDuration,
  repoConfigOf,
  roleOf,
  slotCountFor,
  slotPolicyForLane,
  typicalMsOf,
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

test("Windows paths route, cache and expand like their POSIX names", () => {
  const routed = (argv: string[]) => invocationOf(argv, "win32").routed;
  expect(routed(["C:\\x\\bun.exe", "test"])).toBe(true);
  expect(routed(["C:\\x\\bunx.cmd", "playwright", "test"])).toBe(true);
  expect(routed(["C:\\x\\bunx.cmd", "playwright", "install"])).toBe(false);
  expect(routed(["C:\\x\\npx.cmd", "--yes", "knip"])).toBe(true);
  expect(routed(["C:\\x\\bun.exe", "run", "test:pg:up"])).toBe(false);
  expect(routed(["C:\\x\\npx.cmd", "TSC.cmd"])).toBe(true);
  expect(invocationOf(["npx", "TSC.cmd"], "darwin").routed).toBe(false);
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

test("typicalMsOf takes the middle of a command's recent real runs in one repo", () => {
  const log = path.join(home, "runs.jsonl");
  const row = (repo: string, cmd: string, ms: number, cas = "miss") => JSON.stringify({ repo, cmd, ms, cas });
  writeFileSync(
    log,
    [
      row("peg", "bun run check", 600_000),
      row("peg", "bun run check", 0, "hit"),
      row("other", "bun run check", 2_000),
      row("peg", "bun run check", 400_000),
      row("peg", "bun run check:affected", 5_000),
      row("peg", "bun run check", 700_000),
    ].join("\n") + "\n",
  );
  expect(typicalMsOf(log, { repo: "peg", cmd: "bun run check" })).toBe(600_000);
  expect(typicalMsOf(log, { repo: "other", cmd: "bun run check" })).toBeUndefined();
  expect(typicalMsOf(path.join(home, "missing.jsonl"), { repo: "peg", cmd: "bun run check" })).toBeUndefined();
});

test("a replayed pass doesn't cost the index the other commands' durations", () => {
  const log = path.join(home, "runs.jsonl");
  const index = path.join(home, "cmd-medians.json");
  writeFileSync(log, "");
  for (const ms of [4_000, 5_000, 6_000]) recordCmdDuration(log, { repo: "peg", cmd: "bun run lint", ms });
  // A hit is logged after the last recorded duration, so the log is newer than the index.
  writeFileSync(log, `${JSON.stringify({ repo: "peg", cmd: "bun run lint", ms: 0, cas: "hit" })}\n`);
  utimesSync(index, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

  expect(typicalMsOf(log, { repo: "peg", cmd: "bun run check" })).toBeUndefined();
  expect(typicalMsOf(log, { repo: "peg", cmd: "bun run lint" })).toBe(5_000);
});

test("a heavy command that has been short waits in the fast lane, except a browser or diff-scoped run", () => {
  const lane = (cmd: string[], ms: number | undefined) => admissionLaneOf(invocationOf(cmd), laneOf(invocationOf(cmd), {}), () => ms);
  expect(lane(["npm", "test"], 2_000)).toBe("fast");
  expect(lane(["npm", "test"], 16_000)).toBe("heavy");
  expect(lane(["npm", "test"], undefined)).toBe("heavy");
  expect(lane(["bun", "run", "test:affected"], 2_000)).toBe("heavy");
  expect(lane(["bunx", "playwright", "test"], 2_000)).toBe("heavy");
});

test("a short heavy command runs while a long one holds the only heavy slot", async () => {
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "test:unit": "echo tested" } }));
  const row = JSON.stringify({ repo: path.basename(repo), cmd: "bun run test:unit", ms: 900, cas: "miss" });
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

test("repoConfigOf reads the package.json proctor field", () => {
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ proctor: { lanes: { check: "heavy" } } }));
  expect(repoConfigOf(repo)).toEqual({ lanes: { check: "heavy" } });
  expect(repoConfigOf(home)).toEqual({});
});

test("proctor run sends a check with minutes of history to the heavy lane", () => {
  const wt = path.join(repo, "wt");
  writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { check: "echo checked" } }));
  const repoName = path.basename(repo);
  const rows = [1, 2, 3].map(() => JSON.stringify({ repo: repoName, cmd: "bun run check", ms: 300_000, cas: "miss" }));
  writeFileSync(path.join(home, "runs.jsonl"), `${rows.join("\n")}\n`);
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_CAS: "off" };
  const res = spawnSync("node", [cli, "run", "--", "bun", "run", "check"], { cwd: wt, encoding: "utf8", env });
  expect(res.status).toBe(0);
  expect(logged().at(-1).lane).toBe("heavy");
});

test("slotPolicyForLane gives fast checks their own pool when PROCTOR_SLOTS is enabled", () => {
  expect(slotPolicyForLane("fast", {})).toBeUndefined();
  expect(slotPolicyForLane("heavy", {})).toBeUndefined();
  expect(slotPolicyForLane("heavy", { PROCTOR_SLOTS: "2" })).toEqual({ min: 2, max: 2 });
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

test("auto allows more jobs only while load and memory leave room", () => {
  const auto = { min: 2, max: 4 };
  expect(slotCountFor(auto, { cores: 18, load1: 6, memFree: 60 })).toBe(4);
  expect(slotCountFor(auto, { cores: 18, load1: 12, memFree: 60 })).toBe(2);
  expect(slotCountFor(auto, { cores: 18, load1: 6, memFree: 20 })).toBe(2);
  expect(slotCountFor(auto, { cores: 18, load1: 6, memFree: undefined })).toBe(4);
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
