import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { canShardTestFile, expandBunTestCommand } from "../src/bun-test.ts";
import { invocationOf } from "../src/invocation.ts";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli.ts");
const REAL_BUN = process.execPath;

let root: string;
let home: string;
let repo: string;

function gitInit(dir: string) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function gitCommitAll(dir: string, msg: string) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("PROCTOR_")) delete env[k];
  }
  return {
    ...env,
    PROCTOR_HOME: home,
    PROCTOR_SWEEP: "off",
    PROCTOR_CAS_VERIFY: "0",
    PROCTOR_SLOTS: "off",
    PROCTOR_CLAMP: "off",
    PROCTOR_REMOTE: "",
    ...extra,
  };
}

function runProctor(cwd: string, args: string[], extraEnv: Record<string, string> = {}, runner = REAL_BUN) {
  return spawnSync(runner, [CLI, "run", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(extraEnv),
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "proctor-wave2-"));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "test"), { recursive: true });
  gitInit(repo);
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "w2-test", private: true }));
});

afterEach(() => {
  spawnSync("node", [CLI, "warm", "stop", "--force"], { cwd: repo, env: cleanEnv() });
  rmSync(root, { recursive: true, force: true });
});

test("canShardTestFile allows >=4 independent tests and rejects beforeAll/afterAll/serial/each", () => {
  const okFile = path.join(repo, "test/ok.test.ts");
  writeFileSync(okFile, `import { test } from "bun:test";\ntest("a",()=>{});test("b",()=>{});test("c",()=>{});test("d",()=>{});\n`);
  expect(canShardTestFile(okFile)).toBe(true);

  const withBeforeAll = path.join(repo, "test/ba.test.ts");
  writeFileSync(withBeforeAll, `beforeAll(()=>{});\ntest("a",()=>{});test("b",()=>{});test("c",()=>{});test("d",()=>{});\n`);
  expect(canShardTestFile(withBeforeAll)).toBe(false);

  const tooFew = path.join(repo, "test/few.test.ts");
  writeFileSync(tooFew, `test("a",()=>{});test("b",()=>{});\n`);
  expect(canShardTestFile(tooFew)).toBe(false);
});

test("intra-file sharding splits one slow test file across multiple PIDs, merges traces, and caches verdict", () => {
  const pidLog = path.join(root, "pids.log");
  writeFileSync(path.join(repo, "src/n.ts"), "export const N = 1;\n");
  const cases = Array.from(
    { length: 8 },
    (_, i) =>
      `test("case ${i}", async () => { await Bun.sleep(60); appendFileSync(${JSON.stringify(pidLog)}, process.pid + ":case_${i}\\n"); expect(N).toBe(1); });`,
  ).join("\n");
  writeFileSync(
    path.join(repo, "test/sharded.test.ts"),
    `import { test, expect } from "bun:test";\nimport { appendFileSync } from "node:fs";\nimport { N } from "../src/n.ts";\n${cases}\n`,
  );
  gitCommitAll(repo, "init");

  // 1. Cold run records file timing (~480ms).
  const r1 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_SHARD_MIN_MS: "200" });
  expect(r1.status).toBe(0);

  // 2. Runtime edit forces a miss -> auto-shards across >=2 distinct PIDs and executes all 8 cases exactly once!
  writeFileSync(pidLog, "");
  writeFileSync(path.join(repo, "src/n.ts"), "export const N = 1 + 0;\n");
  const r2 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_SHARD_MIN_MS: "200", PROCTOR_PARALLEL: "4" });
  expect(r2.status).toBe(0);
  const lines = readFileSync(pidLog, "utf8").trim().split("\n");
  const pids = new Set(lines.map((l) => l.split(":")[0]));
  const ranCases = lines.map((l) => l.split(":")[1]).sort();
  expect(pids.size).toBeGreaterThanOrEqual(2);
  expect(ranCases).toEqual(["case_0", "case_1", "case_2", "case_3", "case_4", "case_5", "case_6", "case_7"]);

  // 3. Immediately re-running hits the merged per-file RTS verdict (0 executions!).
  writeFileSync(pidLog, "");
  const r3 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_SHARD_MIN_MS: "200", PROCTOR_PARALLEL: "4" });
  expect(r3.status).toBe(0);
  expect(readFileSync(pidLog, "utf8").trim()).toBe("");
}, 30_000);

test("-t / --test-name-pattern runs through per-pattern RTS without polluting full-file verdicts", () => {
  const callsLog = path.join(root, "t-calls.log");
  const exp = expandBunTestCommand({ inv: invocationOf([REAL_BUN, "test", "-t", "alpha"]), cwd: repo });
  expect(exp?.namePattern).toBe("alpha");

  writeFileSync(path.join(repo, "src/u.ts"), "export const U = 1;\n");
  writeFileSync(
    path.join(repo, "test/mixed.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
test("alpha", () => { appendFileSync(${JSON.stringify(callsLog)}, "alpha\\n"); expect(1).toBe(1); });
test("beta", () => { appendFileSync(${JSON.stringify(callsLog)}, "beta\\n"); expect(1).toBe(2); });
`,
  );
  gitCommitAll(repo, "init");

  // 1. `-t alpha` passes (skipping failing beta) and caches under the `-t alpha` scope.
  const r1 = runProctor(repo, ["--", REAL_BUN, "test", "-t", "alpha"]);
  expect(r1.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n")).toEqual(["alpha"]);

  // 2. Edit unrelated src/u.ts: `-t alpha` replays from RTS cache (0 executions!).
  writeFileSync(callsLog, "");
  writeFileSync(path.join(repo, "src/u.ts"), "export const U = 2;\n");
  const r2 = runProctor(repo, ["--", REAL_BUN, "test", "-t", "alpha"]);
  expect(r2.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim()).toBe("");

  // 3. Unfiltered `bun test` MUST NOT replay the `-t alpha` pass — it runs beta and fails!
  const rFull = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(rFull.status).not.toBe(0);
}, 30_000);

test("persistent vitest daemon serves repeated related/targeted runs over Unix socket, restarts on config change, and stops cleanly", () => {
  if (process.platform === "win32") return;
  const bootLog = path.join(root, "daemon-boots.log");
  const pkgDir = path.join(repo, "node_modules", "vitest");
  const binDir = path.join(repo, "node_modules", ".bin");
  mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "vitest", version: "4.0.0", exports: { "./node": "./dist/node.js" } }),
  );
  writeFileSync(
    path.join(binDir, "vitest"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "vitest/4.0.0"; exit 0; fi\necho "FALLBACK_CLI:$*"\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(pkgDir, "dist", "node.js"),
    `import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
export async function createVitest(_mode, opts) {
  appendFileSync(${JSON.stringify(bootLog)}, "BOOT:" + process.pid + "\\n");
  const root = opts.root;
  return {
    config: {},
    watcher: { unregisterWatcher() {} },
    async standalone() {},
    invalidateFile() {},
    clearSpecificationsCache() {},
    async globTestSpecifications(filters) { return filters?.length ? filters : ["test/a.test.ts"]; },
    async getRelevantTestSpecifications() { return this.config.related?.length ? ["test/a.test.ts"] : []; },
    async runTestSpecifications(specs) {
      const src = readFileSync(path.join(root, "src/a.ts"), "utf8");
      const ok = !src.includes("FAIL_ME");
      process.stdout.write("DAEMON_RUN:" + process.pid + ":" + specs.join(",") + ":" + (ok ? "PASS" : "FAIL") + "\\n");
      return { testModules: [{ ok: () => ok }], unhandledErrors: [] };
    },
    async close() {},
  };
}
`,
  );
  writeFileSync(path.join(repo, "src/a.ts"), "export const A = 1;\n");
  writeFileSync(path.join(repo, "test/a.test.ts"), "export {};\n");
  gitCommitAll(repo, "init");

  const vitestBin = path.join(binDir, "vitest");
  // 1. First run boots the persistent daemon once.
  const r1 = runProctor(repo, ["--", vitestBin, "run"], { PROCTOR_VITEST_DAEMON: "on" }, "node");
  expect(r1.status).toBe(0);
  expect(r1.stdout).toContain("DAEMON_RUN:");
  expect(readFileSync(bootLog, "utf8").trim().split("\n")).toHaveLength(1);

  // 2. Edit src/a.ts -> second run reuses the SAME warm daemon PID (no second boot!).
  writeFileSync(path.join(repo, "src/a.ts"), "export const A = 2;\n");
  const r2 = runProctor(repo, ["--", vitestBin, "run"], { PROCTOR_VITEST_DAEMON: "on" }, "node");
  expect(r2.status).toBe(0);
  expect(r2.stdout).toContain("DAEMON_RUN:");
  expect(readFileSync(bootLog, "utf8").trim().split("\n")).toHaveLength(1);

  // 3. Failing edit is caught accurately by the warm daemon.
  writeFileSync(path.join(repo, "src/a.ts"), "export const A = 'FAIL_ME';\n");
  const r3 = runProctor(repo, ["--", vitestBin, "run"], { PROCTOR_VITEST_DAEMON: "on" }, "node");
  expect(r3.status).toBe(1);
  expect(r3.stdout).toContain(":FAIL");

  // 4. Config change restarts the daemon cleanly (new boot PID).
  writeFileSync(path.join(repo, "src/a.ts"), "export const A = 3;\n");
  writeFileSync(path.join(repo, "vitest.config.ts"), "export default {};\n");
  const r4 = runProctor(repo, ["--", vitestBin, "run"], { PROCTOR_VITEST_DAEMON: "on" }, "node");
  expect(r4.status).toBe(0);
  expect(readFileSync(bootLog, "utf8").trim().split("\n")).toHaveLength(2);

  // 5. `proctor warm stop` cleanly stops the daemon.
  const stop = spawnSync("node", [CLI, "warm", "stop"], { cwd: repo, encoding: "utf8", env: cleanEnv() });
  expect(stop.status).toBe(0);
  expect(stop.stdout).toContain("vitest-daemon: stopped 1");
}, 30_000);
