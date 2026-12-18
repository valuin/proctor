// Expands `bun test` and simple `bun run test*` scripts into structured test
// invocations and discovers matching test files for per-file Ekstazi RTS.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { forwardedAfter, globToRegExp, type PackageJson, testScriptOf, tokenizeSimpleCommand, toPosix, workspaceScriptOf } from "./command.ts";
import { SKIP_DIRS } from "./hash.ts";
import { type Invocation, invocationOf, plainScript } from "./invocation.ts";

/** A repo script that wraps `bun test`, declared in package.json `proctor.testRunner`. */
export type TestRunner = {
  command: string[];
  /** Globs, from the package directory, of files the runner reads that no test imports. */
  inputs: string[];
};

export type ExpandedBunTest = {
  bunBin: string;
  runner?: TestRunner | undefined;
  expandedFromScript?: string | undefined;
  scriptEnv: Record<string, string>;
  passThroughFlags: string[];
  keyFlags: string[];
  ignorePatterns: string[];
  positionals: string[];
  requestedParallel?: number | undefined;
  timingsPath?: string | undefined;
  namePattern?: string | undefined;
};

export type WorkspaceTestTarget = {
  name: string;
  cwd: string;
  expanded: ExpandedBunTest;
};

// bun test's own rule: a bare test.ts or spec.ts is not a test file.
const TEST_FILE_RE = /[^/]+[._](?:test|spec)\.(?:[cm]?[jt]sx?)$/;

const INELIGIBLE_FLAGS = new Set([
  "--watch", "--hot", "--only", "--bail", "--coverage", "--update-snapshots", "-u", "--rerun-each",
  "--dots", "--todo", "--help", "-h", "--version", "--reporter", "--reporter-outfile",
  "--randomize", "--seed", "--only-failures",
]);

const VALUE_FLAGS = new Set([
  "--parallel", "--timings", "--path-ignore-patterns", "--timeout", "--preload", "-r",
  "--max-concurrency", "--tsconfig-override", "--env-file", "--cwd", "--define", "--conditions",
  "--bail", "--rerun-each", "--reporter", "--reporter-outfile", "--seed", "-t", "--test-name-pattern",
]);

/**
 * `bun run <test script>` as the `bun test` its script runs, so flags proctor adds to `bun test`
 * reach it. Any other command, or a script with env assignments, a runner or a pre/post hook,
 * comes back as it was.
 */
export function bunTestOfScript(inv: Invocation, cwd: string): Invocation {
  // `exe`, not `tool`: on macOS and Linux a script's `bun.exe` is another program, not this bun.
  const name = inv.exe === "bun" ? plainScript(inv) : undefined;
  const script = name === undefined ? undefined : testScriptOf(cwd, name);
  if (!script || Object.keys(script.env).length > 0 || testRunnerOf(script.pkg, script.inv.argv)) return inv;
  if (script.pkg.scripts?.[`pre${name}`] !== undefined || script.pkg.scripts?.[`post${name}`] !== undefined) return inv;
  if (script.inv.exe !== "bun" || script.inv.sub !== "test") return inv;
  return invocationOf([inv.argv[0] ?? "bun", "test", ...script.inv.argv.slice(2), ...forwardedAfter(inv.argv, 3)]);
}

export function expandBunTestCommand({ inv, cwd }: { inv: Invocation; cwd: string }): ExpandedBunTest | undefined {
  const { argv, exe, sub } = inv;
  if (exe !== "bun") return undefined;
  const scriptName = plainScript(inv);

  let rawArgs: string[];
  const scriptEnv: Record<string, string> = {};
  let runner: TestRunner | undefined;

  if (sub === "test") {
    rawArgs = argv.slice(2);
  } else if (scriptName !== undefined) {
    const script = testScriptOf(cwd, scriptName);
    if (!script) return undefined;
    Object.assign(scriptEnv, script.env);
    runner = testRunnerOf(script.pkg, script.inv.argv);
    const prefix = runner ? runner.command.length : 2;
    if (!runner && (script.inv.exe !== "bun" || script.inv.sub !== "test")) return undefined;
    const forwarded = forwardedAfter(argv, 3);
    rawArgs = [...script.inv.argv.slice(prefix), ...forwarded];
  } else {
    return undefined;
  }

  const passThroughFlags: string[] = [];
  const keyFlags: string[] = [];
  const ignorePatterns: string[] = [];
  const positionals: string[] = [];
  let requestedParallel: number | undefined;
  let timingsPath: string | undefined;
  let namePattern: string | undefined;

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i] ?? "";
    if (a === "--") {
      positionals.push(...rawArgs.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined;

    if (INELIGIBLE_FLAGS.has(flag)) return undefined;

    if (flag === "--parallel") {
      const next = rawArgs[i + 1];
      const val = inlineVal ?? (next && /^\d+$/.test(next) ? rawArgs[++i] : undefined);
      if (val && /^\d+$/.test(val)) requestedParallel = Number(val);
      continue;
    }
    if (flag === "--timings") {
      const next = rawArgs[i + 1];
      const val = inlineVal ?? (next && !next.startsWith("-") ? rawArgs[++i] : undefined);
      if (val) timingsPath = val;
      continue;
    }
    if (flag === "--update-timings") {
      return undefined;
    }
    if (flag === "--path-ignore-patterns") {
      const val = inlineVal ?? rawArgs[++i];
      if (!val) return undefined;
      ignorePatterns.push(val);
      continue;
    }

    if (flag === "-t" || flag === "--test-name-pattern") {
      const val = inlineVal ?? rawArgs[++i];
      if (val === undefined) return undefined;
      namePattern = val;
      passThroughFlags.push(`--test-name-pattern=${val}`);
      keyFlags.push(`--test-name-pattern=${val}`);
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineVal !== undefined) {
        passThroughFlags.push(a);
        keyFlags.push(`${flag}=${inlineVal}`);
      } else {
        const val = rawArgs[++i];
        if (val === undefined) return undefined;
        // A runner reads every bare word as a test path, so long flags carry their value inline.
        if (flag.startsWith("--")) passThroughFlags.push(`${flag}=${val}`);
        else passThroughFlags.push(flag, val);
        keyFlags.push(`${flag}=${val}`);
      }
      continue;
    }

    // Unknown boolean or `flag=value` flag: preserve in both pass-through and cache key.
    passThroughFlags.push(a);
    keyFlags.push(a);
  }

  // With no paths, a runner picks its own suites (and processes), which proctor cannot split per file.
  if (runner && positionals.length === 0) return undefined;

  return {
    bunBin: argv[0] ?? "bun",
    runner,
    expandedFromScript: scriptName,
    scriptEnv,
    passThroughFlags,
    keyFlags: keyFlags.sort(),
    ignorePatterns,
    positionals,
    requestedParallel,
    timingsPath,
    namePattern,
  };
}

/**
 * Static safety check for intra-file test sharding: requires at least 4 `test(`/`it(` blocks
 * and rejects files with `beforeAll`/`afterAll` hooks or `.serial`/`.only`/`.each` modifiers.
 */
export function canShardTestFile(absFile: string): boolean {
  let src: string;
  try {
    src = readFileSync(absFile, "utf8");
  } catch {
    return false;
  }
  if (/\b(?:beforeAll|afterAll)\s*\(|\.(?:serial|only|each)\s*\(/.test(src)) return false;
  const matches = src.match(/\b(?:test|it)\s*\(/g);
  return (matches?.length ?? 0) >= 4;
}

/**
 * The repo's own test runner from package.json `proctor.testRunner`, when `command` starts with it.
 * The runner takes `bun test` flags and paths after its own words and runs them with `bun test`
 * (for example a script that starts a test database first).
 */
function testRunnerOf(pkg: PackageJson, command: string[]): TestRunner | undefined {
  const declared = pkg.proctor?.testRunner;
  if (!declared) return undefined;
  const words = tokenizeSimpleCommand(declared.command);
  if (!words || words.some((w, i) => w !== command[i])) return undefined;
  return { command: words, inputs: declared.inputs ?? [] };
}

/**
 * Expands `bun run --filter <pat>... <test*>` (or a root `package.json` `test*` script
 * that delegates to `bun run --filter ... <script>`) into per-package `ExpandedBunTest`
 * targets so each workspace package gets full per-file Ekstazi RTS and shares verdicts
 * with package-local runs.
 */
export function expandBunWorkspaceTestCommand({ inv, cwd }: { inv: Invocation; cwd: string }): WorkspaceTestTarget[] | undefined {
  const run = workspaceScriptOf({ inv, cwd, pnpm: false });
  if (!run) return undefined;
  const targets: WorkspaceTestTarget[] = [];
  for (const pkg of run.packages) {
    const expanded = expandBunTestCommand({ inv: invocationOf([inv.argv[0] ?? "bun", "run", run.script, ...run.forwarded]), cwd: pkg.absDir });
    if (!expanded) return undefined; // Any non-RTS package script falls back safely to plain Bun.
    targets.push({ name: pkg.name, cwd: pkg.absDir, expanded: { ...expanded, scriptEnv: { ...run.rootEnv, ...expanded.scriptEnv } } });
  }
  return targets;
}


/**
 * Walks `dir` collecting files matching Bun's test filename convention.
 */
function walkTests(dir: string, root: string, ignoreRes: RegExp[], out: string[]): void {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      const rel = toPosix(path.relative(root, full));
      if (ignoreRes.some((re) => re.test(rel) || re.test(`${rel}/`))) continue;
      walkTests(full, root, ignoreRes, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const full = path.join(dir, name);
      const rel = toPosix(path.relative(root, full));
      if (!TEST_FILE_RE.test(rel)) continue;
      if (ignoreRes.some((re) => re.test(rel))) continue;
      out.push(rel);
    }
  }
}

/**
 * Filters out gitignored files via a single `git check-ignore` call.
 */
function filterGitIgnored(worktree: string, relFiles: string[]): string[] {
  if (relFiles.length === 0) return relFiles;
  try {
    const out = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: worktree,
      input: `${relFiles.join("\0")}\0`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5_000,
    });
    const ignored = new Set(out.split("\0").filter(Boolean));
    if (ignored.size === 0) return relFiles;
    return relFiles.filter((f) => !ignored.has(f));
  } catch (error) {
    // git check-ignore exits with 1 when NO files are ignored.
    const status = (error as { status?: number }).status;
    if (status === 1) return relFiles;
    return relFiles;
  }
}

export function discoverTestFiles({
  worktree,
  cwd,
  positionals = [],
  ignorePatterns = [],
}: {
  worktree: string;
  cwd: string;
  positionals?: string[];
  ignorePatterns?: string[];
}): string[] {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const ignoreRes = ignorePatterns.map(globToRegExp);

  // Fast path: every positional argument points directly to an existing file inside the worktree.
  if (positionals.length > 0) {
    const directFiles: string[] = [];
    let allDirect = true;
    for (const pos of positionals) {
      const candidate = path.resolve(realCwd, pos);
      let st: import("node:fs").Stats;
      try {
        st = statSync(candidate);
      } catch {
        allDirect = false;
        break;
      }
      if (!st.isFile()) {
        allDirect = false;
        break;
      }
      const realFile = realpathSync(candidate);
      const rel = toPosix(path.relative(realWorktree, realFile));
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        allDirect = false;
        break;
      }
      if (!ignoreRes.some((re) => re.test(rel))) directFiles.push(rel);
    }
    if (allDirect) return [...new Set(directFiles)].sort();
  }

  // Separate directory positionals from substring filters (matching `bun test <filter>`).
  const searchDirs: string[] = [];
  const explicitFiles: string[] = [];
  const filters: string[] = [];

  for (const pos of positionals) {
    const candidate = path.resolve(realCwd, pos);
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isDirectory()) searchDirs.push(realpathSync(candidate));
    else if (st?.isFile()) {
      const rel = toPosix(path.relative(realWorktree, realpathSync(candidate)));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) explicitFiles.push(rel);
    } else {
      filters.push(pos.replace(/\\/g, "/"));
    }
  }

  const roots = searchDirs.length > 0 ? searchDirs : [realCwd];
  const found = [...explicitFiles];
  if (positionals.length === 0 || searchDirs.length > 0 || filters.length > 0) {
    for (const r of roots) walkTests(r, realWorktree, ignoreRes, found);
  }

  let unique = [...new Set(found)];
  if (filters.length > 0) {
    unique = unique.filter((rel) => {
      const fromCwd = toPosix(path.relative(realCwd, path.join(realWorktree, rel)));
      return filters.some((f) => fromCwd.includes(f) || rel.includes(f));
    });
  }

  return filterGitIgnored(realWorktree, unique).sort();
}
