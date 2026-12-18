import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { decomposeExportHashes } from "../src/export-hash.ts";
import { parseHookPayload } from "../src/shadow.ts";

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

function runProctor(cwd: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(REAL_BUN, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(extraEnv),
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "proctor-wave3-"));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "test"), { recursive: true });
  gitInit(repo);
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "w3-test", private: true }));
});

afterEach(() => {
  runProctor(repo, ["shadow", "stop"]);
  rmSync(root, { recursive: true, force: true });
});

test("decomposeExportHashes isolates per-export transitive closures and rejects top-level side effects", () => {
  const v1 = `
function helperA(x: number): number { return x + 1; }
export function fnA(x: number): number { return helperA(x) * 2; }
export function fnB(x: number): number { return x - 1; }
export const CONST_C = 42;
`;
  const v2 = `
function helperA(x: number): number { return x + 99; }
export function fnA(x: number): number { return helperA(x) * 2; }
export function fnB(x: number): number { return x - 1; }
export const CONST_C = 42;
`;
  const m1 = decomposeExportHashes("src/u.ts", v1);
  const m2 = decomposeExportHashes("src/u.ts", v2);
  expect(m1).toBeDefined();
  expect(m2).toBeDefined();
  expect(m1!.get("fnA")).not.toBe(m2!.get("fnA"));
  expect(m1!.get("fnB")).toBe(m2!.get("fnB"));
  expect(m1!.get("CONST_C")).toBe(m2!.get("CONST_C"));

  // Top-level side effect or mutable state must return undefined (safe whole-file fallback).
  expect(decomposeExportHashes("src/se.ts", `console.log("init");\nexport function f() { return 1; }\n`)).toBeUndefined();
  expect(decomposeExportHashes("src/mut.ts", `let n = 0;\nexport function f() { return ++n; }\n`)).toBeUndefined();
  expect(decomposeExportHashes("src/def.ts", `export default function f() { return 1; }\n`)).toBeUndefined();
});

test("export-level early cutoff reruns only tests referencing the edited export and falls back for namespace/side-effect modules", () => {
  const callsLog = path.join(root, "exp-calls.log");
  writeFileSync(
    path.join(repo, "src/utils.ts"),
    `function hA(n: number): number { return n + 1; }\nexport function fnA(n: number): number { return hA(n); }\nexport function fnB(n: number): number { return n * 10; }\n`,
  );
  writeFileSync(
    path.join(repo, "test/a.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { fnA } from "../src/utils.ts";
test("a", () => { appendFileSync(${JSON.stringify(callsLog)}, "a\\n"); expect(typeof fnA(1)).toBe("number"); });
`,
  );
  writeFileSync(
    path.join(repo, "test/b.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { fnB } from "../src/utils.ts";
test("b", () => { appendFileSync(${JSON.stringify(callsLog)}, "b\\n"); expect(fnB(2)).toBe(20); });
`,
  );
  writeFileSync(
    path.join(repo, "test/ns.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import * as U from "../src/utils.ts";
test("ns", () => { appendFileSync(${JSON.stringify(callsLog)}, "ns\\n"); expect(U.fnB(2)).toBe(20); });
`,
  );
  gitCommitAll(repo, "init");

  // 1. Cold run: all 3 files run.
  const r1 = runProctor(repo, ["run", "--", REAL_BUN, "test"]);
  expect(r1.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["a", "b", "ns"]);

  // 2. Edit helper hA used only by fnA: `a` and namespace-importing `ns` rerun; `b` hits export-level early cutoff!
  writeFileSync(callsLog, "");
  writeFileSync(
    path.join(repo, "src/utils.ts"),
    `function hA(n: number): number { return n + 50; }\nexport function fnA(n: number): number { return hA(n); }\nexport function fnB(n: number): number { return n * 10; }\n`,
  );
  const r2 = runProctor(repo, ["run", "--", REAL_BUN, "test"]);
  expect(r2.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["a", "ns"]);

  // 3. Add a top-level side effect to src/utils.ts: module is no longer pure, so `b` MUST rerun too!
  writeFileSync(callsLog, "");
  writeFileSync(
    path.join(repo, "src/utils.ts"),
    `globalThis.__touched = true;\nfunction hA(n: number): number { return n + 50; }\nexport function fnA(n: number): number { return hA(n); }\nexport function fnB(n: number): number { return n * 10; }\n`,
  );
  const r3 = runProctor(repo, ["run", "--", REAL_BUN, "test"]);
  expect(r3.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["a", "b", "ns"]);
}, 30_000);

test("proctor shadow pre-populates RTS verdicts in the background so foreground bun test replays with zero executions", async () => {
  const callsLog = path.join(root, "shadow-calls.log");
  writeFileSync(path.join(repo, "src/v.ts"), "export const V = 1;\n");
  writeFileSync(
    path.join(repo, "test/s.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { V } from "../src/v.ts";
test("shadowed", () => { appendFileSync(${JSON.stringify(callsLog)}, "ran:" + V + "\\n"); expect(V).toBeGreaterThan(0); });
`,
  );
  gitCommitAll(repo, "init");

  // 1. Launch speculative shadow run (returns immediately) and wait for it to finish writing the verdict.
  const launch = runProctor(repo, ["shadow", repo, "--debounce", "0", "--", REAL_BUN, "test"]);
  expect(launch.status).toBe(0);

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(callsLog, "utf8").includes("ran:1")) break;
    } catch { /* waiting */ }
    await Bun.sleep(50);
  }
  expect(readFileSync(callsLog, "utf8")).toContain("ran:1");
  // Wait briefly for shadow worker to finish writing verdict file.
  await Bun.sleep(250);

  // 2. Foreground `bun test` immediately replays the verdict stored by `proctor shadow` (0 executions!).
  writeFileSync(callsLog, "");
  const fg = runProctor(repo, ["run", "--", REAL_BUN, "test"]);
  expect(fg.status).toBe(0);
  expect(fg.stderr).toContain("[proctor-cas] hit");
  expect(readFileSync(callsLog, "utf8").trim()).toBe("");
}, 30_000);

test("proctor shadow --hook parses Claude, Codex, Antigravity, and Gemini CLI payloads, skips docs, and emits {}", () => {
  const srcFile = path.join(repo, "src/v.ts");
  writeFileSync(srcFile, "export const V = 1;\n");
  expect(parseHookPayload(JSON.stringify({ cwd: repo, tool_input: { file_path: srcFile } }))).toEqual({
    dir: path.join(repo, "src"),
    filePath: srcFile,
  });
  expect(parseHookPayload(JSON.stringify({ workspacePaths: [repo], toolCall: { args: { Path: srcFile } } }))).toEqual({
    dir: path.join(repo, "src"),
    filePath: srcFile,
  });
  expect(parseHookPayload(JSON.stringify({ cwd: repo, tool_input: { path: "src/v.ts" } }))).toEqual({
    dir: path.join(repo, "src"),
    filePath: srcFile,
  });

  // Non-code edit (.md) returns {} immediately without failing.
  const mdPayload = JSON.stringify({ cwd: repo, tool_input: { file_path: path.join(repo, "README.md") } });
  const r = spawnSync(REAL_BUN, [CLI, "shadow", "--hook", "--debounce", "0"], {
    cwd: repo,
    input: mdPayload,
    encoding: "utf8",
    env: cleanEnv(),
  });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("{}");
});
