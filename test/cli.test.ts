// Characterization tests: what each `proctor` subcommand prints today, pinned so a rewrite
// of the code behind them shows any change in what a user sees.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { takeSlot } from "../src/slots.js";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
let home: string;
let repo: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-cli-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-cli-repo-"));
  mkdirSync(path.join(repo, "test"));
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", type: "module", scripts: { lint: "echo linted" } }));
  writeFileSync(
    path.join(repo, "test", "one.test.ts"),
    'import { expect, test } from "bun:test";\ntest("one", () => expect(1).toBe(1));\n',
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

/** The environment of a user with nothing configured, and this test's home. */
const envFor = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", ...extra };
  for (const name of Object.keys(env)) {
    if (name.startsWith("PROCTOR_") && !(name in extra) && name !== "PROCTOR_HOME" && name !== "PROCTOR_SWEEP") delete env[name];
  }
  return env;
};
const proctor = (args: string[], extra: Record<string, string> = {}) =>
  spawnSync("node", [cli, ...args], { cwd: repo, encoding: "utf8", env: envFor(extra) });

test("report sums the cache and groups passing runs by repo, lane, role and command", () => {
  const rows = [
    { at: "2026-12-01T10:00:00.000Z", repo: "old", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 9000, arm: "none" },
    { at: "2026-12-10T10:00:00.000Z", repo: "demo", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 1000, arm: "none", cas: "miss" },
    { at: "2026-12-10T10:01:00.000Z", repo: "demo", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 0, arm: "none", cas: "hit", savedMs: 1000 },
    { at: "2026-12-10T10:02:00.000Z", repo: "demo", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 0, arm: "none", cas: "joined", savedMs: 500 },
    { at: "2026-12-10T10:03:00.000Z", repo: "demo", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 3000, arm: "clamp", cas: "changed" },
    { at: "2026-12-10T10:04:00.000Z", repo: "demo", lane: "heavy", role: "fg", cmd: "bun run e2e", exit: 0, ms: 20000, arm: "none", cas: "partial", savedMs: 2500, activeBg: 1 },
    { at: "2026-12-10T10:05:00.000Z", repo: "demo", lane: "heavy", role: "fg", cmd: "bun run e2e", exit: 1, ms: 21000, arm: "none", cas: "hit", casVerify: "mismatch" },
    { at: "2026-12-10T10:06:00.000Z", repo: "demo", lane: "fast", role: "bg", cmd: "bun test", exit: 0, ms: 2000, arm: "none", cas: "hit", casVerify: "match" },
    // A foreground run with no lane and nothing in the background is a legacy row and is left out.
    { at: "2026-12-10T10:07:00.000Z", repo: "demo", role: "fg", activeBg: 0, cmd: "bun test", exit: 0, ms: 4000 },
  ];
  writeFileSync(path.join(home, "runs.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{"at":"2026-12-10T10:08`);

  const all = proctor(["report"]);
  expect(all.status).toBe(0);
  expect(all.stdout).toBe(REPORT_ALL);
  const since = proctor(["report", "--since", "2026-12-05"]);
  expect(since.stdout).toBe(REPORT_SINCE);
});

test("report says so when nothing has been logged", () => {
  const res = proctor(["report"]);
  expect(res.status).toBe(0);
  expect(res.stdout).toBe(`No runs logged yet in ${path.join(home, "runs.jsonl")}.\n`);
});

test("status names the home, the machine, the lane caps, the caches and the active jobs", () => {
  const off = proctor(["status"]);
  expect(off.status).toBe(0);
  expect(off.stdout.split("\n")).toEqual([
    `proctor status (${home})`,
    expect.stringMatching(/^ {2}Memory pressure: \w+ \(xnu_level=\d+, compressed=\d+\.\d%, swapouts\/s=\d+\)$/),
    expect.stringMatching(/^ {2}CPU load1: {7}\d+\.\d\d \/ \d+ cores$/),
    "  Fast lane cap:   off",
    "  Heavy lane cap:  off",
    "  E2E at once:     off",
    `  CAS verdicts:    0 entries (0.00 MiB) in ${path.join(home, "verdicts")}`,
    "  RTS per-file:    0 verdicts, 0 traces (0.00 MiB)",
    "  Active jobs:     0",
    "",
  ]);
  const on = proctor(["status"], { PROCTOR_SLOTS: "3", PROCTOR_FAST_SLOTS: "5", PROCTOR_E2E_SLOTS: "1" });
  expect(on.stdout).toContain("  Fast lane cap:   5\n  Heavy lane cap:  3\n  E2E at once:     1\n");
});

test("status lists a job while it runs", async () => {
  const job = spawn("node", [cli, "run", "--lane", "fast", "--", "sleep", "5"], { cwd: repo, env: envFor(), stdio: "ignore" });
  try {
    let out = "";
    for (let i = 0; i < 100 && !out.includes("sleep 5"); i++) {
      await Bun.sleep(100);
      out = proctor(["status"]).stdout;
    }
    expect(out).toContain("  Active jobs:     1\n");
    expect(out).toMatch(new RegExp(`\\n {4}- \\[fast/fg\\] pid=${job.pid} sleep 5\\n`));
  } finally {
    job.kill("SIGKILL");
  }
}, 30_000);

test("cas stats counts whole-command passes, status counts per-file ones, and cas clear removes both", () => {
  const env = { PROCTOR_JOB: "1", PROCTOR_CAS_VERIFY: "0" };
  const verdicts = path.join(home, "verdicts");
  expect(proctor(["cas"]).stdout).toBe(`CAS verdicts: 0 entries (0.00 MiB) in ${verdicts}\n`);
  for (const cmd of [["bun", "run", "lint"], ["bun", "test"]]) {
    expect(proctor(["run", "--", ...cmd], env).status).toBe(0);
    expect(proctor(["run", "--", ...cmd], env).stderr).toContain("[proctor-cas] hit");
  }

  expect(proctor(["cas", "stats"]).stdout).toMatch(/^CAS verdicts: 1 entries \(\d+\.\d\d MiB\) in .+\n$/);
  expect(proctor(["status"]).stdout).toMatch(/\n {2}RTS per-file: {4}1 verdicts, 1 traces \(\d+\.\d\d MiB\)\n/);
  expect(proctor(["cas", "clear"]).stdout).toBe(`Cleared 2 CAS verdict entries from ${verdicts}\n`);
  expect(proctor(["cas", "stats"]).stdout).toBe(`CAS verdicts: 0 entries (0.00 MiB) in ${verdicts}\n`);
  for (const cmd of [["bun", "run", "lint"], ["bun", "test"]]) {
    const after = proctor(["run", "--", ...cmd], env);
    expect(after.status).toBe(0);
    expect(after.stderr).not.toContain("[proctor-cas] hit");
  }
}, 60_000);

test("warm list and stop say when there are no warm services", () => {
  expect(proctor(["warm"]).stdout).toBe("No warm services.\n");
  expect(proctor(["warm", "list"]).stdout).toBe("No warm services.\n");
  expect(proctor(["warm", "stop"]).stdout).toBe("No warm services.\n");
});

test("an unknown subcommand prints its usage and exits 2", () => {
  for (const [args, usage] of [
    [[], /^usage: proctor run \[--lane fast\|heavy\] .* \| proctor last-fail\n$/],
    [["nope"], /^usage: proctor run /],
    [["run", "--help"], /^usage: proctor run /],
    [["run", "--remote", "--help"], /^usage: proctor run /],
    [["run", "--lane", "bogus", "true"], /^usage: proctor run /],
    [["cas", "nope"], /^usage: proctor cas <stats\|clear>\n$/],
    [["warm", "nope"], /^usage: proctor warm \[list\|stop \[<name>\] \[--force\]\]\n$/],
  ] as const) {
    const res = proctor([...args]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(usage);
  }
});

test("last-fail outside a git worktree exits 2, and in one without failures says so", () => {
  const outside = spawnSync("node", [cli, "last-fail"], { cwd: home, encoding: "utf8", env: envFor() });
  expect(outside.status).toBe(2);
  expect(outside.stderr).toBe("proctor last-fail: not in a git worktree\n");
  expect(proctor(["last-fail"]).stdout).toMatch(/^No failed run in .+\n$/);
});

test("Ctrl-C while waiting for a slot ends the run before its command starts, and frees its place in line", async () => {
  const slots = path.join(home, "lane-slots", "heavy");
  const held = await takeSlot({ root: slots, count: 1 });
  const ran = path.join(repo, "ran");
  const waiter = spawn("node", [cli, "run", "--lane", "heavy", "--", "touch", ran], {
    cwd: repo,
    env: envFor({ PROCTOR_HEAVY_SLOTS: "1" }),
    stdio: "ignore",
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    waiter.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const queued = () => {
    try {
      return readdirSync(path.join(slots, "queue")).filter((name) => name.endsWith(".json")).length;
    } catch {
      return 0;
    }
  };
  for (let i = 0; i < 100 && queued() === 0; i++) await Bun.sleep(100);
  expect(queued()).toBe(1);

  waiter.kill("SIGINT");
  const end = await exited;
  expect(end.code === 130 || end.signal === "SIGINT").toBe(true);
  held();
  expect(existsSync(ran)).toBe(false);

  // The next run is not held behind the one that left.
  const next = Date.now();
  const res = proctor(["run", "--lane", "heavy", "--", "touch", ran], { PROCTOR_HEAVY_SLOTS: "1" });
  expect(res.status).toBe(0);
  expect(Date.now() - next).toBeLessThan(10_000);
  expect(existsSync(ran)).toBe(true);
}, 30_000);

const REPORT_ALL = `CAS cache: 3 hits / 1 partial / 2 misses (66.7% hit+partial, 4.0s saved)
  1 hits joined an identical run in flight; 1 passes not stored because files changed during the run
CAS verify: 2 sampled hits rerun, 1 failed where the cache said pass
  - 2026-12-10T10:05:00.000Z demo bun run e2e

repo  lane  role  command | unclamped n p50 p90 | clamped n p50 p90
demo  fast  bg  bun test | 4 1.0s 2.0s | 1 3.0s 3.0s
demo  heavy  fg  bun run e2e | 1 20.0s 20.0s | 0 - -
old  fast  bg  bun test | 1 9.0s 9.0s | 0 - -
`;
// The old run has no cache outcome, so only its table row goes.
const REPORT_SINCE = REPORT_ALL.replace("old  fast  bg  bun test | 1 9.0s 9.0s | 0 - -\n", "");
