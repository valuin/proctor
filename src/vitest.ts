// Vitest adapter for proctor: detects `vitest run` (direct, npx/bunx/pnpm exec,
// package.json test scripts, and workspace `--filter` commands), tracks per-worktree
// passing baselines, and delegates test selection to Vitest's native `vitest related`
// + per-worktree `--experimental.fsModuleCache` + dynamic `--maxWorkers`.
//
// Node + Bun compatible; Node runs this file through type stripping.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import * as v from "valibot";

import { type Invocation, invocationOf, isLauncher, isPackageManager, plainScript } from "./invocation.ts";
import { forwardedAfter, readPackage, testScriptOf, toPosix, type WorkspacePackageInfo, workspacePackages, workspaceScriptOf } from "./command.ts";
import { envForKey, ignoredInputsHash, type VerdictKey, verdictKeyOf } from "./cas.ts";
import { readJson, writeAtomic } from "./store.ts";

import type { GateTier } from "./config.ts";

export type ExpandedVitest = {
  binPrefix: string[];
  /** What runs vitest: Bun when the launcher was given `--bun`, else Node. A pass under one says nothing about the other. */
  runtime: "bun" | "node";
  expandedFromScript?: string;
  scriptEnv: Record<string, string>;
  passThroughFlags: string[];
  keyFlags: string[];
  positionals: string[];
  requestedMaxWorkers?: string;
  hasCustomCache: boolean;
  canSelect: boolean;
};

export type WorkspaceVitestTarget =
  | {
      kind: "vitest";
      name: string;
      cwd: string;
      pkgArgv: string[];
      expanded: ExpandedVitest;
    }
  | {
      kind: "passthrough";
      name: string;
      cwd: string;
      pkgArgv: string[];
      scriptEnv: Record<string, string>;
    };

/** The last passing run of a package in a worktree: what its selection diffs against. */
const VitestBaseline = v.object({
  v: v.literal(1),
  head: v.string(),
  configHash: v.string(),
  dirtyFiles: v.record(v.string(), v.string()),
});
export type VitestBaseline = v.InferOutput<typeof VitestBaseline>;

export type VitestSelection = {
  mode: "full" | "related";
  reason: string;
  changedFiles?: string[];
  statePath: string;
  headStatePath?: string;
  snapshot?: VitestBaseline;
};

export type VitestWorkspaceContext = {
  worktree: string;
  getGitState(): Promise<GitState | undefined>;
  getIgnoredHash(): Promise<string>;
  getAllPackages(): WorkspacePackageInfo[];
};

type GitState = { head: string; dirtyFiles: Record<string, string> };

const execFileAsync = promisify(execFile);


const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less)$/i;
const DOC_FILE_RE = /(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE|AUTHORS|CODE_OF_CONDUCT|SECURITY)(?:\.[^/]+)?$|\.(?:md|mdx)$/i;
const TEST_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|__snapshots__|testdata)\//i;
const CONFIG_FILE_RE =
  /(^|\/)(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|vitest\.config\.[^/]+|vite\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|\.env(?:\.[^/]+)?)$/i;

const REJECT_FLAGS = new Set([
  "--watch",
  "-w",
  "--ui",
  "--open",
  "--standalone",
  "--help",
  "-h",
  "--version",
  "--clearCache",
  "--listTags",
]);

const NO_SELECT_FLAGS = new Set([
  "--changed",
  "--coverage",
  "--bail",
  "--shard",
  "--only",
  "-u",
  "--update",
  "-t",
  "--testNamePattern",
  "--reporter",
  "--outputFile",
  "--mergeReports",
  "--typecheck",
  "--browser",
  "--inspect",
  "--inspectBrk",
  "--tagsFilter",
  "--project",
]);

const VALUE_FLAGS = new Set([
  "-r",
  "--root",
  "-c",
  "--config",
  "-u",
  "--update",
  "-t",
  "--testNamePattern",
  "--dir",
  "--api",
  "--silent",
  "--reporter",
  "--outputFile",
  "--mode",
  "--browser",
  "--pool",
  "--execArgv",
  "--vmMemoryLimit",
  "--maxWorkers",
  "--max-workers",
  "--environment",
  "--shard",
  "--changed",
  "--testTimeout",
  "--hookTimeout",
  "--bail",
  "--retry",
  "--diff",
  "--exclude",
  "--project",
  "--slowTestThreshold",
  "--teardownTimeout",
  "--maxConcurrency",
  "--attachmentsDir",
  "--configLoader",
  "--mergeReports",
  "--tagsFilter",
  "--experimental.fsModuleCachePath",
  "--experimental.vcsProvider",
]);

const versionCache = new Map<string, { raw: string; major: number }>();

/**
 * Walks up from `cwd` to locate a local `node_modules/.bin/vitest`.
 */
export function resolveLocalVitestBin(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, "node_modules", ".bin", "vitest");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

type VitestRun = Pick<ExpandedVitest, "binPrefix" | "runtime"> & { rawArgs: string[] };

/**
 * Reads a command that starts vitest (`vitest`, `bunx vitest`, `npx vitest`,
 * `bun x vitest`, `pnpm exec vitest`, `yarn vitest`).
 * Returns `{ binPrefix, runtime, rawArgs }` or `undefined` if not a vitest run command.
 */
function parseVitestTokens({ argv, exe, launches }: Invocation, cwd: string): VitestRun | undefined {
  // `exe`: on macOS and Linux `VITEST` or `vitest.exe` is some other program, which the local vitest must not stand in for.
  if (launches?.exe !== "vitest") return undefined;
  const fallbackPrefix = argv.slice(0, launches.at + 1);
  const afterBin = argv.slice(launches.at + 1);
  const sub = afterBin[0] ?? "";
  let rawArgs: string[];
  if (sub === "run") {
    rawArgs = afterBin.slice(1);
  } else if (["watch", "dev", "bench", "init", "list", "complete", "related"].includes(sub)) {
    return undefined;
  } else if (afterBin.includes("--run")) {
    rawArgs = afterBin.filter((a) => a !== "--run");
  } else {
    return undefined;
  }

  // The local vitest stands in only for the same program: not for `bunx --bun vitest`, which runs
  // it under Bun where the local bin's shebang runs Node; not for `npx --package vitest@3 vitest`,
  // which picks its own version; and not through `BUNX` or `npm.exe`, which on macOS and Linux
  // are other programs.
  const runtime = argv.slice(1, launches.at).includes("--bun") ? "bun" : "node";
  const knownLauncher = launches.at === 0 || isLauncher(exe) || isPackageManager(exe);
  const localBin = runtime === "node" && knownLauncher && !launches.pinned ? resolveLocalVitestBin(cwd) : undefined;
  return { binPrefix: localBin ? [localBin] : fallbackPrefix, runtime, rawArgs };
}

export function expandVitestCommand({ inv, cwd }: { inv: Invocation; cwd: string }): ExpandedVitest | undefined {
  const { argv, exe, sub } = inv;

  const scriptEnv: Record<string, string> = {};
  let expandedFromScript: string | undefined;
  let parsed: VitestRun | undefined;

  if (isPackageManager(exe) && (sub === "run" || sub === "test")) {
    const scriptName = sub === "test" ? "test" : plainScript(inv);
    const script = scriptName === undefined ? undefined : testScriptOf(cwd, scriptName);
    if (!script) return undefined;
    Object.assign(scriptEnv, script.env);
    const baseParsed = parseVitestTokens(script.inv, cwd);
    if (!baseParsed) return undefined;
    const argStart = sub === "test" ? 2 : 3;
    parsed = { ...baseParsed, rawArgs: [...baseParsed.rawArgs, ...forwardedAfter(argv, argStart)] };
    expandedFromScript = scriptName;
  } else {
    parsed = parseVitestTokens(inv, cwd);
  }

  if (!parsed) return undefined;

  const passThroughFlags: string[] = [];
  const keyFlags: string[] = [];
  const positionals: string[] = [];
  let requestedMaxWorkers: string | undefined;
  let hasCustomCache = false;
  let canSelect = true;

  const { rawArgs } = parsed;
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

    if (REJECT_FLAGS.has(flag)) return undefined;
    if (NO_SELECT_FLAGS.has(flag) || flag.startsWith("--outputFile.") || flag.startsWith("--coverage.")) {
      canSelect = false;
    }
    if (
      flag === "--no-cache" ||
      flag === "--cache" ||
      flag === "--experimental.fsModuleCache" ||
      flag === "--experimental.fsModuleCachePath"
    ) {
      hasCustomCache = true;
    }

    if (flag === "--maxWorkers" || flag === "--max-workers") {
      const val = inlineVal ?? rawArgs[++i];
      if (!val) return undefined;
      requestedMaxWorkers = val;
      passThroughFlags.push(`${flag}=${val}`);
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineVal !== undefined) {
        passThroughFlags.push(a);
        keyFlags.push(`${flag}=${inlineVal}`);
      } else {
        // Optional-value flags like `--changed` or `--silent` might not have a following value.
        const next = rawArgs[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          passThroughFlags.push(flag, next);
          keyFlags.push(`${flag}=${next}`);
          i++;
        } else {
          passThroughFlags.push(flag);
          keyFlags.push(flag);
        }
      }
      continue;
    }

    passThroughFlags.push(a);
    keyFlags.push(a);
  }

  // Never narrow a command already aimed at specific files or filters.
  if (positionals.length > 0) canSelect = false;

  return {
    binPrefix: parsed.binPrefix,
    runtime: parsed.runtime,
    expandedFromScript,
    scriptEnv,
    passThroughFlags,
    keyFlags: keyFlags.sort(),
    positionals,
    requestedMaxWorkers,
    hasCustomCache,
    canSelect,
  };
}

export function expandVitestWorkspaceCommand({ inv, cwd }: { inv: Invocation; cwd: string }): WorkspaceVitestTarget[] | undefined {
  const run = workspaceScriptOf({ inv, cwd, pnpm: true });
  if (!run) return undefined;
  const targets = run.packages.map((pkg): WorkspaceVitestTarget => {
    const pkgArgv = [run.runnerBin, "run", run.script, ...run.forwarded];
    const expanded = expandVitestCommand({ inv: invocationOf(pkgArgv), cwd: pkg.absDir });
    return expanded
      ? { kind: "vitest", name: pkg.name, cwd: pkg.absDir, pkgArgv, expanded: { ...expanded, scriptEnv: { ...run.rootEnv, ...expanded.scriptEnv } } }
      : { kind: "passthrough", name: pkg.name, cwd: pkg.absDir, pkgArgv, scriptEnv: { ...run.rootEnv } };
  });
  return targets.some((t) => t.kind === "vitest") ? targets : undefined;
}

/**
 * Returns `{ raw, major }` for the given vitest binary prefix.
 */
export async function vitestVersionOf(binPrefix: string[], cwd: string): Promise<{ raw: string; major: number }> {
  const cacheKey = `${binPrefix.join("\0")}`;
  const cached = versionCache.get(cacheKey);
  if (cached) return cached;
  try {
    const { stdout } = await execFileAsync(binPrefix[0] ?? "vitest", [...binPrefix.slice(1), "--version"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
    });
    const raw = stdout.trim().split("\n")[0] ?? "unknown";
    const m = raw.match(/vitest\/(\d+)\./i) ?? raw.match(/(\d+)\.\d+/);
    const major = m ? Number(m[1]) : 0;
    const res = { raw, major };
    versionCache.set(cacheKey, res);
    return res;
  } catch {
    const res = { raw: "unknown", major: 0 };
    versionCache.set(cacheKey, res);
    return res;
  }
}

/**
 * Per-worktree, per-package Vitest filesystem module cache directory.
 */
export function vitestCacheDir(home: string, worktree: string, relCwd: string): string {
  const id = createHash("sha256").update(`${worktree}\0${relCwd}`).digest("hex").slice(0, 16);
  return path.join(home, "vitest-cache", id);
}

/**
 * Per-worktree, per-package passing baseline state file path.
 */
export function vitestStatePath(home: string, worktree: string, relCwd: string, keyFlags: string[]): string {
  const id = createHash("sha256")
    .update(`${worktree}\0${relCwd}\0${JSON.stringify(keyFlags)}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `${id}.json`);
}

/**
 * Repo-level clean-HEAD passing baseline path so any worktree checked out at a
 * commit that already passed in another worktree gets `vitest related` on its
 * very first edited run (provided configHash matches).
 */
export function vitestHeadStatePath(home: string, repo: string, relCwd: string, keyFlags: string[], head: string): string {
  const id = createHash("sha256")
    .update(`${repo}\0${relCwd}\0${JSON.stringify(keyFlags)}\0${head}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `head-${id}.json`);
}

function sha256File(file: string): string | undefined {
  try {
    const st = statSync(file);
    if (!st.isFile()) return undefined;
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

async function gitOut(worktree: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 10_000,
  });
  return stdout;
}

/**
 * Collects current git HEAD and content hashes of all dirty/untracked files.
 */
async function snapshotGitState(worktree: string): Promise<GitState | undefined> {
  let head = "-";
  try {
    head = (await gitOut(worktree, ["rev-parse", "-q", "--verify", "HEAD"])).trim();
  } catch {
    return undefined;
  }
  let rawStatus: string;
  try {
    rawStatus = await gitOut(worktree, ["status", "--porcelain=v1", "-z", "-uall"]);
  } catch {
    return undefined;
  }
  const dirtyFiles: Record<string, string> = {};
  const parts = rawStatus.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    // For renames/copies (`R` or `C`), the next NUL-delimited token is the old path.
    if (xy.includes("R") || xy.includes("C")) {
      const oldRel = parts[++i];
      if (oldRel) dirtyFiles[oldRel] = "DELETED";
    }
    const full = path.join(worktree, rel);
    const hash = sha256File(full);
    dirtyFiles[rel] = hash ?? "DELETED";
  }
  return { head, dirtyFiles };
}

/**
 * Creates a shared per-workspace-invocation context so multiple Vitest packages
 * in one `bun run --filter ... test` reuse a single git status & ignored-inputs scan.
 */
export function createVitestWorkspaceContext(worktree: string): VitestWorkspaceContext {
  const realWorktree = realpathSync(worktree);
  let gitStatePromise: Promise<GitState | undefined> | undefined;
  let ignoredHashPromise: Promise<string> | undefined;
  let allPkgs: ReturnType<typeof workspacePackages> | undefined;
  return {
    worktree: realWorktree,
    getGitState() {
      if (!gitStatePromise) gitStatePromise = snapshotGitState(realWorktree);
      return gitStatePromise;
    },
    getIgnoredHash() {
      if (!ignoredHashPromise) {
        ignoredHashPromise = ignoredInputsHash(realWorktree).catch(() => "err");
      }
      return ignoredHashPromise;
    },
    getAllPackages() {
      try {
        allPkgs ??= workspacePackages(realWorktree);
      } catch {
        allPkgs = [];
      }
      return allPkgs;
    },
  };
}

/**
 * Computes a config/lockfile/env fingerprint for a package inside a worktree.
 * Any change here invalidates narrowed Vitest selection and forces a full run.
 */
async function computeConfigHash({
  worktree,
  cwd,
  vitestVersion,
  runtime,
  env,
  workspaceCtx,
}: {
  worktree: string;
  cwd: string;
  vitestVersion: string;
  runtime: ExpandedVitest["runtime"];
  env: NodeJS.ProcessEnv;
  workspaceCtx?: VitestWorkspaceContext;
}): Promise<string> {
  const h = createHash("sha256");
  h.update("proctor-vitest-cfg:v1\n");
  h.update(`ver:${vitestVersion}\n`);
  // A baseline passed under Node says nothing about which tests pass under Bun.
  h.update(`runtime:${runtime}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  try {
    h.update(`ignored:${workspaceCtx ? await workspaceCtx.getIgnoredHash() : await ignoredInputsHash(worktree)}\n`);
  } catch {
    h.update("ignored:err\n");
  }

  const dirs = worktree === cwd ? [worktree] : [worktree, cwd];
  const candidateNames = [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.cts",
    "vitest.config.js",
    "vitest.config.mjs",
    "vitest.config.cjs",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    "vite.config.mjs",
  ];
  for (const dir of dirs) {
    const relDir = toPosix(path.relative(worktree, dir)) || ".";
    for (const name of candidateNames) {
      const full = path.join(dir, name);
      const hash = sha256File(full);
      if (hash) h.update(`${relDir}/${name}:${hash}\n`);
    }
  }
  return h.digest("hex");
}

/**
 * Returns the POSIX relative directories (from `worktree`) of all transitive
 * `workspace:*` dependencies declared by the package at `cwd`.
 */
function resolveWorkspaceDepDirs(worktree: string, cwd: string, workspaceCtx?: VitestWorkspaceContext): string[] {
  const allPkgs = workspaceCtx ? workspaceCtx.getAllPackages() : workspacePackages(worktree);
  if (allPkgs.length === 0) return [];
  const byName = new Map(allPkgs.map((p) => [p.name, p]));
  const realCwd = realpathSync(cwd);
  const startPkg = allPkgs.find((p) => p.absDir === realCwd);
  if (!startPkg) return [];

  const visited: Set<string> = new Set([startPkg.name]);
  const queue: string[] = [startPkg.absDir];
  const depDirs: string[] = [];

  while (queue.length > 0) {
    const dir = queue.shift();
    if (!dir) break;
    const pkg = readPackage(dir);
    if (!pkg) continue;
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies, ...pkg?.optionalDependencies };
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec !== "string" || !spec.startsWith("workspace:")) continue;
      if (visited.has(depName)) continue;
      visited.add(depName);
      const target = byName.get(depName);
      if (target) {
        depDirs.push(target.relDir);
        queue.push(target.absDir);
      }
    }
  }
  return depDirs;
}

export async function computeVitestPackageKey({
  worktree,
  cwd,
  repo,
  expanded,
  env,
  vitestVersion,
  workspaceCtx,
}: {
  worktree: string;
  cwd: string;
  repo?: string;
  expanded: ExpandedVitest;
  env: NodeJS.ProcessEnv;
  vitestVersion: string;
  workspaceCtx?: VitestWorkspaceContext;
}): Promise<VerdictKey | undefined> {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = toPosix(path.relative(realWorktree, realCwd)) || ".";
  // Only scope to package+workspace-deps when running inside a workspace subdirectory;
  // root-level suites keep whole-worktree keying.
  if (relCwd === ".") return undefined;

  const gitState = workspaceCtx ? await workspaceCtx.getGitState() : await snapshotGitState(realWorktree);
  if (!gitState) return undefined;

  const depDirs = resolveWorkspaceDepDirs(realWorktree, realCwd, workspaceCtx);
  const scopeDirs = [relCwd, ...depDirs].sort();

  let stageOut;
  try {
    stageOut = await gitOut(realWorktree, ["ls-files", "--stage", "-z", "--", ...scopeDirs]);
  } catch {
    return undefined;
  }

  const h = createHash("sha256");
  h.update("proctor-vitest-pkg:v1\n");
  h.update(`repo:${repo ?? ""}\n`);
  h.update(`cwd:${relCwd}\n`);
  h.update(`ver:${vitestVersion}\n`);
  h.update(`runtime:${expanded.runtime}\n`);
  h.update(`flags:${JSON.stringify(expanded.keyFlags)}\n`);
  h.update(`pos:${JSON.stringify(expanded.positionals)}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);

  // Root config & lockfiles affect every workspace package.
  const rootConfigs = [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.js",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    ".env",
    ".env.test",
  ];
  for (const name of rootConfigs) {
    const hash = sha256File(path.join(realWorktree, name));
    if (hash) h.update(`root:${name}:${hash}\n`);
  }

  // Tracked files in package + transitive workspace deps (blob SHA from git index).
  h.update(`stage:${createHash("sha256").update(stageOut).digest("hex")}\n`);

  // Dirty / untracked / deleted overrides inside scopeDirs.
  const inScope = (rel: string) => scopeDirs.some((d) => rel === d || rel.startsWith(`${d}/`));
  const scopedDirty = Object.keys(gitState.dirtyFiles).filter(inScope).sort();
  for (const rel of scopedDirty) {
    h.update(`dirty:${rel}:${gitState.dirtyFiles[rel]}\n`);
  }

  // Gitignored build outputs (e.g. dist/, generated/, .env) inside scopeDirs, hashed by content.
  try {
    const ignoredDirs = (
      await gitOut(realWorktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ...scopeDirs])
    ).split("\0");
    const expand: string[] = [];
    const stamps: string[] = [];
    const IGNORED_NOISE = /(^|\/)(\.DS_Store|\.eslintcache|[^/]*\.tsbuildinfo|[^/]*\.log|[^/]*\.sw[po])$/;
    const CACHE_DIRS = new Set(["coverage", "_", "tmp", "playwright-report", "test-results"]);
    for (const rel of ignoredDirs) {
      if (!rel || IGNORED_NOISE.test(rel)) continue;
      const parts = rel.replace(/\/$/, "").split("/");
      if (parts.slice(0, -1).includes("node_modules")) continue;
      if (!rel.endsWith("/")) {
        const hash = sha256File(path.join(realWorktree, rel));
        if (hash) stamps.push(`${rel}:${hash}`);
        continue;
      }
      const base = parts.at(-1) ?? "";
      if (base === "node_modules") {
        stamps.push(`${rel}:installed`);
      } else if (!base.startsWith(".") && !CACHE_DIRS.has(base)) {
        expand.push(rel);
      }
    }
    if (expand.length > 0) {
      const files = (
        await gitOut(realWorktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...expand])
      ).split("\0");
      for (const rel of files) {
        if (!rel || rel.endsWith("/") || IGNORED_NOISE.test(rel) || rel.split("/").includes("node_modules")) continue;
        const full = path.join(realWorktree, rel);
        try {
          const st = statSync(full, { bigint: true });
          const stamp =
            st.isFile() && st.size <= 2n * 1024n * 1024n
              ? `${st.size}:${createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 16)}`
              : `${st.size}:${st.mtimeNs}`;
          stamps.push(`${rel}:${stamp}`);
        } catch {
          // Skip transient file.
        }
      }
    }
    h.update(`ignored:${stamps.sort().join("\n")}\n`);
  } catch {
    return undefined;
  }

  return verdictKeyOf(h);
}

export async function computeVitestSelection({
  home,
  worktree,
  cwd,
  repo,
  expanded,
  env,
  vitestVersion,
  tier = "inner",
  workspaceCtx,
}: {
  home: string;
  worktree: string;
  cwd: string;
  repo?: string;
  expanded: ExpandedVitest;
  env: NodeJS.ProcessEnv;
  vitestVersion: string;
  tier?: GateTier;
  workspaceCtx?: VitestWorkspaceContext;
}): Promise<VitestSelection> {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = toPosix(path.relative(realWorktree, realCwd)) || ".";
  const statePath = vitestStatePath(home, realWorktree, relCwd, expanded.keyFlags);

  const [gitState, configHash] = await Promise.all([
    workspaceCtx ? workspaceCtx.getGitState() : snapshotGitState(realWorktree),
    computeConfigHash({ worktree: realWorktree, cwd: realCwd, vitestVersion, runtime: expanded.runtime, env, workspaceCtx }),
  ]);

  if (!gitState) {
    return { mode: "full", reason: "git-snapshot-failed", statePath, snapshot: undefined };
  }

  const headStatePath =
    repo && gitState.head && gitState.head !== "-"
      ? vitestHeadStatePath(home, repo, relCwd, expanded.keyFlags, gitState.head)
      : undefined;

  const snapshot: VitestBaseline = {
    v: 1,
    head: gitState.head,
    configHash,
    dirtyFiles: gitState.dirtyFiles,
  };

  if (tier === "gate") {
    return { mode: "full", reason: "merge-gate", statePath, headStatePath, snapshot };
  }
  if (!expanded.canSelect) {
    return {
      mode: "full",
      reason: expanded.positionals.length > 0 ? "targeted" : "ineligible-flags",
      statePath,
      headStatePath,
      snapshot,
    };
  }

  const readBaseline = (p: string | undefined) => (p ? readJson(p, VitestBaseline) : undefined);

  const prev = readBaseline(statePath) ?? readBaseline(headStatePath);

  if (!prev) {
    return { mode: "full", reason: "no-baseline", statePath, headStatePath, snapshot };
  }
  if (prev.configHash !== snapshot.configHash) {
    return { mode: "full", reason: "config-or-env-changed", statePath, headStatePath, snapshot };
  }

  const changed: Set<string> = new Set();

  if (prev.head !== snapshot.head) {
    let diffOut;
    try {
      diffOut = await gitOut(realWorktree, ["diff", "--name-status", "-z", prev.head, snapshot.head]);
    } catch {
      return { mode: "full", reason: "git-diff-failed", statePath, snapshot };
    }
    const tokens = diffOut.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (!status) continue;
      if (status.startsWith("R") || status.startsWith("C")) {
        // Rename/copy can invalidate imports; fall back to full run.
        return { mode: "full", reason: "file-renamed", statePath, snapshot };
      }
      const filePath = tokens[++i];
      if (!filePath) continue;
      if (status.startsWith("D")) {
        return { mode: "full", reason: "file-deleted", statePath, snapshot };
      }
      changed.add(filePath);
    }
  }

  const allDirtyKeys = new Set([...Object.keys(prev.dirtyFiles ?? {}), ...Object.keys(snapshot.dirtyFiles)]);
  for (const rel of allDirtyKeys) {
    const before = prev.dirtyFiles?.[rel];
    const after = snapshot.dirtyFiles[rel];
    if (before === after) continue;
    if (after === "DELETED") {
      return { mode: "full", reason: "file-deleted", statePath, snapshot };
    }
    changed.add(rel);
  }

  if (changed.size === 0) {
    return { mode: "full", reason: "no-changed-files", statePath, snapshot };
  }

  const pkgPrefix = relCwd === "." ? "" : `${relCwd}/`;
  const workspaceDepDirs = resolveWorkspaceDepDirs(realWorktree, realCwd, workspaceCtx);

  for (const rel of changed) {
    if (CONFIG_FILE_RE.test(rel)) {
      return { mode: "full", reason: "config-file-changed", statePath, snapshot };
    }
    for (const depDir of workspaceDepDirs) {
      if (rel === depDir || rel.startsWith(`${depDir}/`)) {
        return { mode: "full", reason: "workspace-dep-changed", statePath, snapshot };
      }
    }
    const inPkg = pkgPrefix === "" || rel.startsWith(pkgPrefix);
    const isSafeDoc = DOC_FILE_RE.test(rel) && !TEST_OR_FIXTURE_DIR_RE.test(rel);
    if (inPkg && !CODE_EXT_RE.test(rel) && !isSafeDoc) {
      return { mode: "full", reason: "non-code-pkg-file", statePath, snapshot };
    }
  }

  const changedFiles = [...changed].sort();
  return { mode: "related", reason: "since-last-pass", changedFiles, statePath, headStatePath, snapshot };
}

/**
 * Atomically saves a passing Vitest baseline snapshot for a worktree+package,
 * and also records a clean-HEAD repo baseline when the tree has no dirty files.
 */
export function saveVitestState(statePath: string, snapshot: VitestBaseline, headStatePath?: string): void {
  const writeOne = (target: string, data: VitestBaseline) => {
    try {
      writeAtomic(target, JSON.stringify(data));
    } catch {
      // Best-effort baseline persistence.
    }
  };
  writeOne(statePath, snapshot);
  if (headStatePath && Object.keys(snapshot.dirtyFiles).length === 0) {
    writeOne(headStatePath, snapshot);
  }
}

/**
 * Checks whether the worktree's git state is unchanged since `snapshot` was taken
 * (so a file edited mid-run never poisons the saved baseline).
 */
export async function vitestSnapshotStable(worktree: string, snapshot: VitestBaseline): Promise<boolean> {
  const post = await snapshotGitState(realpathSync(worktree));
  if (!post || post.head !== snapshot.head) return false;
  const aKeys = Object.keys(snapshot.dirtyFiles);
  const bKeys = Object.keys(post.dirtyFiles);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (snapshot.dirtyFiles[k] !== post.dirtyFiles[k]) return false;
  }
  return true;
}

export function buildVitestArgv({
  expanded,
  selection,
  worktree,
  maxWorkers,
  cacheDir,
  vitestMajor,
}: {
  expanded: ExpandedVitest;
  selection: VitestSelection;
  worktree: string;
  maxWorkers?: number;
  cacheDir?: string;
  vitestMajor: number;
}): string[] {
  const realWorktree = realpathSync(worktree);
  const hasMinWorkers = expanded.passThroughFlags.some(
    (f) => f === "--minWorkers" || f.startsWith("--minWorkers=") || f === "--min-workers" || f.startsWith("--min-workers="),
  );
  const workerFlags =
    maxWorkers && !expanded.requestedMaxWorkers
      ? [
          ...(vitestMajor > 0 && vitestMajor < 4 && !hasMinWorkers ? ["--minWorkers=1"] : []),
          `--maxWorkers=${maxWorkers}`,
        ]
      : [];
  const cacheFlags =
    vitestMajor >= 4 && cacheDir && !expanded.hasCustomCache
      ? ["--experimental.fsModuleCache", `--experimental.fsModuleCachePath=${cacheDir}`]
      : [];

  if (selection.mode === "related" && selection.changedFiles && selection.changedFiles.length > 0) {
    const absChanged = selection.changedFiles.map((rel) => path.join(realWorktree, rel));
    const hasPassWithNoTests = expanded.passThroughFlags.includes("--passWithNoTests");
    return [
      ...expanded.binPrefix,
      "related",
      ...absChanged,
      "--run",
      ...(hasPassWithNoTests ? [] : ["--passWithNoTests"]),
      ...workerFlags,
      ...cacheFlags,
      ...expanded.passThroughFlags,
    ];
  }

  return [
    ...expanded.binPrefix,
    "run",
    ...workerFlags,
    ...cacheFlags,
    ...expanded.passThroughFlags,
    ...expanded.positionals,
  ];
}
