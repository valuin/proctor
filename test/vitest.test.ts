import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";

import { casEligible } from "../src/cas.ts";
import { laneOf } from "../src/runs.ts";
import {
  buildVitestArgv,
  computeVitestPackageKey,
  computeVitestSelection,
  expandVitestCommand,
  expandVitestWorkspaceCommand,
  saveVitestState,
  vitestCacheDir,
} from "../src/vitest.ts";

const cli = path.resolve(import.meta.dir, "..", "src", "proctor.js");
const dirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initGitRepo(dir: string) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function gitCommitAll(dir: string, msg: string) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("vitest adapter detection & expansion", () => {
  test("detects direct vitest run, runner wrappers, and package.json test scripts across bun/npm/pnpm/yarn", () => {
    const dir = makeTempDir("proctor-vitest-expand-");
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "pkg-a",
        scripts: {
          test: "NODE_ENV=test vitest run",
          "test:unit": "vitest run --pool=forks",
          "test:complex": "vitest run && echo done",
          "test:watch": "vitest",
        },
      }),
    );

    const direct = expandVitestCommand({ inv: invocationOf(["vitest", "run"]), cwd: dir });
    expect(direct?.canSelect).toBe(true);
    expect(direct?.positionals).toEqual([]);

    const flagRun = expandVitestCommand({ inv: invocationOf(["vitest", "--run"]), cwd: dir });
    expect(flagRun?.canSelect).toBe(true);

    const bunxRun = expandVitestCommand({ inv: invocationOf(["bunx", "vitest", "run"]), cwd: dir });
    expect(bunxRun?.canSelect).toBe(true);

    const npxRun = expandVitestCommand({ inv: invocationOf(["npx", "vitest", "run"]), cwd: dir });
    expect(npxRun?.canSelect).toBe(true);

    const pnpmExec = expandVitestCommand({ inv: invocationOf(["pnpm", "exec", "vitest", "run"]), cwd: dir });
    expect(pnpmExec?.canSelect).toBe(true);

    for (const argv of [
      ["bun", "run", "test"],
      ["npm", "test"],
      ["npm", "run", "test"],
      ["pnpm", "test"],
      ["pnpm", "run", "test"],
      ["yarn", "test"],
    ]) {
      const exp = expandVitestCommand({ inv: invocationOf(argv), cwd: dir });
      expect(exp).toBeDefined();
      expect(exp?.expandedFromScript).toBe("test");
      expect(exp?.scriptEnv).toEqual({ NODE_ENV: "test" });
      expect(exp?.canSelect).toBe(true);
    }

    // Targeted file commands must never be narrowed.
    const targeted = expandVitestCommand({ inv: invocationOf(["bun", "run", "test", "src/foo.test.ts"]), cwd: dir });
    expect(targeted?.canSelect).toBe(false);
    expect(targeted?.positionals).toEqual(["src/foo.test.ts"]);

    // Ineligible flags disable selection without rejecting the command.
    const cov = expandVitestCommand({ inv: invocationOf(["vitest", "run", "--coverage"]), cwd: dir });
    expect(cov?.canSelect).toBe(false);
    const bail = expandVitestCommand({ inv: invocationOf(["vitest", "run", "--bail=1"]), cwd: dir });
    expect(bail?.canSelect).toBe(false);

    // Watch / UI / complex shell scripts are rejected completely.
    expect(expandVitestCommand({ inv: invocationOf(["vitest", "watch"]), cwd: dir })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["vitest", "run", "--watch"]), cwd: dir })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["vitest", "run", "--ui"]), cwd: dir })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["bun", "run", "test:complex"]), cwd: dir })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["bun", "run", "test:watch"]), cwd: dir })).toBeUndefined();
  });

  test("a local vitest stands in only for the same program under the same runtime", async () => {
    const dir = makeTempDir("proctor-vitest-runtime-");
    initGitRepo(dir);
    mkdirSync(path.join(dir, "packages", "a", "node_modules", ".bin"), { recursive: true });
    const pkg = path.join(dir, "packages", "a");
    const local = path.join(pkg, "node_modules", ".bin", "vitest");
    writeFileSync(local, "#!/bin/sh\nexit 0\n");
    chmodSync(local, 0o755);
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "a", scripts: { test: "vitest run" } }));
    writeFileSync(path.join(pkg, "a.test.ts"), "");
    gitCommitAll(dir, "init");

    const plain = expandVitestCommand({ inv: invocationOf(["bunx", "vitest", "run"]), cwd: pkg })!;
    expect(plain.binPrefix).toEqual([local]);
    expect(plain.runtime).toBe("node");
    // `--bun` runs vitest under Bun, which the local bin's shebang would not.
    const underBun = expandVitestCommand({ inv: invocationOf(["bun", "x", "--bun", "vitest", "run"]), cwd: pkg })!;
    expect(underBun.binPrefix).toEqual(["bun", "x", "--bun", "vitest"]);
    expect(underBun.runtime).toBe("bun");
    expect(expandVitestCommand({ inv: invocationOf(["bunx", "--bun", "vitest", "run"]), cwd: pkg })?.runtime).toBe("bun");
    // A pass under Node never replays for a run under Bun.
    const keyOf = (expanded: typeof plain) =>
      computeVitestPackageKey({ worktree: dir, cwd: pkg, repo: "r", expanded, env: {}, vitestVersion: "vitest/4.1.8" });
    const [nodeKey, bunKey] = await Promise.all([keyOf(plain), keyOf(underBun)]);
    expect(nodeKey).toBeDefined();
    expect(bunKey).not.toBe(nodeKey);

    // On macOS and Linux these name other programs, which the local vitest must not replace.
    expect(expandVitestCommand({ inv: invocationOf(["VITEST", "run"], "darwin"), cwd: pkg })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["npx", "vitest.exe", "run"], "linux"), cwd: pkg })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["npx", "vitest.exe", "run"], "win32"), cwd: pkg })?.binPrefix).toEqual([local]);
    // Nor through a launcher of another name, or one told which package to run.
    expect(expandVitestCommand({ inv: invocationOf(["BUNX", "vitest", "run"], "darwin"), cwd: pkg })?.binPrefix).toEqual(["BUNX", "vitest"]);
    expect(expandVitestCommand({ inv: invocationOf(["npm.exe", "test"], "linux"), cwd: pkg })).toBeUndefined();
    expect(expandVitestCommand({ inv: invocationOf(["npm", "test"], "linux"), cwd: pkg })?.binPrefix).toEqual([local]);
    for (const pin of [["--package", "vitest@3"], ["-p", "vitest@3"], ["--package=vitest@3"]]) {
      const argv = ["npx", ...pin, "vitest", "run"];
      expect(expandVitestCommand({ inv: invocationOf(argv), cwd: pkg })?.binPrefix).toEqual(argv.slice(0, -1));
    }
  });

  test("expands workspace --filter commands for bun and pnpm including mixed packages", () => {
    const root = makeTempDir("proctor-vitest-ws-");
    mkdirSync(path.join(root, "packages", "alpha"), { recursive: true });
    mkdirSync(path.join(root, "packages", "beta"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    );
    writeFileSync(
      path.join(root, "packages", "alpha", "package.json"),
      JSON.stringify({ name: "@acme/alpha", scripts: { test: "vitest run" } }),
    );
    writeFileSync(
      path.join(root, "packages", "beta", "package.json"),
      JSON.stringify({ name: "@acme/beta", scripts: { test: "node --test" } }),
    );

    const bunTargets = expandVitestWorkspaceCommand({
      inv: invocationOf(["bun", "run", "--filter", "@acme/*", "test"]),
      cwd: root,
    });
    expect(bunTargets?.map((t) => [t.name, t.kind])).toEqual([
      ["@acme/alpha", "vitest"],
      ["@acme/beta", "passthrough"],
    ]);

    // `--filter '*'` must match scoped `@acme/*` packages as well as unscoped packages.
    const starTargets = expandVitestWorkspaceCommand({
      inv: invocationOf(["bun", "run", "--filter", "*", "test"]),
      cwd: root,
    });
    expect(starTargets?.map((t) => t.name)).toEqual(["@acme/alpha", "@acme/beta"]);

    const pnpmTargets = expandVitestWorkspaceCommand({
      inv: invocationOf(["pnpm", "--filter", "@acme/alpha", "test"]),
      cwd: root,
    });
    expect(pnpmTargets?.map((t) => [t.name, t.kind])).toEqual([["@acme/alpha", "vitest"]]);

    // Dependency-graph filters (`...`) fall back safely.
    expect(
      expandVitestWorkspaceCommand({ inv: invocationOf(["bun", "run", "--filter", "@acme/alpha...", "test"]), cwd: root }),
    ).toBeUndefined();
  });

  test("casEligible and laneOf cover vitest direct, wrapper, and npm/pnpm/yarn test commands", () => {
    expect(casEligible(invocationOf(["vitest", "run"]))).toBe(true);
    expect(casEligible(invocationOf(["vitest", "watch"]))).toBe(false);
    expect(casEligible(invocationOf(["vitest", "run", "--ui"]))).toBe(false);
    expect(casEligible(invocationOf(["bunx", "vitest", "run"]))).toBe(true);
    expect(casEligible(invocationOf(["npx", "vitest", "run"]))).toBe(true);
    expect(casEligible(invocationOf(["npm", "test"]))).toBe(true);
    expect(casEligible(invocationOf(["pnpm", "run", "test"]))).toBe(true);
    expect(casEligible(invocationOf(["pnpm", "--filter", "@acme/*", "test"]))).toBe(true);
    expect(casEligible(invocationOf(["npm", "run", "e2e"]))).toBe(false);

    expect(laneOf(invocationOf(["vitest", "run"]))).toBe("heavy");
    expect(laneOf(invocationOf(["bunx", "vitest", "run"]))).toBe("heavy");
    expect(laneOf(invocationOf(["pnpm", "--filter", "@acme/*", "test"]))).toBe("heavy");
  });
});

describe("vitest selection soundness & cache isolation", () => {
  test("selects changed code files since baseline and falls back to full run on any doubt", async () => {
    const repo = makeTempDir("proctor-vitest-sel-");
    const home = makeTempDir("proctor-vitest-home-");
    initGitRepo(repo);

    mkdirSync(path.join(repo, "packages", "dep", "src"), { recursive: true });
    mkdirSync(path.join(repo, "packages", "app", "src"), { recursive: true });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
    writeFileSync(path.join(repo, "packages", "dep", "package.json"), JSON.stringify({ name: "@acme/dep" }));
    writeFileSync(path.join(repo, "packages", "dep", "src", "index.ts"), "export const x = 1;\n");
    writeFileSync(
      path.join(repo, "packages", "app", "package.json"),
      JSON.stringify({
        name: "@acme/app",
        dependencies: { "@acme/dep": "workspace:*" },
        scripts: { test: "vitest run" },
      }),
    );
    writeFileSync(path.join(repo, "packages", "app", "vitest.config.ts"), "export default {};\n");
    writeFileSync(path.join(repo, "packages", "app", "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(repo, "packages", "app", "src", "fixture.json"), '{"v":1}\n');
    gitCommitAll(repo, "init");

    const appDir = path.join(repo, "packages", "app");
    const expanded = expandVitestCommand({ inv: invocationOf(["bun", "run", "test"]), cwd: appDir })!;

    // 1. Missing baseline -> full run.
    const cold = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(cold.mode).toBe("full");
    expect(cold.reason).toBe("no-baseline");
    saveVitestState(cold.statePath, cold.snapshot!);

    // 2. Edit a .ts file inside package -> narrowed `related`.
    writeFileSync(path.join(appDir, "src", "a.ts"), "export const a = 2;\n");
    const narrowed = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(narrowed.mode).toBe("related");
    expect(narrowed.changedFiles).toEqual(["packages/app/src/a.ts"]);
    // The same tree under Bun can't narrow from a baseline that passed under Node.
    const underBun = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded: { ...expanded, runtime: "bun" },
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(underBun.mode).toBe("full");

    // 3. Build argv includes `related`, `--run`, `--passWithNoTests`, `--maxWorkers`, and per-worktree fsModuleCache.
    const cacheDir = vitestCacheDir(home, repo, "packages/app");
    const relArgv = buildVitestArgv({
      expanded,
      selection: narrowed,
      worktree: repo,
      maxWorkers: 2,
      cacheDir,
      vitestMajor: 4,
    });
    expect(relArgv).toContain("related");
    expect(relArgv).toContain("--run");
    expect(relArgv).toContain("--passWithNoTests");
    expect(relArgv).toContain("--maxWorkers=2");
    expect(relArgv).toContain("--experimental.fsModuleCache");
    expect(relArgv).toContain(`--experimental.fsModuleCachePath=${cacheDir}`);

    // Vitest 3 omits `--experimental.fsModuleCache` and pairs `--minWorkers=1` with `--maxWorkers`.
    const v3Argv = buildVitestArgv({
      expanded,
      selection: narrowed,
      worktree: repo,
      maxWorkers: 2,
      cacheDir,
      vitestMajor: 3,
    });
    expect(v3Argv).not.toContain("--experimental.fsModuleCache");
    expect(v3Argv).toContain("--minWorkers=1");
    expect(v3Argv).toContain("--maxWorkers=2");

    // 4. Targeted command is never narrowed even when a baseline exists.
    const targetedExp = expandVitestCommand({ inv: invocationOf(["bun", "run", "test", "src/a.test.ts"]), cwd: appDir })!;
    const targetedSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded: targetedExp,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(targetedSel.mode).toBe("full");
    expect(targetedSel.reason).toBe("targeted");

    // 5. Merge-gate always runs full.
    const gateSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
      tier: "gate",
    });
    expect(gateSel.mode).toBe("full");
    expect(gateSel.reason).toBe("merge-gate");

    // 6. Non-code fixture edit inside package -> full fallback; top-level README.md -> narrowed `related`.
    execFileSync("git", ["checkout", "-q", "--", "."], { cwd: repo });
    writeFileSync(path.join(appDir, "README.md"), "# docs\n");
    const docSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(docSel.mode).toBe("related");
    expect(docSel.changedFiles).toEqual(["packages/app/README.md"]);

    rmSync(path.join(appDir, "README.md"));
    writeFileSync(path.join(appDir, "src", "fixture.json"), '{"v":2}\n');
    const fixtureSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(fixtureSel.mode).toBe("full");
    expect(fixtureSel.reason).toBe("non-code-pkg-file");

    // 7. Workspace dependency edit -> full fallback.
    execFileSync("git", ["checkout", "-q", "--", "."], { cwd: repo });
    writeFileSync(path.join(repo, "packages", "dep", "src", "index.ts"), "export const x = 2;\n");
    const depSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(depSel.mode).toBe("full");
    expect(depSel.reason).toBe("workspace-dep-changed");

    // 8. Config edit -> full fallback.
    execFileSync("git", ["checkout", "-q", "--", "."], { cwd: repo });
    writeFileSync(path.join(appDir, "vitest.config.ts"), "export default { test: {} };\n");
    const cfgSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(cfgSel.mode).toBe("full");
    expect(cfgSel.reason).toBe("config-or-env-changed");

    // 9. Deleted file -> full fallback.
    execFileSync("git", ["checkout", "-q", "--", "."], { cwd: repo });
    rmSync(path.join(appDir, "src", "a.ts"));
    const delSel = await computeVitestSelection({
      home,
      worktree: repo,
      cwd: appDir,
      expanded,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(delSel.mode).toBe("full");
    expect(delSel.reason).toBe("file-deleted");
  });

  test("end-to-end CLI runs full -> CAS hit -> related -> per-worktree cache isolation", () => {
    const repo = makeTempDir("proctor-vitest-e2e-");
    const wt2 = makeTempDir("proctor-vitest-wt2-");
    const home = makeTempDir("proctor-vitest-e2e-home-");
    initGitRepo(repo);

    mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(path.join(repo, "src"), { recursive: true });
    const argsLog = path.join(home, "vitest-invocations.jsonl");

    // Fake local vitest binary that logs its exact argv & cwd.
    const fakeVitest = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("vitest/4.1.8 darwin-arm64 node-v24.0.0");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");
console.log("PASS");
`;
    const binPath = path.join(repo, "node_modules", ".bin", "vitest");
    writeFileSync(binPath, fakeVitest);
    chmodSync(binPath, 0o755);

    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "e2e", scripts: { test: "vitest run" } }));
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a, b) => a + b;\n");
    gitCommitAll(repo, "init");

    // Create linked worktree with its own fake local vitest binary.
    rmSync(wt2, { recursive: true, force: true });
    execFileSync("git", ["worktree", "add", "-q", "--detach", wt2, "HEAD"], { cwd: repo });
    mkdirSync(path.join(wt2, "node_modules", ".bin"), { recursive: true });
    const binPath2 = path.join(wt2, "node_modules", ".bin", "vitest");
    writeFileSync(binPath2, fakeVitest);
    chmodSync(binPath2, 0o755);

    const env = {
      ...process.env,
      PROCTOR_HOME: home,
      PROCTOR_CAS_DIR: path.join(home, "verdicts"),
      PROCTOR_CAS_VERIFY: "0",
      PROCTOR_SLOTS: "off",
    };

    // 1. Cold full run in repo.
    execFileSync("node", [cli, "run", "bun", "run", "test"], { cwd: repo, env });
    // 2. Identical tree in wt2 hits CAS (0 new vitest invocations!).
    execFileSync("node", [cli, "run", "bun", "run", "test"], { cwd: wt2, env });
    // 3. Edit src/math.ts in repo -> narrowed `vitest related`.
    writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a, b) => a + b + 0;\n");
    execFileSync("node", [cli, "run", "bun", "run", "test"], { cwd: repo, env });
    // 4. Edit src/math.ts differently in wt2 -> inherits clean-HEAD repo baseline -> narrowed `related` with wt2's own cache dir.
    writeFileSync(path.join(wt2, "src", "math.ts"), "export const add = (a, b) => a + b + 1;\n");
    execFileSync("node", [cli, "run", "bun", "run", "test"], { cwd: wt2, env });
    // 5. Edit vitest.config.ts in wt2 -> falls back to full `run`.
    writeFileSync(path.join(wt2, "vitest.config.ts"), "export default {};\n");
    execFileSync("node", [cli, "run", "bun", "run", "test"], { cwd: wt2, env });
    // 6. Targeted single-file run never narrows and admits on the fast lane.
    execFileSync("node", [cli, "run", "bun", "run", "test", "src/math.test.ts"], { cwd: repo, env });

    const calls = readFileSync(argsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(calls).toHaveLength(5);
    expect(calls[0].argv[0]).toBe("run");
    expect(calls[1].argv[0]).toBe("related");
    expect(calls[1].argv).toContain("--passWithNoTests");
    expect(calls[2].argv[0]).toBe("related");
    expect(calls[3].argv[0]).toBe("run");
    expect(calls[4].argv[0]).toBe("run");
    expect(calls[4].argv).toContain("src/math.test.ts");

    const runs = readFileSync(path.join(home, "runs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(runs.at(-1)?.admittedLane).toBe("fast");

    const cacheFlag0 = calls[0].argv.find((a: string) => a.startsWith("--experimental.fsModuleCachePath="));
    const cacheFlag2 = calls[2].argv.find((a: string) => a.startsWith("--experimental.fsModuleCachePath="));
    expect(cacheFlag0).toBeDefined();
    expect(cacheFlag2).toBeDefined();
    expect(cacheFlag0).not.toBe(cacheFlag2);

    execFileSync("git", ["worktree", "remove", "--force", wt2], { cwd: repo });
  }, 30_000);

  test("a workspace run admits its non-Vitest packages through the lane like any job", () => {
    const repo = makeTempDir("proctor-vitest-mixed-");
    const home = makeTempDir("proctor-vitest-mixed-home-");
    initGitRepo(repo);
    mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
    const binPath = path.join(repo, "node_modules", ".bin", "vitest");
    writeFileSync(binPath, `#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("vitest/4.1.8 darwin-arm64 node-v24.0.0");\n`);
    chmodSync(binPath, 0o755);
    for (const name of ["a", "b"]) mkdirSync(path.join(repo, "packages", name), { recursive: true });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(path.join(repo, "packages", "a", "package.json"), JSON.stringify({ name: "@acme/a", scripts: { test: "vitest run" } }));
    // The other package's test lists the jobs proctor has admitted, which must include itself.
    writeFileSync(
      path.join(repo, "packages", "b", "package.json"),
      JSON.stringify({ name: "@acme/b", scripts: { test: `node ${cli} status` } }),
    );
    gitCommitAll(repo, "init");

    const out = execFileSync("node", [cli, "run", "bun", "run", "--filter", "*", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, PROCTOR_HOME: home, PROCTOR_CAS_VERIFY: "0", PROCTOR_SLOTS: "off", PROCTOR_SWEEP: "off" },
    });
    expect(out).toMatch(/- \[\w+\/\w+\] pid=\d+ .*\(@acme\/b\)/);
  });

  test("per-package content key shares verdicts across worktrees when unrelated files or packages change, and invalidates on dep edit", async () => {
    const repo = makeTempDir("proctor-vitest-pkgkey-");
    const wt2 = makeTempDir("proctor-vitest-pkgkey-wt2-");
    initGitRepo(repo);

    mkdirSync(path.join(repo, "packages", "dep", "src"), { recursive: true });
    mkdirSync(path.join(repo, "packages", "a", "src"), { recursive: true });
    mkdirSync(path.join(repo, "packages", "b", "src"), { recursive: true });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"] }));
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(repo, "README.md"), "hello\n");
    writeFileSync(path.join(repo, "packages", "dep", "package.json"), JSON.stringify({ name: "@acme/dep" }));
    writeFileSync(path.join(repo, "packages", "dep", "src", "index.ts"), "export const d = 1;\n");
    writeFileSync(
      path.join(repo, "packages", "a", "package.json"),
      JSON.stringify({ name: "@acme/a", dependencies: { "@acme/dep": "workspace:*" }, scripts: { test: "vitest run" } }),
    );
    writeFileSync(path.join(repo, "packages", "a", "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(
      path.join(repo, "packages", "b", "package.json"),
      JSON.stringify({ name: "@acme/b", scripts: { test: "vitest run" } }),
    );
    writeFileSync(path.join(repo, "packages", "b", "src", "b.ts"), "export const b = 1;\n");
    gitCommitAll(repo, "init");

    rmSync(wt2, { recursive: true, force: true });
    execFileSync("git", ["worktree", "add", "-q", "--detach", wt2, "HEAD"], { cwd: repo });

    const expA1 = expandVitestCommand({ inv: invocationOf(["bun", "run", "test"]), cwd: path.join(repo, "packages", "a") })!;
    const expA2 = expandVitestCommand({ inv: invocationOf(["bun", "run", "test"]), cwd: path.join(wt2, "packages", "a") })!;

    const k1 = await computeVitestPackageKey({
      worktree: repo,
      cwd: path.join(repo, "packages", "a"),
      repo: "acme",
      expanded: expA1,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(k1).toBeDefined();

    // Edit README.md and sibling package b in wt2: @acme/a's key MUST stay identical!
    writeFileSync(path.join(wt2, "README.md"), "changed docs\n");
    writeFileSync(path.join(wt2, "packages", "b", "src", "b.ts"), "export const b = 999;\n");
    const k2 = await computeVitestPackageKey({
      worktree: wt2,
      cwd: path.join(wt2, "packages", "a"),
      repo: "acme",
      expanded: expA2,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(k2).toBe(k1);

    // Edit workspace dependency @acme/dep in wt2: @acme/a's key MUST change!
    writeFileSync(path.join(wt2, "packages", "dep", "src", "index.ts"), "export const d = 2;\n");
    const k3 = await computeVitestPackageKey({
      worktree: wt2,
      cwd: path.join(wt2, "packages", "a"),
      repo: "acme",
      expanded: expA2,
      env: {},
      vitestVersion: "vitest/4.1.8",
    });
    expect(k3).not.toBe(k1);

    execFileSync("git", ["worktree", "remove", "--force", wt2], { cwd: repo });
  });
});
