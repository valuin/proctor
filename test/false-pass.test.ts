// Each test here once got a pass from proctor for code that plain `bun test` or Vitest fails.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expandCompoundCheck } from "../src/compound.ts";
import { invocationOf } from "../src/invocation.ts";
import { discoverPlaywrightSpecs } from "../src/playwright.ts";
import { computeVitestPackageKey, computeVitestSelection, expandVitestCommand, saveVitestState } from "../src/vitest.ts";
import { cleanEnv, gitCommitAll, gitInit } from "./harness.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
let home: string;
let repo: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-false-pass-home-"));
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-false-pass-repo-")));
  gitInit(repo);
});
afterEach(() => {
  spawnSync("node", [cli, "warm", "stop"], { env: cleanEnv(home) });
  for (const dir of [home, repo]) rmSync(dir, { recursive: true, force: true });
});

function write(files: Record<string, string | object>) {
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(repo, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  }
}
function commit(files: Record<string, string | object>) {
  write(files);
  gitCommitAll(repo, "files");
}
function proctor(argv: string[], { cwd = ".", env = {} }: { cwd?: string; env?: Record<string, string> } = {}) {
  // Not Bun, which would load the .env files into proctor itself.
  const res = spawnSync("node", [cli, "run", "--", ...argv], { cwd: path.join(repo, cwd), encoding: "utf8", env: cleanEnv(home, env) });
  return { exit: res.status, out: res.stdout + res.stderr };
}
const bunTest = [process.execPath, "test"];
const expects = (body: string) => `import { expect, test } from "bun:test";\n${body}\n`;

test("tests in folders named build or out run", () => {
  commit({
    "src/ok.test.ts": expects('test("ok", () => {});'),
    "src/build/a.test.ts": expects('test("in build", () => expect(1).toBe(2));'),
    "out/b.test.ts": expects('test("in out", () => expect(1).toBe(2));'),
    "e2e/build/deep/er/and/deeper/c.spec.ts": "",
  });
  const { exit, out } = proctor(bunTest);
  expect(out).toContain("(fail) in build");
  expect(out).toContain("(fail) in out");
  expect(exit).toBe(1);
  expect(discoverPlaywrightSpecs(repo)).toEqual(["e2e/build/deep/er/and/deeper/c.spec.ts"]);
});

test("a test script's pre and post hooks run", () => {
  commit({
    "package.json": { scripts: { pretest: "echo PRE-RAN", test: "bun test", posttest: "echo POST-RAN && exit 1" } },
    "a.test.ts": expects('test("ok", () => {});'),
  });
  for (let i = 0; i < 2; i++) {
    const { exit, out } = proctor([process.execPath, "run", "test"]);
    expect(out).toContain("PRE-RAN");
    expect(out).toContain("POST-RAN");
    expect(exit).toBe(1);
  }
});

test("a check script that starts with a shell word is left to the shell", () => {
  const plan = (check: string) => {
    write({ "package.json": { scripts: { check, lint: "oxlint ." } } });
    return expandCompoundCheck({ inv: invocationOf(["bun", "run", "check"]), cwd: repo });
  };
  expect(plan("oxlint . && tsc --noEmit")?.totalSteps).toBe(2);
  for (const first of ["cd sub", "export CI=1", "A=1 cd sub", "source env.sh", "set -e"]) {
    expect(plan(`${first} && oxlint . && tsc --noEmit`)).toBeUndefined();
  }
});

for (const [via, files] of Object.entries<Record<string, string | object>>({
  "a tsconfig path": { "tsconfig.json": { compilerOptions: { paths: { "@/*": ["./src/*"] } } }, "src/n.ts": 'import { b } from "@/u";\nexport const useB = () => b;\n' },
  "a package.json import": { "package.json": { imports: { "#lib/*": "./src/*.ts" } }, "src/n.ts": 'import { b } from "#lib/u";\nexport const useB = () => b;\n' },
  "a workspace package": { "package.json": { name: "root" }, "src/package.json": { name: "@w/lib", exports: { "./u": "./u.ts" } }, "src/n.ts": 'import { b } from "@w/lib/u";\nexport const useB = () => b;\n' },
})) {
  test(`an edit to an export that ${via} reaches reruns the test`, () => {
    if (via === "a workspace package") {
      mkdirSync(path.join(repo, "node_modules", "@w"), { recursive: true });
      symlinkSync("../../src", path.join(repo, "node_modules", "@w", "lib"));
    }
    commit({
      ".gitignore": "node_modules\n",
      ...files,
      "src/u.ts": "export const a = 1;\nexport const b = 2;\n",
      "t/a.test.ts": expects('import { a } from "../src/u";\nimport { useB } from "../src/n";\ntest("sum", () => expect(a + useB()).toBe(3));'),
    });
    expect(proctor(bunTest).exit).toBe(0);
    write({ "src/u.ts": "export const a = 1;\nexport const b = 999;\n" });
    expect(proctor(bunTest).exit).toBe(1);
  });
}

test("an edit to an export no importer uses still replays, with an installed package in the trace", () => {
  commit({
    ".gitignore": "node_modules\n",
    "node_modules/dep/package.json": { name: "dep", main: "index.js" },
    "node_modules/dep/index.js": "export const one = 1;\n",
    "u.ts": "export const a = 1;\nexport const b = 2;\n",
    "a.test.ts": expects('import path from "node:path";\nimport { one } from "dep";\nimport { a } from "./u";\ntest("a", () => expect([a, path.sep.length]).toEqual([one, 1]));'),
  });
  expect(proctor(bunTest).exit).toBe(0);
  write({ "u.ts": "export const a = 1;\nexport const b = 3;\n" });
  expect(proctor(bunTest).out).toContain("rts: 1/1 files cached");
});

for (const [how, body] of Object.entries({
  "Bun.$": "await Bun.$`cat data.txt`.text()",
  "an imported $": 'await (await import("bun")).$`cat data.txt`.text()',
  "$ after its cwd is set": "await Bun.$.cwd(process.cwd())`cat data.txt`.text()",
  "a new shell": "await new Bun.$.Shell()`cat data.txt`.text()",
})) {
  test(`a file read by a command run with ${how} counts as an input`, () => {
    commit({ "data.txt": "hi\n", "a.test.ts": expects(`test("reads", async () => expect((${body}).trim()).toBe("hi"));`) });
    expect(proctor(bunTest)).toMatchObject({ exit: 0 });
    write({ "data.txt": "changed\n" });
    expect(proctor(bunTest).exit).toBe(1);
  });
}

for (const [file, flags] of [[".env.test", []], [".env", []], [".env.test.local", []], ["ci.vars", ["--env-file=ci.vars"]]] as const) {
  test(`an edit to a package's ${file} reruns its tests`, () => {
    commit({ ".gitignore": "ci.vars\n.env*\n", "services/api/package.json": { name: "api" }, "services/api/a.test.ts": expects('test("mode", () => expect(process.env.MODE_X).toBe("a"));') });
    write({ [`services/api/${file}`]: "MODE_X=a\n" });
    const run = () => proctor([...bunTest, ...flags], { cwd: "services/api" }).exit;
    expect(run()).toBe(0);
    write({ [`services/api/${file}`]: "MODE_X=b\n" });
    expect(run()).toBe(1);
  });
}

test("tests that share state in one slow file run together unless sharding is asked for", () => {
  commit({
    "a.test.ts": expects('let n = 0;\ntest("1", () => expect(++n).toBe(1));\ntest("2", () => expect(++n).toBe(2));\ntest("3", () => expect(++n).toBe(3));\ntest("4", () => expect(++n).toBe(4));'),
  });
  expect(proctor(bunTest).exit).toBe(0);
  // A long recorded time is what made proctor split the file.
  const timings = path.join(home, "file-timings.json");
  const saved = JSON.parse(readFileSync(timings, "utf8")) as Record<string, Record<string, number>>;
  for (const files of Object.values(saved)) for (const file of Object.keys(files)) files[file] = 60_000;
  writeFileSync(timings, JSON.stringify(saved));
  write({ "a.test.ts": `${readFileSync(path.join(repo, "a.test.ts"), "utf8")}// edited\nexport {};\nconsole.log("again");\n` });
  expect(proctor(bunTest, { env: { PROCTOR_PARALLEL: "4" } })).toMatchObject({ exit: 0 });
});

// Vitest

const packageKey = (cwd: string) => {
  const dir = path.join(repo, cwd);
  const expanded = expandVitestCommand({ inv: invocationOf(["vitest", "run"]), cwd: dir })!;
  return computeVitestPackageKey({ worktree: repo, cwd: dir, repo: "r", expanded, env: {}, vitestVersion: "vitest/4.1.8" });
};
const app = (dependencies: Record<string, string>, source = 'import "lib";\n') => ({
  ".gitignore": "node_modules\n",
  "packages/app/package.json": { name: "app", dependencies },
  "packages/app/tsconfig.json": { extends: "../../tsconfig.base.json" },
  "packages/app/a.test.ts": source,
  "packages/lib/package.json": { name: "lib" },
  "packages/lib/index.ts": "export const x = 1;\n",
  "packages/other/index.ts": "export const y = 1;\n",
  "tsconfig.base.json": {},
});

for (const [layout, spec, extra] of [
  ["npm workspaces", "*", { "package.json": { workspaces: ["packages/*"] } }],
  ["a version range", "^1.0.0", { "package.json": { workspaces: ["packages/*"] } }],
  ["pnpm-workspace.yaml", "workspace:*", { "pnpm-workspace.yaml": "packages:\n  - packages/*\n" }],
] as const) {
  test(`a package's Vitest key covers a sibling it depends on through ${layout}`, async () => {
    commit({ ...app({ lib: spec }), ...extra });
    if (layout === "pnpm-workspace.yaml") {
      mkdirSync(path.join(repo, "packages/app/node_modules"));
      symlinkSync("../../lib", path.join(repo, "packages/app/node_modules/lib"));
    }
    const before = await packageKey("packages/app");
    expect(before).toBeDefined();
    write({ "packages/other/index.ts": "export const y = 2;\n" });
    expect(await packageKey("packages/app")).toBe(before!);
    write({ "packages/lib/index.ts": "export const x = 2;\n" });
    expect(await packageKey("packages/app")).not.toBe(before!);
    const other = await packageKey("packages/app");
    write({ "tsconfig.base.json": { compilerOptions: { strict: true } } });
    expect(await packageKey("packages/app")).not.toBe(other!);
  });
}

test("a package's Vitest key follows paths out of the package, and paths out of those folders", async () => {
  commit({
    ...app({}, 'import "../lib/index";\nconst dir = "../../scripts/tools/run";\nconst data = "../../rates.json";\nconst odd = "../../rates.json/x";\n'),
    "rates.json": {},
    "scripts/tools/run.ts": 'import "../shared/log";\n',
    "scripts/shared/log.ts": "export {};\n",
  });
  let key = await packageKey("packages/app");
  expect(key).toBeDefined();
  write({ "packages/other/index.ts": "export const y = 2;\n" });
  expect(await packageKey("packages/app")).toBe(key!);
  for (const file of ["rates.json", "scripts/shared/log.ts", "scripts/tools/run.ts", "packages/lib/index.ts"]) {
    write({ [file]: "export const changed = 1;\n" });
    const next = await packageKey("packages/app");
    expect(next).toBeDefined();
    expect(next).not.toBe(key!);
    key = next;
  }
});

test("a package whose inputs can't be told apart has no Vitest key of its own", async () => {
  commit(app({ lib: "workspace:*" })); // Neither installed nor in a readable workspace list.
  expect(await packageKey("packages/app")).toBeUndefined();
  commit(app({}, 'const all = "../*/index.ts";\n'));
  expect(await packageKey("packages/app")).toBeUndefined();
});

test("deleting or renaming an untracked file forces a full Vitest run", async () => {
  commit({ "package.json": { name: "p" }, "a.test.ts": "" });
  const select = () =>
    computeVitestSelection({ home, worktree: repo, cwd: repo, repo: "r", expanded: expandVitestCommand({ inv: invocationOf(["vitest", "run"]), cwd: repo })!, env: {}, vitestVersion: "vitest/4.1.8" });
  write({ "price.ts": "export const p = 1;\n" });
  const first = await select();
  saveVitestState(first.statePath, first.snapshot!);
  renameSync(path.join(repo, "price.ts"), path.join(repo, "pricing.ts"));
  expect(await select()).toMatchObject({ mode: "full", reason: "file-deleted" });
});

// Stands in for Vitest: like the real one, it keeps a file as first loaded until `invalidateFile`.
const fakeVitest = `import { readFileSync } from "node:fs";
import path from "node:path";
export async function createVitest(_mode, { root }) {
  const file = path.join(root, "src/a.ts");
  const loaded = new Map();
  return {
    config: {},
    projects: [{ vite: { environments: { ssr: { moduleGraph: { fileToModulesMap: loaded } } } } }],
    async standalone() {},
    invalidateFile(f) { loaded.delete(f); },
    async globTestSpecifications() { return ["test/a.test.ts"]; },
    async getRelevantTestSpecifications() { return ["test/a.test.ts"]; },
    async runTestSpecifications() {
      if (!loaded.has(file)) loaded.set(file, readFileSync(file, "utf8"));
      const ok = !loaded.get(file).includes("BROKEN");
      console.log("WARM_RUN " + (ok ? "PASS" : "FAIL"));
      return { testModules: [{ ok: () => ok }], unhandledErrors: [] };
    },
    async close() {},
  };
}
`;

test.skipIf(process.platform === "win32")("a warm Vitest run sees files that a branch switch or a revert changed", { timeout: 30_000 }, () => {
  const bin = path.join(repo, "node_modules/.bin/vitest");
  commit({
    ".gitignore": "node_modules\n",
    "node_modules/vitest/package.json": { name: "vitest", version: "4.0.0", type: "module", exports: { "./node": "./node.js" } },
    "node_modules/vitest/node.js": fakeVitest,
    "package.json": { name: "p" },
    "src/a.ts": "export const a = 1;\n",
    "test/a.test.ts": "export {};\n",
  });
  mkdirSync(path.dirname(bin), { recursive: true });
  writeFileSync(bin, '#!/bin/sh\n[ "$1" = --version ] && echo vitest/4.0.0 || echo COLD_RUN\n', { mode: 0o755 });
  const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: repo, env: cleanEnv(home) }).status).toBe(0);
  git("branch", "good");
  commit({ "src/a.ts": "export const a = 'BROKEN';\n" });
  git("branch", "bad");

  let step = 0;
  const expectWarm = (result: string) => {
    write({ "step.txt": String(++step) }); // So that a saved pass doesn't answer.
    expect(proctor([bin, "run"], { env: { PROCTOR_VITEST_DAEMON: "on" } }).out).toContain(`WARM_RUN ${result}`);
  };
  git("checkout", "-q", "good");
  expectWarm("PASS");
  git("checkout", "-q", "bad");
  expectWarm("FAIL");
  git("checkout", "-q", "good");
  expectWarm("PASS");
  write({ "src/a.ts": "export const a = 'BROKEN';\n" });
  expectWarm("FAIL");
  git("checkout", "-q", "--", "src/a.ts");
  expectWarm("PASS");
});
