import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
  return spawnSync(REAL_BUN, [CLI, "run", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(extraEnv),
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "proctor-wave1-"));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "test"), { recursive: true });
  gitInit(repo);
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "w1-test", private: true }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("semantic early-cutoff skips RTS reruns on type/comment edits, reruns on runtime or fs-read edits and gate tier", () => {
  const callsLog = path.join(root, "calls.log");
  writeFileSync(
    path.join(repo, "src/lib.ts"),
    `export interface Item { id: string; n: number }\nexport function double(i: Item): number { return i.n * 2; }\n`,
  );
  writeFileSync(
    path.join(repo, "test/imported.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { double } from "../src/lib.ts";
test("double", () => { appendFileSync(${JSON.stringify(callsLog)}, "imported\\n"); expect(double({ id: "a", n: 3 })).toBe(6); });
`,
  );
  writeFileSync(
    path.join(repo, "test/fsread.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
test("reads source text", () => {
  appendFileSync(${JSON.stringify(callsLog)}, "fsread\\n");
  const txt = readFileSync(path.join(process.cwd(), "src/lib.ts"), "utf8");
  expect(txt).toContain("export function double");
});
`,
  );
  gitCommitAll(repo, "init");

  // 1. Cold run: both files run.
  const r1 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r1.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["fsread", "imported"]);

  // 2. Type/comment-only edit in src/lib.ts: `imported.test.ts` hits semantic early cutoff; `fsread.test.ts` reruns!
  writeFileSync(callsLog, "");
  writeFileSync(
    path.join(repo, "src/lib.ts"),
    `/** JSDoc added */\nexport type Tag = "x" | "y";\nexport interface Item { id: string; n: number; tag?: Tag }\nexport function double(i: Item): number { /* comment */ return i.n * 2; }\n`,
  );
  const r2 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r2.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n")).toEqual(["fsread"]);

  // 3. Runtime edit in src/lib.ts: `imported.test.ts` MUST rerun.
  writeFileSync(callsLog, "");
  writeFileSync(
    path.join(repo, "src/lib.ts"),
    `export interface Item { id: string; n: number }\nexport function double(i: Item): number { return i.n * 2 + 0; }\n`,
  );
  const r3 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r3.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["fsread", "imported"]);

  // 4. Gate tier always uses raw SHA-256 (even type-only edits rerun on --tier gate).
  writeFileSync(callsLog, "");
  writeFileSync(
    path.join(repo, "src/lib.ts"),
    `// gate comment\nexport interface Item { id: string; n: number }\nexport function double(i: Item): number { return i.n * 2 + 0; }\n`,
  );
  const r4 = runProctor(repo, ["--tier", "gate", "--", REAL_BUN, "test"]);
  expect(r4.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["fsread", "imported"]);
}, 30_000);

test("failure-first pre-wave skips passing misses on inner fail-fast, runs all once fixed or on gate tier", () => {
  const callsLog = path.join(root, "fail-calls.log");
  writeFileSync(path.join(repo, "src/val.ts"), `export const VAL = 1;\n`);
  writeFileSync(
    path.join(repo, "test/ok_a.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { VAL } from "../src/val.ts";
test("ok a", () => { appendFileSync(${JSON.stringify(callsLog)}, "ok_a\\n"); expect(VAL).toBeGreaterThan(0); });
`,
  );
  writeFileSync(
    path.join(repo, "test/ok_b.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { VAL } from "../src/val.ts";
test("ok b", () => { appendFileSync(${JSON.stringify(callsLog)}, "ok_b\\n"); expect(VAL).toBeGreaterThan(0); });
`,
  );
  writeFileSync(
    path.join(repo, "test/broken.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { VAL } from "../src/val.ts";
test("broken", () => { appendFileSync(${JSON.stringify(callsLog)}, "broken\\n"); expect(VAL).toBe(42); });
`,
  );
  gitCommitAll(repo, "init");

  // 1. First failing run records test/broken.test.ts in last-failed.json.
  const r1 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r1.status).not.toBe(0);

  // 2. Edit shared src/val.ts to still-broken value (2): fail-fast runs ONLY broken.test.ts and skips ok_a/ok_b!
  writeFileSync(callsLog, "");
  writeFileSync(path.join(repo, "src/val.ts"), `export const VAL = 2;\n`);
  const r2 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r2.status).not.toBe(0);
  expect(r2.stderr).toContain("fail-fast:");
  expect(readFileSync(callsLog, "utf8").trim().split("\n")).toEqual(["broken"]);

  // 3. On --tier gate, fail-fast never skips the other files.
  writeFileSync(callsLog, "");
  writeFileSync(path.join(repo, "src/val.ts"), `export const VAL = 3;\n`);
  const rGate = runProctor(repo, ["--tier", "gate", "--", REAL_BUN, "test"]);
  expect(rGate.status).not.toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["broken", "ok_a", "ok_b"]);

  // 4. Fix src/val.ts to 42: broken passes in pre-wave and ok_a/ok_b run and pass right after.
  writeFileSync(callsLog, "");
  writeFileSync(path.join(repo, "src/val.ts"), `export const VAL = 42;\n`);
  const r3 = runProctor(repo, ["--", REAL_BUN, "test"]);
  expect(r3.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["broken", "ok_a", "ok_b"]);
}, 30_000);

test("trace rescue keeps linked worktree commondir, node_modules Bun.Glob, and cleaned ephemeral dirs traceable", () => {
  const callsLog = path.join(root, "wt-calls.log");
  writeFileSync(path.join(repo, "src/other.ts"), `export const o = 1;\n`);
  writeFileSync(
    path.join(repo, "test/commondir.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
test("reads linked git commondir", () => {
  appendFileSync(${JSON.stringify(callsLog)}, "commondir\\n");
  const dot = readFileSync(path.join(process.cwd(), ".git"), "utf8").trim();
  const gd = dot.replace(/^gitdir:\\s*/, "");
  expect(readFileSync(path.join(gd, "commondir"), "utf8").trim().length).toBeGreaterThan(0);
});
`,
  );
  writeFileSync(
    path.join(repo, "test/glob.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import path from "node:path";
test("glob in node_modules", () => {
  appendFileSync(${JSON.stringify(callsLog)}, "glob\\n");
  const hits = [...new Bun.Glob("*.json").scanSync({ cwd: path.join(process.cwd(), "node_modules/pkg-a") })];
  expect(hits).toContain("package.json");
});
`,
  );
  writeFileSync(
    path.join(repo, "test/ephemeral.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
test("creates and cleans temp dir inside worktree", () => {
  appendFileSync(${JSON.stringify(callsLog)}, "ephemeral\\n");
  const d = path.join(process.cwd(), ".tmp-ephem-dir");
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, "f.txt"), "hi");
  expect(readFileSync(path.join(d, "f.txt"), "utf8")).toBe("hi");
  rmSync(d, { recursive: true, force: true });
});
`,
  );
  writeFileSync(
    path.join(repo, "test/leaky.test.ts"),
    `import { test, expect } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
test("leaves file behind in worktree", () => {
  appendFileSync(${JSON.stringify(callsLog)}, "leaky\\n");
  writeFileSync(path.join(process.cwd(), ".left-behind.tmp"), "dirty");
  expect(true).toBe(true);
});
`,
  );
  gitCommitAll(repo, "init");

  const wt = path.join(root, "linked-wt");
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wt], { cwd: repo });
  mkdirSync(path.join(wt, "node_modules/pkg-a"), { recursive: true });
  writeFileSync(path.join(wt, "node_modules/pkg-a/package.json"), `{"name":"pkg-a","version":"1.0.0"}\n`);

  // 1. Cold run in linked worktree.
  const r1 = runProctor(wt, ["--", REAL_BUN, "test"]);
  expect(r1.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n").sort()).toEqual(["commondir", "ephemeral", "glob", "leaky"]);

  // 2. Edit unrelated file: commondir, glob, and ephemeral MUST hit RTS cache; leaky (left file behind) MUST rerun!
  writeFileSync(callsLog, "");
  writeFileSync(path.join(wt, "src/other.ts"), `export const o = 2;\n`);
  const r2 = runProctor(wt, ["--", REAL_BUN, "test"]);
  expect(r2.status).toBe(0);
  expect(readFileSync(callsLog, "utf8").trim().split("\n")).toEqual(["leaky"]);
}, 30_000);

test("pglite post-DDL snapshot skips repeated migration execs and falls back cleanly when schema changes", () => {
  const execLog = path.join(root, "ddl-exec.log");
  const pkgDir = path.join(repo, "node_modules", "@electric-sql", "pglite");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@electric-sql/pglite", version: "0.99.0-mock", main: "./index.js" }));
  writeFileSync(
    path.join(pkgDir, "index.js"),
    `const fs = require("node:fs");
class PGlite {
  constructor(opts = {}) {
    this.closed = false;
    this.state = "empty";
    this.waitReady = (async () => {
      if (opts && opts.loadDataDir) {
        const txt = await opts.loadDataDir.text();
        this.state = txt;
      }
    })();
  }
  static async create(opts) { const p = new PGlite(opts); await p.waitReady; return p; }
  async exec(sql) {
    await this.waitReady;
    fs.appendFileSync(${JSON.stringify(execLog)}, "EXEC:" + sql.slice(0, 30) + "\\n");
    this.state = "migrated:" + sql.length;
    return [{ rows: [], fields: [], affectedRows: 0 }];
  }
  async query(q) {
    await this.waitReady;
    return { rows: [{ state: this.state, q }] };
  }
  async dumpDataDir() {
    await this.waitReady;
    return new Blob([this.state]);
  }
  async clone() { return new PGlite({ loadDataDir: await this.dumpDataDir() }); }
  async close() { this.closed = true; }
}
module.exports = { PGlite };
`,
  );
  const bigDdl = Array.from({ length: 10 }, (_, i) => `CREATE TABLE t_${i} (id SERIAL PRIMARY KEY, name TEXT NOT NULL);`).join("\n");
  writeFileSync(path.join(repo, "schema.sql"), bigDdl);
  writeFileSync(
    path.join(repo, "test/pg.test.ts"),
    `import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const ddl = readFileSync(path.join(process.cwd(), "schema.sql"), "utf8");
for (let i = 0; i < 3; i++) {
  test("db " + i, async () => {
    const pg = new PGlite();
    const res = await pg.exec(ddl);
    expect(Array.isArray(res)).toBe(true);
    const q = await pg.query("SELECT 1");
    expect(q.rows[0].state).toBe("migrated:" + ddl.length);
    await pg.close();
  });
}
`,
  );
  gitCommitAll(repo, "init");

  // 1. First run: instance 0 executes DDL and saves post-DDL snapshot; instances 1 and 2 skip exec()!
  const r1 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_CAS: "shadow", PROCTOR_PGLITE_SNAP: "on" });
  expect(r1.status).toBe(0);
  expect(readFileSync(execLog, "utf8").trim().split("\n")).toHaveLength(1);

  // 2. Second run (same schema, CAS shadow forces execution): ALL 3 instances load post-DDL snapshot (0 execs!).
  writeFileSync(execLog, "");
  const r2 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_CAS: "shadow", PROCTOR_PGLITE_SNAP: "on" });
  expect(r2.status).toBe(0);
  expect(readFileSync(execLog, "utf8").trim()).toBe("");

  // 3. Schema changes: instance 0 detects sqlHash mismatch, falls back to empty, executes new DDL (1 exec),
  //    and re-snapshots so instances 1 & 2 skip exec() on the new schema!
  writeFileSync(execLog, "");
  writeFileSync(path.join(repo, "schema.sql"), `${bigDdl}\nCREATE TABLE t_extra (id INT);`);
  const r3 = runProctor(repo, ["--", REAL_BUN, "test"], { PROCTOR_CAS: "shadow", PROCTOR_PGLITE_SNAP: "on" });
  expect(r3.status).toBe(0);
  expect(readFileSync(execLog, "utf8").trim().split("\n")).toHaveLength(1);
}, 30_000);
