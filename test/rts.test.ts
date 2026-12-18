import { afterEach, beforeEach, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
  bunTestOfScript,
  discoverTestFiles,
  expandBunTestCommand,
  expandBunWorkspaceTestCommand,
} from "../src/bun-test.ts";
import { globToRegExp, tokenizeSimpleCommand } from "../src/command.ts";
import { parseJunitReport } from "../src/rts.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
const bunBin = process.execPath;

let home: string;
let root: string;
let repo: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

function proctor(cwd: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, "run", "--", bunBin, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PROCTOR_HOME: home,
      PROCTOR_CAS: "on",
      PROCTOR_CAS_VERIFY: "0",
      PROCTOR_SLOTS: "off",
      PROCTOR_SWEEP: "off",
      PROCTOR_JOB: "1",
      ...env,
    },
  });
}

function readLogs() {
  const file = path.join(home, "runs.jsonl");
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-rts-home-"));
  root = mkdtempSync(path.join(tmpdir(), "proctor-rts-repo-"));
  repo = path.join(root, "main");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "data"), { recursive: true });

  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "rts-fixture",
      scripts: {
        test: "bun test --parallel=2 --path-ignore-patterns '**/e2e/**'",
        "test:complex": "bun test && echo done",
      },
    }),
  );
  writeFileSync(path.join(repo, "src", "a.ts"), "export const A = 1;\n");
  writeFileSync(path.join(repo, "src", "b.ts"), "export const B = 2;\n");
  writeFileSync(path.join(repo, "data", "item1.txt"), "one\n");
  writeFileSync(path.join(repo, "fixture.txt"), "hello\n");
  writeFileSync(path.join(repo, "docs.md"), "# initial\n");

  writeFileSync(
    path.join(repo, "src", "a.test.ts"),
    `import { expect, test } from "bun:test";
import { A } from "./a";
test("a equals 1", () => { expect(A).toBe(1); });
`,
  );
  writeFileSync(
    path.join(repo, "src", "b.test.ts"),
    `import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { B } from "./b";
const rootDir = path.resolve(import.meta.dir, "..");
test("b reads Bun.file, dir, and negative lookup", async () => {
  expect(B).toBe(2);
  expect((await Bun.file(path.join(rootDir, "fixture.txt")).text()).trim()).toBe("hello");
  expect(readdirSync(path.join(rootDir, "data")).sort()).toEqual(["item1.txt"]);
  expect(existsSync(path.join(rootDir, "optional.flag"))).toBe(false);
});
`,
  );
  writeFileSync(
    path.join(repo, "src", "c.test.ts"),
    `import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
test("c spawns subprocess (untraceable)", () => {
  expect(execFileSync("echo", ["ok"], { encoding: "utf8" }).trim()).toBe("ok");
});
`,
  );
  mkdirSync(path.join(repo, "e2e"), { recursive: true });
  writeFileSync(
    path.join(repo, "e2e", "skip.test.ts"),
    `import { expect, test } from "bun:test"; test("ignored", () => { expect(false).toBe(true); });\n`,
  );

  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test("tokenizeSimpleCommand and expandBunTestCommand parse simple scripts and reject complex/ineligible ones", () => {
  expect(tokenizeSimpleCommand("bun test --path-ignore-patterns '**/e2e/**'")).toEqual([
    "bun",
    "test",
    "--path-ignore-patterns",
    "**/e2e/**",
  ]);
  expect(tokenizeSimpleCommand("bun test && echo done")).toBeUndefined();
  expect(globToRegExp("**/e2e/**").test("apps/web/e2e/foo.test.ts")).toBe(true);
  expect(globToRegExp("**/e2e/**").test("e2e/skip.test.ts")).toBe(true);
  expect(globToRegExp("**/e2e/**").test("src/a.test.ts")).toBe(false);

  const exp = expandBunTestCommand({ inv: invocationOf([bunBin, "run", "test"]), cwd: repo });
  expect(exp).toBeDefined();
  expect(exp?.requestedParallel).toBe(2);
  expect(exp?.ignorePatterns).toEqual(["**/e2e/**"]);

  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "run", "test:complex"]), cwd: repo })).toBeUndefined();
  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "test", "--watch"]), cwd: repo })).toBeUndefined();
  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "test", "--bail"]), cwd: repo })).toBeUndefined();
  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "test", "-t", "foo"]), cwd: repo })?.namePattern).toBe("foo");
  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "test", "--coverage"]), cwd: repo })).toBeUndefined();
  const files = discoverTestFiles({ worktree: repo, cwd: repo, ignorePatterns: exp?.ignorePatterns });
  expect(files).toEqual(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"]);
});

test.skipIf(process.platform === "win32")("a script that runs bun.exe is not this bun's test run on macOS and Linux", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "proctor-bun-exe-"));
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "bun.exe test", "test:real": "bun test" } }));
    const viaExe = invocationOf([bunBin, "run", "test"]);
    expect(expandBunTestCommand({ inv: viaExe, cwd: dir })).toBeUndefined();
    expect(bunTestOfScript(viaExe, dir)).toBe(viaExe);
    expect(expandBunTestCommand({ inv: invocationOf([path.join(path.dirname(bunBin), "BUN"), "test"]), cwd: dir })).toBeUndefined();
    expect(bunTestOfScript(invocationOf([bunBin, "run", "test:real"]), dir).argv).toEqual([bunBin, "test"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseJunitReport extracts top-level per-file pass/fail and skips nested describe suites", () => {
  const xml = `<?xml version="1.0"?>
<testsuites tests="3" failures="1">
  <testsuite name="src/a.test.ts" file="src/a.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0.012">
    <testsuite name="nested" file="src/a.test.ts" line="3" tests="1" failures="0" time="0.005"></testsuite>
  </testsuite>
  <testsuite name="src/b.test.ts" file="src/b.test.ts" tests="2" assertions="2" failures="1" skipped="0" time="0.250"></testsuite>
</testsuites>`;
  const map = parseJunitReport(xml);
  expect(map.size).toBe(2);
  expect(map.get("src/a.test.ts")).toMatchObject({ passed: true, tests: 1, ms: 12 });
  expect(map.get("src/b.test.ts")).toMatchObject({ passed: false, tests: 2, failures: 1, ms: 250 });
});

test("Ekstazi RTS caches per-file read sets, catches Bun.file/readdir/negative-lookup edits, and falls back for untraceable files", () => {
  // 1. Cold run: all 3 files execute.
  let res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  let logs = readLogs();
  expect(logs.at(-1).rts).toMatchObject({ total: 3, hit: 0, ran: 3 });

  // 2. Repeat unchanged: 0 files run, 3 cached.
  res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  logs = readLogs();
  expect(logs.at(-1).cas).toBe("hit");
  expect(logs.at(-1).rts).toMatchObject({ total: 3, hit: 3, ran: 0 });

  // 3. Edit unrelated docs.md: a and b stay cached; untraceable c re-runs.
  writeFileSync(path.join(repo, "docs.md"), "# edited\n");
  res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  logs = readLogs();
  expect(logs.at(-1).cas).toBe("partial");
  expect(logs.at(-1).rts).toMatchObject({ total: 3, hit: 2, ran: 1 });

  // 4. Edit src/a.ts (runtime edit, since comment-only edits hit semantic early cutoff): a (and untraceable c) re-run; b stays cached.
  writeFileSync(path.join(repo, "src", "a.ts"), "export const A = 1 + 0;\n");
  res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  logs = readLogs();
  expect(logs.at(-1).rts).toMatchObject({ total: 3, hit: 1, ran: 2 });

  // 5. Edit fixture.txt (Bun.file read): b re-runs and FAILS (zero false skip!).
  writeFileSync(path.join(repo, "fixture.txt"), "changed\n");
  res = proctor(repo, ["run", "test"]);
  expect(res.status).not.toBe(0);
  writeFileSync(path.join(repo, "fixture.txt"), "hello\n");

  // 6. Add file in data/ (readdirSync): b re-runs and FAILS (zero false skip!).
  writeFileSync(path.join(repo, "data", "item2.txt"), "two\n");
  res = proctor(repo, ["run", "test"]);
  expect(res.status).not.toBe(0);
  rmSync(path.join(repo, "data", "item2.txt"));

  // 7. Create optional.flag (negative lookup): b re-runs and FAILS (zero false skip!).
  writeFileSync(path.join(repo, "optional.flag"), "1\n");
  res = proctor(repo, ["run", "test"]);
  expect(res.status).not.toBe(0);
  rmSync(path.join(repo, "optional.flag"));

  // 8. Back to valid state: a and b hit again!
  res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  logs = readLogs();
  expect(logs.at(-1).rts.hit).toBeGreaterThanOrEqual(2);
}, 30_000);

test("a lookup of an absent path outside the worktree stays cacheable and reruns once the path appears", () => {
  // Outside the worktree and outside the temp and system dirs the tracer allows.
  const probe = path.join(homedir(), `.proctor-absent-probe-${process.pid}-${Date.now()}`);
  writeFileSync(
    path.join(repo, "src", "d.test.ts"),
    `import { expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
test("probe stays absent", () => { expect(existsSync(${JSON.stringify(probe)})).toBe(false); });
// The tracer's fs wrapper keeps realpathSync.native.
test("realpathSync.native works", () => { expect(realpathSync.native(import.meta.dir)).toBeTruthy(); });
`,
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "probe");
  try {
    expect(proctor(repo, ["run", "test"]).status).toBe(0);

    // An unrelated edit: d stays cached, where a whole-tree fallback would rerun it.
    writeFileSync(path.join(repo, "docs.md"), "# edited\n");
    expect(proctor(repo, ["run", "test"]).status).toBe(0);
    expect(readLogs().at(-1).rts).toMatchObject({ total: 4, hit: 3, ran: 1 });

    // The path appears: d reruns and fails.
    writeFileSync(probe, "1\n");
    expect(proctor(repo, ["run", "test"]).status).not.toBe(0);
  } finally {
    rmSync(probe, { force: true });
  }
}, 30_000);

test("partial-pass preservation caches passing files even when another file fails", () => {
  // Cold pass to establish traces.
  expect(proctor(repo, ["run", "test"]).status).toBe(0);

  // Break a.ts AND touch b.ts (still valid). Both a and b must run; b passes, a fails.
  writeFileSync(path.join(repo, "src", "a.ts"), "export const A = 999;\n");
  writeFileSync(path.join(repo, "src", "b.ts"), "export const B = 2; // touched\n");
  expect(proctor(repo, ["run", "test"]).status).not.toBe(0);

  // Now fix a.ts. Because b.test.ts passed in the previous batch, b stays cached!
  writeFileSync(path.join(repo, "src", "a.ts"), "export const A = 1;\n");
  const res = proctor(repo, ["run", "test"]);
  expect(res.status).toBe(0);
  const last = readLogs().at(-1);
  // a.test.ts (and untraceable c.test.ts because whole-tree changed) run; b.test.ts is cached!
  expect(last.rts.hit).toBeGreaterThanOrEqual(1);
  expect(last.rts.ran).toBeLessThanOrEqual(2);
});

test("cross-worktree RTS shares per-file verdicts even when each worktree edits a different file", () => {
  expect(proctor(repo, ["run", "test"]).status).toBe(0);

  const wt = path.join(root, "wt-b");
  git(repo, "worktree", "add", "-q", "-b", "branch-b", wt);
  // Worktree B edits ONLY docs.md (different whole-tree hash from main!).
  writeFileSync(path.join(wt, "docs.md"), "# worktree b edit\n");

  const res = proctor(wt, ["run", "test"]);
  expect(res.status).toBe(0);
  const last = readLogs().at(-1);
  // a.test.ts and b.test.ts hit from main's verdicts despite different whole-tree hashes!
  expect(last.rts).toMatchObject({ total: 3, hit: 2, ran: 1 });
});

test("merge-gate tier bypasses RTS and runs full suite", () => {
  expect(proctor(repo, ["run", "test"]).status).toBe(0);
  const res = proctor(repo, ["run", "test"], { PROCTOR_TIER: "gate" });
  expect(res.status).toBe(0);
  const last = readLogs().at(-1);
  expect(last.cas).toBe("bypass");
  expect(last.rts).toBeUndefined();
});

test("machine-wide per-file single-flight runs a shared changed file once across concurrent worktrees with distinct edits", async () => {
  const counterFile = path.join(home, "shared-runs.txt");
  writeFileSync(path.join(repo, "src", "shared.ts"), "export const SHARED = 1;\n");
  writeFileSync(
    path.join(repo, "src", "shared.test.ts"),
    `import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { SHARED } from "./shared";
test("shared slow test", async () => {
  if (process.env.COUNTER_FILE) appendFileSync(process.env.COUNTER_FILE, "x");
  await Bun.sleep(1000);
  expect(SHARED).toBeGreaterThan(0);
});
`,
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "add shared test");

  // Warm trace on commit 1.
  expect(proctor(repo, ["test", "src/shared.test.ts"]).status).toBe(0);

  // Create two worktrees that BOTH edit shared.ts identically, plus each makes a DIFFERENT edit to docs.md
  // (so whole-tree hashes differ, defeating whole-tree single-flight!).
  const wt1 = path.join(root, "wt-sf-1");
  const wt2 = path.join(root, "wt-sf-2");
  git(repo, "worktree", "add", "-q", "-b", "sf-1", wt1);
  git(repo, "worktree", "add", "-q", "-b", "sf-2", wt2);
  writeFileSync(path.join(wt1, "src", "shared.ts"), "export const SHARED = 2;\n");
  writeFileSync(path.join(wt2, "src", "shared.ts"), "export const SHARED = 2;\n");
  writeFileSync(path.join(wt1, "docs.md"), "wt1 only\n");
  writeFileSync(path.join(wt2, "docs.md"), "wt2 only\n");

  const env = {
    ...process.env,
    PROCTOR_HOME: home,
    PROCTOR_CAS: "on",
    PROCTOR_CAS_VERIFY: "0",
    PROCTOR_SLOTS: "off",
    PROCTOR_SWEEP: "off",
    PROCTOR_JOB: "1",
    COUNTER_FILE: counterFile,
  };
  const p1 = Bun.spawn([process.execPath, cli, "run", "--", bunBin, "test", "src/shared.test.ts"], {
    cwd: wt1,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  // Wait briefly so p1 claims the per-file verdictKey first.
  for (let i = 0; i < 60 && !existsSync(counterFile); i++) await Bun.sleep(50);
  const p2 = Bun.spawn([process.execPath, cli, "run", "--", bunBin, "test", "src/shared.test.ts"], {
    cwd: wt2,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [e1, e2] = await Promise.all([p1.exited, p2.exited]);
  expect([e1, e2]).toEqual([0, 0]);
  // Executed EXACTLY ONCE across the two distinct worktrees!
  expect(readFileSync(counterFile, "utf8")).toBe("x");
  const lastTwo = readLogs().slice(-2);
  expect(lastTwo.map((r) => r.cas).sort()).toEqual(["joined", "miss"]);
}, 30_000);

test("cross-worktree RTS shares verdicts despite separately installed node_modules mtimes when bun.lock matches", () => {
  writeFileSync(path.join(repo, "bun.lock"), "{}\n");
  mkdirSync(path.join(repo, "node_modules", ".bun"), { recursive: true });
  git(repo, "add", "bun.lock");
  git(repo, "commit", "-q", "-m", "add lockfile");

  expect(proctor(repo, ["test", "src/a.test.ts"]).status).toBe(0);

  const wt = path.join(root, "wt-nm");
  git(repo, "worktree", "add", "-q", "-b", "branch-nm", wt);
  mkdirSync(path.join(wt, "node_modules", ".bun"), { recursive: true });
  // Touch node_modules/.bun at a different timestamp (simulating separate `bun install`).
  writeFileSync(path.join(wt, "node_modules", ".bun", "stamp"), "later\n");

  const res = proctor(wt, ["test", "src/a.test.ts"]);
  expect(res.status).toBe(0);
  const last = readLogs().at(-1);
  expect(last.cas).toBe("hit");
  expect(last.rts).toMatchObject({ total: 1, hit: 1, ran: 0 });
});

test("short single-file bun test admits on fast lane without blocking behind a saturated heavy lane", async () => {
  // Occupy the single heavy slot with a 2s sleeper.
  const env = {
    ...process.env,
    PROCTOR_HOME: home,
    PROCTOR_CAS: "on",
    PROCTOR_CAS_VERIFY: "0",
    PROCTOR_HEAVY_SLOTS: "1",
    PROCTOR_FAST_SLOTS: "2",
    PROCTOR_SWEEP: "off",
    PROCTOR_JOB: "1",
  };
  const heavyBlocker = Bun.spawn([process.execPath, cli, "run", "--lane", "heavy", "--no-cas", "--", "sleep", "2"], {
    cwd: repo,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  await Bun.sleep(200);

  const t0 = Date.now();
  const shortRun = proctor(repo, ["test", "src/a.test.ts"], {
    PROCTOR_HEAVY_SLOTS: "1",
    PROCTOR_FAST_SLOTS: "2",
  });
  const elapsedMs = Date.now() - t0;
  expect(shortRun.status).toBe(0);
  // Finished well before the 2s heavy blocker released its slot!
  expect(elapsedMs).toBeLessThan(1500);
  expect(readLogs().at(-1).admittedLane).toBe("fast");
  await heavyBlocker.exited;
});

test("targeted single-file bun test with 12s recorded timing still routes to fast lane", async () => {
  // Seed file-timings.json with 12s (above the 5s general short-diff threshold, within 30s targeted cap).
  writeFileSync(path.join(home, "file-timings.json"), JSON.stringify({ main: { "src/a.test.ts": 12_000 } }));

  const env = {
    ...process.env,
    PROCTOR_HOME: home,
    PROCTOR_CAS: "on",
    PROCTOR_CAS_VERIFY: "0",
    PROCTOR_HEAVY_SLOTS: "1",
    PROCTOR_FAST_SLOTS: "2",
    PROCTOR_SWEEP: "off",
    PROCTOR_JOB: "1",
  };
  const heavyBlocker = Bun.spawn([process.execPath, cli, "run", "--lane", "heavy", "--no-cas", "--", "sleep", "2"], {
    cwd: repo,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  await Bun.sleep(200);

  const t0 = Date.now();
  const singleRun = proctor(repo, ["test", "src/a.test.ts"], {
    PROCTOR_HEAVY_SLOTS: "1",
    PROCTOR_FAST_SLOTS: "2",
  });
  const elapsedMs = Date.now() - t0;
  expect(singleRun.status).toBe(0);
  expect(elapsedMs).toBeLessThan(1500);
  expect(readLogs().at(-1).admittedLane).toBe("fast");
  await heavyBlocker.exited;
});

test("PGlite preload preserves instanceof identity for new, create(), and clone()", () => {
  const pgliteDir = path.join(repo, "node_modules", "@electric-sql", "pglite");
  mkdirSync(pgliteDir, { recursive: true });
  writeFileSync(
    path.join(pgliteDir, "package.json"),
    JSON.stringify({ name: "@electric-sql/pglite", version: "0.0.1-test", main: "index.js" }),
  );
  // Mirrors real @electric-sql/pglite: both create() and clone() construct the inner PGlite class directly.
  writeFileSync(
    path.join(pgliteDir, "index.js"),
    `class PGlite {
  constructor(a, b) {
    this.opts = typeof a === "string" ? { dataDir: a, ...(b || {}) } : (a || b || {});
    this.waitReady = Promise.resolve();
  }
  static async create(a, b) {
    const inst = new PGlite(a, b);
    await inst.waitReady;
    return inst;
  }
  async dumpDataDir() {
    return new Blob(["tar-bytes"]);
  }
  async clone() {
    const snap = await this.dumpDataDir("none");
    return PGlite.create({ loadDataDir: snap });
  }
  async close() {}
}
module.exports = { PGlite };
`,
  );
  // Pre-seed the empty snapshot so withSnap() injects loadDataDir on default calls.
  const snapDir = path.join(home, "pglite-snapshots");
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(path.join(snapDir, "empty-0.0.1-test.tar"), "fake-empty-tar");

  writeFileSync(
    path.join(repo, "src", "pglite-identity.test.ts"),
    `import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";

test("new, create, and clone preserve PGlite instanceof identity and snapshot injection", async () => {
  const base = new PGlite();
  expect(base instanceof PGlite).toBe(true);
  expect(base.opts.loadDataDir).toBeInstanceOf(Blob);

  const created = await PGlite.create();
  expect(created instanceof PGlite).toBe(true);
  expect(created.opts.loadDataDir).toBeInstanceOf(Blob);

  const cloned = await base.clone();
  expect(cloned instanceof PGlite).toBe(true);
  const clonedTwice = await cloned.clone();
  expect(clonedTwice instanceof PGlite).toBe(true);

  class SubPGlite extends PGlite {}
  const sub = new SubPGlite();
  expect(sub instanceof SubPGlite).toBe(true);
  expect(sub instanceof PGlite).toBe(true);
});
`,
  );

  const res = proctor(repo, ["test", "src/pglite-identity.test.ts"], { PROCTOR_PGLITE_SNAP: "on" });
  expect(res.status).toBe(0);
});

test("the RTS preload keeps promisify(execFile) and promisify(exec) resolving to { stdout, stderr }", () => {
  writeFileSync(
    path.join(repo, "src", "promisify.test.ts"),
    `import { expect, test } from "bun:test";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";

test("promise forms", async () => {
  expect(await promisify(execFile)("echo", ["hi"])).toEqual({ stdout: "hi\\n", stderr: "" });
  expect(await promisify(exec)("echo there")).toEqual({ stdout: "there\\n", stderr: "" });
});
`,
  );
  const res = proctor(repo, ["test", "src/promisify.test.ts"]);
  expect(res.stderr + res.stdout).toContain("1 pass");
  expect(res.status).toBe(0);
});

test("RTS keeps per-file trace isolation when parallel budget drops to 1", () => {
  // Cold run at PROCTOR_PARALLEL=1 (same as critical memory pressure): must still isolate a/b/c.
  let res = proctor(repo, ["run", "test"], { PROCTOR_PARALLEL: "1" });
  expect(res.status).toBe(0);

  // Repeat unchanged: all 3 files must hit (none poisoned by c.test.ts or missing traces).
  res = proctor(repo, ["run", "test"], { PROCTOR_PARALLEL: "1" });
  expect(res.status).toBe(0);
  expect(readLogs().at(-1).cas).toBe("hit");
  expect(readLogs().at(-1).rts).toMatchObject({ total: 3, hit: 3, ran: 0 });
});

test("PGlite weak-handle GC auto-closes unreachable unclosed instances without closing live ones", () => {
  const pgliteDir = path.join(repo, "node_modules", "@electric-sql", "pglite");
  mkdirSync(pgliteDir, { recursive: true });
  writeFileSync(
    path.join(pgliteDir, "package.json"),
    JSON.stringify({ name: "@electric-sql/pglite", version: "0.0.2-gc", main: "index.js" }),
  );
  // Fake PGlite that simulates Emscripten's self-rooting (rooted in `roots` Set until close()).
  writeFileSync(
    path.join(pgliteDir, "index.js"),
    `const roots = new Set();
let nextId = 1;
const closedIds = [];
class PGlite {
  constructor() {
    this.id = nextId++;
    this.closed = false;
    this.waitReady = Promise.resolve();
    roots.add(this);
  }
  static async create() {
    return new PGlite();
  }
  async clone() {
    return new PGlite();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    roots.delete(this);
    closedIds.push(this.id);
  }
}
module.exports = { PGlite, __closedIds: closedIds, __liveRoots: roots };
`,
  );

  writeFileSync(
    path.join(repo, "src", "pglite-gc.test.ts"),
    `import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite, __closedIds, __liveRoots } from "@electric-sql/pglite";

let shared: any;
beforeAll(() => {
  shared = new PGlite();
});
afterAll(() => {
  // User's afterAll must still see shared open before preload's afterAll sweeps.
  expect(shared.closed).toBe(false);
});

test("allocates an unclosed local PGlite that goes out of scope", async () => {
  const local = new PGlite();
  expect(local.closed).toBe(false);
  expect(shared.closed).toBe(false);
});

test("unreachable local instance from previous test was auto-closed, while shared stays open", () => {
  expect(shared.closed).toBe(false);
  expect(__closedIds.length).toBeGreaterThanOrEqual(1);
  expect(__liveRoots.size).toBe(1);
});
`,
  );

  // Must FAIL when PROCTOR_PGLITE_GC=off (proving the test tests the real mechanism).
  const offRes = proctor(repo, ["test", "src/pglite-gc.test.ts"], {
    PROCTOR_PGLITE_SNAP: "off",
    PROCTOR_PGLITE_GC: "off",
  });
  expect(offRes.status).not.toBe(0);

  // Must PASS with default PROCTOR_PGLITE_GC=on.
  const onRes = proctor(repo, ["test", "src/pglite-gc.test.ts"], {
    PROCTOR_PGLITE_SNAP: "off",
  });
  expect(onRes.status).toBe(0);
});

test("workspace `bun run --filter ... test` expands into per-package RTS and shares verdicts with package-local runs", () => {
  const ws = mkdtempSync(path.join(tmpdir(), "proctor-ws-"));
  try {
    mkdirSync(path.join(ws, "packages", "dom", "src"), { recursive: true });
    mkdirSync(path.join(ws, "apps", "api", "src"), { recursive: true });
    writeFileSync(
      path.join(ws, "package.json"),
      JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["packages/*", "apps/*"],
        scripts: {
          test: "bun run --filter '@mono/dom' --filter '@mono/api' test",
        },
      }),
    );
    writeFileSync(
      path.join(ws, "packages", "dom", "package.json"),
      JSON.stringify({ name: "@mono/dom", scripts: { test: "bun test src" } }),
    );
    writeFileSync(
      path.join(ws, "apps", "api", "package.json"),
      JSON.stringify({ name: "@mono/api", scripts: { test: "bun test src --path-ignore-patterns='**/*.int.test.ts'" } }),
    );
    writeFileSync(path.join(ws, "packages", "dom", "src", "leaf.ts"), "export const LEAF = 1;\n");
    writeFileSync(path.join(ws, "packages", "dom", "src", "other.ts"), "export const OTHER = 2;\n");
    writeFileSync(
      path.join(ws, "packages", "dom", "src", "leaf.test.ts"),
      `import { expect, test } from "bun:test"; import { LEAF } from "./leaf"; test("leaf", () => { expect(LEAF).toBe(1); });\n`,
    );
    writeFileSync(
      path.join(ws, "packages", "dom", "src", "other.test.ts"),
      `import { expect, test } from "bun:test"; import { OTHER } from "./other"; test("other", () => { expect(OTHER).toBe(2); });\n`,
    );
    writeFileSync(
      path.join(ws, "apps", "api", "src", "api.test.ts"),
      `import { expect, test } from "bun:test"; test("api", () => { expect(true).toBe(true); });\n`,
    );
    writeFileSync(
      path.join(ws, "apps", "api", "src", "skip.int.test.ts"),
      `import { expect, test } from "bun:test"; test("skip", () => { expect(false).toBe(true); });\n`,
    );
    writeFileSync(path.join(ws, "README.md"), "# docs\n");

    git(ws, "init", "-q");
    git(ws, "config", "user.email", "test@example.com");
    git(ws, "config", "user.name", "Test");
    git(ws, "add", ".");
    git(ws, "commit", "-q", "-m", "init");

    const targets = expandBunWorkspaceTestCommand({ inv: invocationOf([bunBin, "run", "test"]), cwd: ws });
    expect(targets?.map((t) => t.name)).toEqual(["@mono/dom", "@mono/api"]);

    // 1. Cold root run executes all 3 non-ignored test files across both packages.
    let res = proctor(ws, ["run", "test"]);
    expect(res.status).toBe(0);
    expect(readLogs().at(-1).rts).toMatchObject({ total: 3, hit: 0, ran: 3 });

    // 2. Edit unrelated README.md: root run hits all 3 files (0 ran!).
    writeFileSync(path.join(ws, "README.md"), "# updated\n");
    res = proctor(ws, ["run", "test"]);
    expect(res.status).toBe(0);
    expect(readLogs().at(-1).cas).toBe("hit");
    expect(readLogs().at(-1).rts).toMatchObject({ total: 3, hit: 3, ran: 0 });

    // 3. Edit leaf.ts (runtime edit, since comment-only edits hit semantic early cutoff): root run re-runs ONLY leaf.test.ts (1/3)!
    writeFileSync(path.join(ws, "packages", "dom", "src", "leaf.ts"), "export const LEAF = 1 + 0;\n");
    res = proctor(ws, ["run", "test"]);
    expect(res.status).toBe(0);
    expect(readLogs().at(-1).cas).toBe("partial");
    expect(readLogs().at(-1).rts).toMatchObject({ total: 3, hit: 2, ran: 1 });

    // 4. Package-local run in packages/dom immediately reuses verdicts stored by the root run!
    res = proctor(path.join(ws, "packages", "dom"), ["run", "test"]);
    expect(res.status).toBe(0);
    expect(readLogs().at(-1).cas).toBe("hit");
    expect(readLogs().at(-1).rts).toMatchObject({ total: 2, hit: 2, ran: 0 });

    // 5. Breaking leaf.ts is caught from root!
    writeFileSync(path.join(ws, "packages", "dom", "src", "leaf.ts"), "export const LEAF = 999;\n");
    res = proctor(ws, ["run", "test"]);
    expect(res.status).not.toBe(0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a declared repo test runner wraps per-file RTS and its inputs invalidate verdicts", () => {
  const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
  pkg.scripts["test:db"] = "bun run-tests.ts ./src/seed.test.ts";
  pkg.scripts["test:db-all"] = "bun run-tests.ts";
  pkg.proctor = { testRunner: { command: "bun run-tests.ts", inputs: ["schema/**"] } };
  writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg));
  mkdirSync(path.join(repo, "schema"), { recursive: true });
  writeFileSync(path.join(repo, "schema", "seed.sql"), "v1\n");
  // Stands in for a script that migrates a test database before `bun test`: the tests see
  // only the result, so no trace can name schema/seed.sql.
  writeFileSync(
    path.join(repo, "run-tests.ts"),
    `import { readFileSync } from "node:fs";
const seed = readFileSync(new URL("./schema/seed.sql", import.meta.url), "utf8").trim();
console.log("runner-wrapped", process.argv.slice(2).join(" "));
const child = Bun.spawnSync([process.execPath, "test", ...process.argv.slice(2)], {
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...process.env, SEED: seed },
});
process.exit(child.exitCode ?? 1);
`,
  );
  writeFileSync(
    path.join(repo, "src", "seed.test.ts"),
    `import { expect, test } from "bun:test"; test("seeded", () => { expect(process.env.SEED).toBe("v1"); });\n`,
  );
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "runner");

  const exp = expandBunTestCommand({ inv: invocationOf([bunBin, "run", "test:db", "--timeout", "9000"]), cwd: repo });
  expect(exp?.runner).toEqual({ command: ["bun", "run-tests.ts"], inputs: ["schema/**"] });
  expect(exp?.positionals).toEqual(["./src/seed.test.ts"]);
  expect(exp?.passThroughFlags).toEqual(["--timeout=9000"]);
  // Without paths the runner chooses its own suites, so proctor leaves the run whole.
  expect(expandBunTestCommand({ inv: invocationOf([bunBin, "run", "test:db-all"]), cwd: repo })).toBeUndefined();

  let res = proctor(repo, ["run", "test:db"]);
  expect(res.status).toBe(0);
  expect(res.stdout).toContain("runner-wrapped");
  expect(res.stdout).toContain("--preload=");
  expect(readLogs().at(-1).rts).toMatchObject({ total: 1, hit: 0, ran: 1 });

  res = proctor(repo, ["run", "test:db"]);
  expect(res.status).toBe(0);
  expect(readLogs().at(-1).rts).toMatchObject({ total: 1, hit: 1, ran: 0 });

  writeFileSync(path.join(repo, "schema", "seed.sql"), "v2\n");
  res = proctor(repo, ["run", "test:db"]);
  expect(res.status).not.toBe(0);
  expect(readLogs().at(-1).rts).toMatchObject({ total: 1, hit: 0, ran: 1, failed: ["src/seed.test.ts"] });
  const lastFail = spawnSync(process.execPath, [cli, "last-fail"], { cwd: repo, encoding: "utf8", env: { ...process.env, PROCTOR_HOME: home } });
  expect(lastFail.stdout).toContain("failed: src/seed.test.ts");
  expect(lastFail.stdout).toContain("&& bun run test:db");
});
