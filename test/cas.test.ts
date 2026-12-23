import { afterEach, beforeEach, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import {
  casEligible,
  clearVerdicts,
  computeCasKey,
  envForKey,
  pruneLogs,
  readVerdict,
  tierOf,
  VerdictKey,
  verdictStats,
  writeVerdict,
} from "../src/cas.ts";
import { gitPlace } from "../src/runs.ts";
import { updateJson } from "../src/store.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
let home: string;
let repo: string;
let wt: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-cas-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-cas-repo-"));
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "test"), { recursive: true });

  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", type: "module" }));
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b;\n");
  writeFileSync(path.join(repo, "src", "unrelated.ts"), "export const noop = () => 42;\n");
  writeFileSync(
    path.join(repo, "test", "math.test.ts"),
    'import { expect, test } from "bun:test";\nimport { add } from "../src/math";\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
  );
  writeFileSync(
    path.join(repo, "test", "l3.test.ts"),
    'import { expect, test } from "bun:test";\nimport { add } from "../src/math";\ntest("l3", () => expect(add(2, 2)).toBe(4));\n',
  );

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  wt = mkdtempSync(path.join(tmpdir(), "proctor-cas-wt-"));
  rmSync(wt, { recursive: true, force: true });
  git("worktree", "add", "-q", wt);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
  rmSync(wt, { recursive: true, force: true });
});

test("casEligible enforces merge-gate / e2e bypass invariant", () => {
  expect(casEligible(invocationOf(["bun", "test", "test/math.test.ts"]), {})).toBe(true);
  expect(casEligible(invocationOf(["bun", "run", "check"]), {})).toBe(true);
  expect(casEligible(invocationOf(["bun", "run", "e2e"]), {})).toBe(false);
  expect(casEligible(invocationOf(["bun", "run", "test"]), { PROCTOR_TIER: "gate" })).toBe(false);
  expect(casEligible(invocationOf(["bun", "run", "test"]), { PROCTOR_TIER: "gate", PROCTOR_CAS: "force" })).toBe(true);
  expect(casEligible(invocationOf(["bun", "test"]), { PROCTOR_CAS: "off" })).toBe(false);
  expect(tierOf(invocationOf(["bun", "run", "land"]), {})).toBe("gate");
});

test("casEligible never caches a command that leaves files behind", () => {
  // A build is run for its output, and tsc emits unless told not to: replaying either pass writes nothing.
  expect(casEligible(invocationOf(["bun", "run", "build"]), {})).toBe(false);
  expect(casEligible(invocationOf(["bun", "run", "--filter", "web", "build"]), {})).toBe(false);
  expect(casEligible(invocationOf(["tsc", "-p", "tsconfig.json"]), {})).toBe(false);
  expect(casEligible(invocationOf(["bunx", "tsc", "-p", "tsconfig.json"]), {})).toBe(false);
  expect(casEligible(invocationOf(["tsc", "-p", "tsconfig.json", "--noEmit"]), {})).toBe(true);
  expect(casEligible(invocationOf(["npx", "--yes", "tsgo", "--noEmit"]), {})).toBe(true);
  expect(casEligible(invocationOf(["bun", "run", "knip"]), {})).toBe(true);
  expect(casEligible(invocationOf(["bunx", "knip"]), {})).toBe(true);
  expect(casEligible(invocationOf(["bunx", "playwright", "test"]), {})).toBe(false);
  // On Windows the extension and case don't change what is cached.
  expect(casEligible(invocationOf(["C:\\x\\TSC.cmd", "--noEmit"], "win32"), {})).toBe(true);
  expect(casEligible(invocationOf(["C:\\x\\tsc.cmd"], "win32"), {})).toBe(false);
  expect(casEligible(invocationOf(["C:\\x\\bun.exe", "run", "check"], "win32"), {})).toBe(true);
  expect(casEligible(invocationOf(["npx.cmd", "--yes", "Tsgo.exe", "--noEmit"], "win32"), {})).toBe(true);
  expect(tierOf(invocationOf(["C:\\x\\playwright.cmd", "test"], "win32"), {})).toBe("gate");
  // Elsewhere they name other files, which proctor doesn't know.
  expect(casEligible(invocationOf(["/x/TSC", "--noEmit"], "linux"), {})).toBe(false);
  expect(casEligible(invocationOf(["/x/bun.exe", "run", "check"], "darwin"), {})).toBe(false);
  expect(casEligible(invocationOf(["npx", "--yes", "tsgo.exe", "--noEmit"], "linux"), {})).toBe(false);
});

const keyIn = async (cwd: string, argv = ["bun", "test", "test/math.test.ts"], env: NodeJS.ProcessEnv = process.env) =>
  computeCasKey({ inv: invocationOf(argv), cwd, place: gitPlace(cwd), tier: "inner", env });

test.skipIf(process.platform === "win32")("computeCasKey keeps executables apart that differ only in case or extension", async () => {
  const keys = await Promise.all([["bun", "run", "check"], ["BUN", "run", "check"], ["bun.exe", "run", "check"]].map((argv) => keyIn(repo, argv)));
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(3);
});

test("computeCasKey is identical across worktrees and invariant to --parallel=N", async () => {
  // tmpdir() is under the /var symlink on macOS, while git reports /private/var.
  const keyMain = await keyIn(repo, ["bun", "test", "--parallel=4", "test/math.test.ts"]);
  expect(keyMain).toBeTruthy();
  expect(await keyIn(wt, ["bun", "test", "--parallel=2", "test/math.test.ts"])).toBe(keyMain);
  expect(await keyIn(path.join(wt, "src"))).not.toBe(await keyIn(wt));
});

test("computeCasKey changes with any file a test could read, imported or not", async () => {
  // A test that reads a migration with readFileSync never imports it, so a key
  // over the test's imports alone would replay a stale pass after it changes.
  mkdirSync(path.join(wt, "drizzle"));
  writeFileSync(path.join(wt, "drizzle", "0001.sql"), "create table t (id int);\n");
  const before = await keyIn(wt);
  writeFileSync(path.join(wt, "drizzle", "0001.sql"), "create table t (id text);\n");
  expect(await keyIn(wt)).not.toBe(before);

  const afterSql = await keyIn(wt);
  writeFileSync(path.join(wt, "src", "unrelated.ts"), "export const noop = () => 999;\n");
  expect(await keyIn(wt)).not.toBe(afterSql);
});

test("computeCasKey sees an edit that keeps a file's size in the second git last wrote its index", async () => {
  const file = path.join(wt, "src", "math.ts");
  // Early in a second, so the index write and the edit after it fall in that same second.
  while (Date.now() % 1000 > 150) await Bun.sleep(5);
  writeFileSync(file, "export const add = (a: number, b: number) => a + b;\n");
  execFileSync("git", ["add", "-A"], { cwd: wt });
  const before = await keyIn(wt);
  writeFileSync(file, "export const add = (a: number, b: number) => a - b;\n");
  // Git rechecks such a file only while the index looks no newer than the file, so wait out the second.
  await Bun.sleep(1100);
  expect(await keyIn(wt)).not.toBe(before);
});

test("computeCasKey covers gitignored inputs but not caches or installed package internals", async () => {
  writeFileSync(path.join(wt, ".gitignore"), ".env\ngenerated/\nnode_modules/\n*.tsbuildinfo\n");
  writeFileSync(path.join(wt, ".env"), "RATE=1\n");
  mkdirSync(path.join(wt, "generated"));
  writeFileSync(path.join(wt, "generated", "client.ts"), "export const v = 1;\n");
  mkdirSync(path.join(wt, "node_modules", "dep"), { recursive: true });
  const base = await keyIn(wt);

  writeFileSync(path.join(wt, ".env"), "RATE=2\n");
  const afterEnvFile = await keyIn(wt);
  expect(afterEnvFile).not.toBe(base);

  writeFileSync(path.join(wt, "generated", "client.ts"), "export const v = 2;\n");
  const afterGenerated = await keyIn(wt);
  expect(afterGenerated).not.toBe(afterEnvFile);

  // Build caches change on every run and never decide a result.
  writeFileSync(path.join(wt, "tsconfig.tsbuildinfo"), String(Date.now()));
  expect(await keyIn(wt)).toBe(afterGenerated);

  // A rebuild rewrites output in place, which leaves the folder's own mtime alone.
  writeFileSync(path.join(wt, ".gitignore"), ".env\ngenerated/\nnode_modules/\n*.tsbuildinfo\ndist/\n");
  mkdirSync(path.join(wt, "dist"));
  writeFileSync(path.join(wt, "dist", "index.js"), "export const v = 1;\n");
  const built = await keyIn(wt);
  writeFileSync(path.join(wt, "dist", "index.js"), "export const v = 22;\n");
  expect(await keyIn(wt)).not.toBe(built);
});

test("computeCasKey covers the environment but not per-session variables", async () => {
  const env = { HOME: "/h", DATABASE_URL: "postgres://a", PWD: "/x", CLAUDE_CODE_SESSION_ID: "s1", SHLVL: "2" };
  const base = await keyIn(wt, undefined, env);
  expect(await keyIn(wt, undefined, { ...env, DATABASE_URL: "postgres://b" })).not.toBe(base);
  expect(
    await keyIn(wt, undefined, {
      ...env,
      PWD: "/y",
      TMPDIR: "/tmp/agent-1",
      CLAUDE_CODE_SESSION_ID: "s2",
      SHLVL: "3",
      T3CODE_THREAD_ID: "t",
      T3_ACP_MCP_AUTHORIZATION: "bearer-xyz",
      ANTIGRAVITY_CONVERSATION_ID: "conv-123",
    }),
  ).toBe(base);
  expect(envForKey(env)).toBe("DATABASE_URL=postgres://a\0HOME=/h");
});

test("computeCasKey of a diff-scoped script follows the branches it compares with, and no other command does", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  const key = (...argv: string[]) => keyIn(repo, argv);
  const affected = ["bun", "run", "test:affected"];
  const [before, full] = [await key(...affected), await key("bun", "run", "test")];
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const pushed = await key(...affected);
  expect(pushed).not.toBe(before);
  expect(await key("bun", "run", "test")).toBe(full);
  const named = await key(...affected, "dev");
  git("update-ref", "refs/remotes/origin/HEAD", "HEAD");
  git("branch", "dev");
  expect(await key(...affected, "dev")).not.toBe(named);
});

test("computeCasKey follows the checked-out commit, so same-commit worktrees still share it", async () => {
  const shared = await keyIn(repo);
  expect(await keyIn(wt)).toBe(shared);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], {
    cwd: wt,
    stdio: "ignore",
  });
  expect(await keyIn(wt)).not.toBe(shared);
});

test("writeVerdict / readVerdict / verdictStats / clearVerdicts round-trip passing runs only", () => {
  const dir = path.join(home, "verdicts");
  const failKey = v.parse(VerdictKey, "f".repeat(32));
  const passKey = v.parse(VerdictKey, "a".repeat(32));
  expect(
    writeVerdict(dir, failKey, {
      cmd: "bun test",
      repo: "demo",
      tier: "inner",
      exit: 1,
      ms: 50,
      stdout: Buffer.from("fail"),
      stderr: Buffer.alloc(0),
    }),
  ).toBe(false);
  expect(readVerdict(dir, failKey)).toBeUndefined();

  expect(
    writeVerdict(dir, passKey, {
      cmd: "bun test",
      repo: "demo",
      tier: "inner",
      exit: 0,
      ms: 123,
      stdout: Buffer.from("all green\n"),
      stderr: Buffer.from("warn\n"),
    }),
  ).toBe(true);
  const hit = readVerdict(dir, passKey);
  expect(hit?.ms).toBe(123);
  expect(hit?.stdout.toString("utf8")).toBe("all green\n");
  expect(hit?.stderr.toString("utf8")).toBe("warn\n");
  expect(readdirSync(dir)).toEqual([`${passKey}.verdict`]);

  // A cut, overlong or misnamed verdict is a miss.
  const file = path.join(dir, `${passKey}.verdict`);
  const whole = readFileSync(file);
  writeFileSync(file, whole.subarray(0, whole.length - 1));
  expect(readVerdict(dir, passKey)).toBeUndefined();
  writeFileSync(file, Buffer.concat([whole, Buffer.from("x")]));
  expect(readVerdict(dir, passKey)).toBeUndefined();
  const otherKey = v.parse(VerdictKey, "b".repeat(32));
  writeFileSync(path.join(dir, `${otherKey}.verdict`), whole);
  expect(readVerdict(dir, otherKey)).toBeUndefined();
  rmSync(path.join(dir, `${otherKey}.verdict`));

  // Clearing counts a Vitest package's verdict too, and leaves the claims of runs going on now.
  mkdirSync(path.join(dir, "vitest-pkg"));
  writeFileSync(path.join(dir, "vitest-pkg", `${otherKey}.verdict`), whole);
  const claims = [path.join(dir, `${otherKey}.running`), path.join(dir, "rts-claims", `${otherKey}.running`)];
  for (const claim of claims) mkdirSync(claim, { recursive: true });
  expect(verdictStats(dir).count).toBe(1);
  expect(clearVerdicts(dir)).toBe(2);
  for (const claim of claims) expect(existsSync(claim)).toBe(true);
  expect(verdictStats(dir).count).toBe(0);
});

test("end-to-end cross-worktree 0 ms CAS replay and output teeing", () => {
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_JOB: "1", PROCTOR_CAS_VERIFY: "0" };

  // 1. Cold run in main checkout -> miss, tees output to logs/, stores verdict
  const first = spawnSync("node", [cli, "run", "--", "bun", "test", "test/math.test.ts"], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  expect(first.status).toBe(0);
  expect(first.stderr + first.stdout).toContain("1 pass");

  // 2. Identical run in linked worktree -> 0 ms CAS HIT!
  const second = spawnSync("node", [cli, "run", "--", "bun", "test", "test/math.test.ts"], {
    cwd: wt,
    encoding: "utf8",
    env,
  });
  expect(second.status).toBe(0);
  expect(second.stderr).toContain("[proctor-cas] hit");
  expect(second.stderr + second.stdout).toContain("1 pass");

  const rows = readFileSync(path.join(home, "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ v: 1, lane: "heavy", cas: "miss", exit: 0 });
  expect(rows[0].logPath).toBeTruthy();
  expect(existsSync(rows[0].logPath)).toBe(true);
  expect(rows[1]).toMatchObject({ v: 1, lane: "heavy", cas: "hit", ms: 0, waitMs: 0, exit: 0 });
  expect(rows[1].savedMs).toBeGreaterThanOrEqual(0);
}, 30_000);

test("a run marked --tier gate never replays a pass", () => {
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_JOB: "1", PROCTOR_CAS_VERIFY: "0" };
  for (let i = 0; i < 2; i++) {
    const res = spawnSync("node", [cli, "run", "--tier", "gate", "--", "bun", "test", "test/math.test.ts"], {
      cwd: repo,
      encoding: "utf8",
      env,
    });
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain("[proctor-cas] hit");
  }
  const rows = readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(rows.map((r) => r.cas)).toEqual(["bypass", "bypass"]);
  // The log still says both gates ran on the same inputs.
  expect(rows[0].inputKey).toMatch(/^[a-f0-9]{32}$/);
  expect(rows[1].inputKey).toBe(rows[0].inputKey);
}, 30_000);

const runEnv = () => ({ ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_JOB: "1", FLAG: path.join(home, "flag") });
const logRows = () =>
  readFileSync(path.join(home, "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("a sampled hit reruns for real, and a failing rerun drops the cached pass", () => {
  // The flag file lives outside the repo, so no key can see it: a test that reads
  // it can pass once and fail later under the same key, the gap the rerun measures.
  writeFileSync(
    path.join(repo, "test", "flag.test.ts"),
    'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("flag", () => expect(existsSync(process.env.FLAG!)).toBe(false));\n',
  );
  const base = runEnv();
  const runIt = (verify: string) =>
    spawnSync("node", [cli, "run", "--", "bun", "test", "test/flag.test.ts"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...base, PROCTOR_CAS_VERIFY: verify },
    });

  expect(runIt("0").status).toBe(0);
  expect(runIt("1").status).toBe(0);
  writeFileSync(base.FLAG, "");
  expect(runIt("1").status).not.toBe(0);
  // The failed rerun removed the verdict, so a plain run cannot replay the old pass.
  expect(runIt("0").status).not.toBe(0);

  expect(logRows().map((r) => [r.cas, r.casVerify])).toEqual([
    ["miss", undefined],
    ["verify", "match"],
    ["verify", "mismatch"],
    ["miss", undefined],
  ]);

  const report = spawnSync("node", [cli, "report"], { encoding: "utf8", env: base });
  expect(report.stdout).toContain("CAS verify: 2 sampled hits rerun, 1 failed where the cache said pass");
}, 60_000);

test("a pass is not stored when a tracked file changed while the check ran", () => {
  writeFileSync(
    path.join(repo, "test", "edit.test.ts"),
    'import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("edit", () => writeFileSync("src/unrelated.ts", "export const noop = () => 7;\\n"));\n',
  );
  const env = { ...runEnv(), PROCTOR_CAS_VERIFY: "0" };
  const run = spawnSync("node", [cli, "run", "--", "bun", "test", "test/edit.test.ts"], { cwd: repo, encoding: "utf8", env });
  expect(run.status).toBe(0);
  expect(logRows()[0]).toMatchObject({ cas: "changed", exit: 0 });
  expect(verdictStats(path.join(home, "verdicts")).count).toBe(0);
}, 30_000);

/** A test that counts its own executions in a file outside the repo, waiting on a release gate on the first run. */
const writeCountingTest = (failFirst: boolean) =>
  writeFileSync(
    path.join(repo, "test", "count.test.ts"),
    `import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
test("count", async () => {
  appendFileSync(process.env.FLAG!, "x");
  const n = readFileSync(process.env.FLAG!, "utf8").length;
  if (n === 1 && process.env.RELEASE_FILE) {
    for (let i = 0; i < 400 && !existsSync(process.env.RELEASE_FILE); i++) await Bun.sleep(25);
  }
  ${failFirst ? "expect(n).toBeGreaterThan(1);" : ""}
}, 15_000);
`,
  );

const runConcurrently = async () => {
  const releaseFile = path.join(home, "release");
  const env = { ...runEnv(), PROCTOR_CAS_VERIFY: "0", RELEASE_FILE: releaseFile };
  const start = () =>
    Bun.spawn(["node", cli, "run", "--", "bun", "test", "test/count.test.ts"], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  const leader = start();
  // Start the second run once the first is executing, so it finds the live claim.
  for (let i = 0; i < 200 && !existsSync(env.FLAG); i++) await Bun.sleep(25);
  const follower = start();
  // Give the follower plenty of time to boot and attach to the live claim before releasing the leader.
  await Bun.sleep(1_200);
  writeFileSync(releaseFile, "go");
  const [leaderExit, followerExit] = await Promise.all([leader.exited, follower.exited]);
  return { env, leaderExit, followerExit, followerErr: await new Response(follower.stderr).text() };
};

test("an identical concurrent run waits for the first and replays its pass", async () => {
  writeCountingTest(false);
  const { env, leaderExit, followerExit, followerErr } = await runConcurrently();
  expect([leaderExit, followerExit]).toEqual([0, 0]);
  expect(readFileSync(env.FLAG, "utf8")).toBe("x");
  expect(followerErr).toContain("[proctor-cas] joined");
  expect(logRows().map((r) => r.cas).sort()).toEqual(["joined", "miss"]);
  expect(existsSync(path.join(home, "verdicts"))).toBe(true);
}, 30_000);

test("a waiting run executes itself when the run it waited on fails", async () => {
  writeCountingTest(true);
  const { env, leaderExit, followerExit } = await runConcurrently();
  expect(leaderExit).not.toBe(0);
  expect(followerExit).toBe(0);
  expect(readFileSync(env.FLAG, "utf8")).toBe("xx");
}, 30_000);

test("an update of a file it cannot read fails and leaves the file as it was", () => {
  const file = path.join(home, "state.json");
  writeFileSync(file, JSON.stringify({ a: 1 }));
  chmodSync(file, 0o000);
  try {
    expect(() => updateJson(file, v.record(v.string(), v.number()), (current) => ({ ...current, b: 2 }))).toThrow();
  } finally {
    chmodSync(file, 0o644);
  }
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
});

test("concurrent updates of one file all land", async () => {
  const file = path.join(home, "timings.json");
  const store = path.join(import.meta.dir, "..", "src", "store.ts");
  const writer = `
    import * as v from "valibot";
    import { updateJson } from ${JSON.stringify(store)};
    const id = process.argv.at(-1);
    for (let i = 0; i < 20; i++) {
      if (!updateJson(${JSON.stringify(file)}, v.record(v.string(), v.number()), (cur = {}) => ({ ...cur, [id + "-" + i]: i }))) process.exit(3);
    }`;
  const codes = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      new Promise<number | null>((resolve) =>
        spawn("node", ["--input-type=module", "-e", writer, String(n)], { cwd: path.join(import.meta.dir, ".."), stdio: "inherit" }).on(
          "exit",
          resolve,
        ),
      ),
    ),
  );
  expect(codes).toEqual(Array(8).fill(0));
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).length).toBe(160);
  expect(readdirSync(home)).toEqual(["timings.json"]);
}, 60_000);

test("writers in threads of one process, which share its pid, never collide on a temporary file", async () => {
  const file = path.join(home, "shared.json");
  const script = path.join(home, "writer.ts");
  writeFileSync(
    script,
    `import { writeAtomic } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "store.ts"))};
let failed = 0;
for (let i = 0; i < 200; i++) {
  try {
    writeAtomic(${JSON.stringify(file)}, String(i));
  } catch {
    failed++;
  }
}
postMessage(failed);`,
  );
  const failures = await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise<number>((resolve) => {
          const worker = new Worker(script);
          worker.onmessage = (event) => {
            resolve(event.data);
            worker.terminate();
          };
        }),
    ),
  );
  expect(failures).toEqual([0, 0, 0, 0]);
  expect(readdirSync(home).sort()).toEqual(["shared.json", "writer.ts"]);
});

test("pruneLogs drops logs older than the cutoff by their timestamped names, at most once per interval", () => {
  const dir = path.join(home, "logs");
  mkdirSync(dir, { recursive: true });
  // The marker's mtime is the real clock, so `now` is too.
  const now = Date.now();
  const day = 24 * 3600_000;
  for (const at of [now - 31 * day, now - 30 * day - 1, now - 29 * day, now]) writeFileSync(path.join(dir, `${at}-1.log`), "");
  writeFileSync(path.join(dir, "keep.txt"), "");
  pruneLogs(dir, { maxAgeMs: 30 * day, everyMs: 3600_000, now });
  expect(readdirSync(dir).sort()).toEqual([".pruned", `${now - 29 * day}-1.log`, `${now}-1.log`, "keep.txt"]);

  // Within the interval a stale log stays until the next pass.
  writeFileSync(path.join(dir, `${now - 40 * day}-1.log`), "");
  pruneLogs(dir, { maxAgeMs: 30 * day, everyMs: 3600_000, now });
  expect(readdirSync(dir)).toContain(`${now - 40 * day}-1.log`);
  pruneLogs(dir, { maxAgeMs: 30 * day, everyMs: 3600_000, now: now + 2 * 3600_000 });
  expect(readdirSync(dir)).not.toContain(`${now - 40 * day}-1.log`);
});
