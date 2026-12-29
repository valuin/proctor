// Vitest adapter for proctor: detects `vitest run` (direct, npx/bunx/pnpm exec,
// package.json test scripts, and workspace `--filter` commands), tracks per-worktree
// passing baselines, and delegates test selection to Vitest's native `vitest related`
// + per-worktree `--experimental.fsModuleCache` + dynamic `--maxWorkers`.
//
// Node + Bun compatible; Node runs this file through type stripping.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { envForKey, type VerdictKey, verdictKeyOf } from "./cas.ts";
import { forwardedAfter, readPackage, testScriptOf, toPosix, type WorkspacePackageInfo, workspacePackages, workspaceScriptOf } from "./command.ts";
import { resolveScriptCommand } from "./compound.ts";
import type { GateTier } from "./config.ts";
import { git, ignoredInputsHash, LOCKFILES, porcelainEntries, runtimeVersionOf, sha256File, StatCache } from "./hash.ts";
import { type Invocation, invocationOf, isLauncher, isPackageManager, plainScript } from "./invocation.ts";
import { readJson, writeAtomic } from "./store.ts";

export type ExpandedVitest = {
  binPrefix: string[];
  /** What runs vitest: Bun when the launcher was given `--bun`, else Node. A pass under one says nothing about the other. */
  runtime: "bun" | "node";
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

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less)$/i;
const DOC_FILE_RE = /(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE|AUTHORS|CODE_OF_CONDUCT|SECURITY)(?:\.[^/]+)?$|\.(?:md|mdx)$/i;
const TEST_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|__snapshots__|testdata)\//i;
const CONFIG_FILE_RE =
  /(^|\/)(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|vitest\.config\.[^/]+|vite\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|\.env(?:\.[^/]+)?)$/i;

const REJECT_FLAGS = new Set(["--watch", "-w", "--ui", "--open", "--standalone", "--help", "-h", "--version", "--clearCache", "--listTags"]);
const NO_SELECT_FLAGS = new Set([
  "--changed", "--coverage", "--bail", "--shard", "--only", "-u", "--update", "-t", "--testNamePattern",
  "--reporter", "--outputFile", "--mergeReports", "--typecheck", "--browser", "--inspect", "--inspectBrk", "--tagsFilter", "--project",
]);
const VALUE_FLAGS = new Set([
  "-r", "--root", "-c", "--config", "-u", "--update", "-t", "--testNamePattern", "--dir", "--api", "--silent",
  "--reporter", "--outputFile", "--mode", "--browser", "--pool", "--execArgv", "--vmMemoryLimit", "--maxWorkers",
  "--max-workers", "--environment", "--shard", "--changed", "--testTimeout", "--hookTimeout", "--bail", "--retry",
  "--diff", "--exclude", "--project", "--slowTestThreshold", "--teardownTimeout", "--maxConcurrency",
  "--attachmentsDir", "--configLoader", "--mergeReports", "--tagsFilter", "--experimental.fsModuleCachePath", "--experimental.vcsProvider",
]);
const VITEST_CONFIG_FILES = [
  "package.json", ...LOCKFILES, "tsconfig.json",
  "vitest.config.ts", "vitest.config.mts", "vitest.config.cts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs",
  "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs",
];

type VitestRun = Pick<ExpandedVitest, "binPrefix" | "runtime"> & { rawArgs: string[] };

/**
 * Reads a command that starts vitest (`vitest`, `bunx vitest`, `npx vitest`,
 * `bun x vitest`, `pnpm exec vitest`, `yarn vitest`).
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
  // A bare `vitest` back means no local bin was found.
  const [localBin] = runtime === "node" && knownLauncher && !launches.pinned ? resolveScriptCommand(["vitest"], cwd) : [];
  return { binPrefix: localBin && localBin !== "vitest" ? [localBin] : fallbackPrefix, runtime, rawArgs };
}

export function expandVitestCommand({ inv, cwd }: { inv: Invocation; cwd: string }): ExpandedVitest | undefined {
  const { argv, exe, sub } = inv;

  const scriptEnv: Record<string, string> = {};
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

export async function vitestVersionOf(binPrefix: string[], cwd: string): Promise<{ raw: string; major: number }> {
  const raw =
    (await runtimeVersionOf(binPrefix[0] ?? "vitest", {
      extraArgs: binPrefix.slice(1),
      cwd,
      timeout: 5_000,
    })) || "unknown";
  const m = raw.match(/vitest\/(\d+)\./i) ?? raw.match(/(\d+)\.\d+/);
  return { raw, major: m ? Number(m[1]) : 0 };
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
function vitestStatePath(home: string, worktree: string, relCwd: string, keyFlags: string[]): string {
  const id = createHash("sha256")
    .update(`${worktree}\0${relCwd}\0${JSON.stringify(keyFlags)}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `${id}.json`);
}

function vitestHeadStatePath(home: string, repo: string, relCwd: string, keyFlags: string[], head: string): string {
  const id = createHash("sha256")
    .update(`${repo}\0${relCwd}\0${JSON.stringify(keyFlags)}\0${head}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `head-${id}.json`);
}

async function snapshotGitState(worktree: string): Promise<GitState | undefined> {
  let head: string;
  try {
    head = (await git(worktree, ["rev-parse", "-q", "--verify", "HEAD"])).trim();
  } catch {
    return undefined;
  }
  let rawStatus: string;
  try {
    rawStatus = await git(worktree, ["status", "--porcelain=v1", "-z", "-uall"]);
  } catch {
    return undefined;
  }
  const cache = new StatCache(worktree);
  const dirtyFiles: Record<string, string> = {};
  for (const { path: rel, from } of porcelainEntries(rawStatus)) {
    if (from) dirtyFiles[from] = "DELETED";
    const hash = cache.hashFile(rel)?.sha256;
    dirtyFiles[rel] = hash ?? "DELETED";
  }
  cache.save();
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
      return (allPkgs ??= workspacePackages(realWorktree));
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
  h.update("proctor-vitest-cfg:v2\n");
  h.update(`ver:${vitestVersion}\n`);
  h.update(`runtime:${runtime}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  try {
    h.update(`ignored:${workspaceCtx ? await workspaceCtx.getIgnoredHash() : await ignoredInputsHash(worktree)}\n`);
  } catch {
    h.update("ignored:err\n");
  }

  const dirs = worktree === cwd ? [worktree] : [worktree, cwd];
  for (const dir of dirs) {
    const relDir = toPosix(path.relative(worktree, dir)) || ".";
    for (const name of VITEST_CONFIG_FILES) {
      const hash = sha256File(path.join(dir, name));
      if (hash) h.update(`${relDir}/${name}:${hash}\n`);
    }
  }
  return h.digest("hex");
}

const ROOT_TSCONFIG_RE = /^tsconfig[^/]*\.json$/;

/**
 * The folders and single files (POSIX, from `worktree`) that tests in the package at `cwd` can load, `cwd` first:
 * the workspace packages it depends on and what its files name by path (`import "../../lib/index"`), directly or not.
 * Undefined when they can't be told from the rest of the worktree.
 */
async function vitestScopeDirs(worktree: string, cwd: string, workspaceCtx?: VitestWorkspaceContext): Promise<string[] | undefined> {
  if (cwd === worktree) return ["."];
  if (!readPackage(cwd)) return undefined;
  const packages = workspaceCtx?.getAllPackages() ?? workspacePackages(worktree);
  const byName = new Map(packages.map((p) => [p.name, p.absDir]));
  // What an import really reaches: npm, pnpm and Bun all link a workspace package into node_modules.
  const installedAt = (from: string, name: string): string | undefined => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const link = path.join(dir, "node_modules", name);
      if (existsSync(link)) return realpathSync(link);
      if (dir === worktree) return undefined;
    }
  };
  const within = (dir: string, target: string) => target === dir || target.startsWith(`${dir}${path.sep}`);

  const scope: string[] = [];
  let added = [cwd];
  while (added.length) {
    scope.push(...added);
    const reached: string[] = [];
    for (const dir of added) {
      const pkg = existsSync(path.join(dir, "package.json")) ? readPackage(dir) : undefined;
      const deps = { ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies, ...pkg?.optionalDependencies };
      for (const [name, spec] of Object.entries(deps)) {
        const target = installedAt(dir, name) ?? byName.get(name);
        if (target) reached.push(target);
        else if (typeof spec === "string" && /^(?:workspace|file|link|portal):/.test(spec)) return undefined;
      }
    }
    const named = await outsidePathsIn(worktree, added.map((dir) => toPosix(path.relative(worktree, dir))));
    if (!named) return undefined;
    for (const target of named) reached.push(packages.find((p) => within(p.absDir, target))?.absDir ?? target);

    added = [];
    for (const target of reached) {
      if (!within(worktree, target) || target.split(path.sep).includes("node_modules")) continue;
      if ([...scope, ...added].some((dir) => within(dir, target))) continue;
      if (within(target, cwd)) return undefined; // A folder that holds this package holds its siblings too.
      added.push(target);
    }
  }
  return scope.map((dir) => toPosix(path.relative(worktree, dir)));
}

/**
 * The folders and files that `../` paths quoted in the files of `dirs` lead to, less the root configs every key hashes.
 * Undefined when git can't tell.
 */
async function outsidePathsIn(worktree: string, dirs: string[]): Promise<Set<string> | undefined> {
  let out: string;
  try {
    out = await git(worktree, ["grep", "--untracked", "-IozE", "[\"'`](\\.\\./)+[^\"'`[:space:]]*[\"'`]", "--", ...dirs]);
  } catch (error) {
    // git grep exits with 1 when nothing matches.
    return (error as { code?: unknown }).code === 1 ? new Set() : undefined;
  }
  const found = new Set<string>();
  const seen = new Set<string>();
  for (const [, file = "", quoted = ""] of out.matchAll(/([^\0\n]+)\0([^\0\n]+)/g)) {
    // What comes before a glob, a template value or a query (`icon.svg?raw`).
    const named = quoted.slice(1, -1);
    const fixed = /^[^*?{[$]*/.exec(named)![0];
    const rel = path.posix.join(path.posix.dirname(file), fixed === named || named[fixed.length] === "?" ? fixed : fixed.slice(0, fixed.lastIndexOf("/") + 1));
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (ROOT_TSCONFIG_RE.test(rel) || ROOT_TSCONFIG_RE.test(`${rel}.json`) || VITEST_CONFIG_FILES.some((name) => name === rel || name.replace(/\.[cm]?[jt]s$/, "") === rel)) continue;
    const target = path.join(worktree, rel);
    const st = existsSync(target) ? statSync(target) : undefined;
    const parent = path.dirname(target);
    // Code can load its neighbours, so its folder counts; other files count alone.
    if (st && (st.isDirectory() || !CODE_EXT_RE.test(target))) found.add(target.replace(/\/$/, ""));
    // An import may leave the extension out. A path that leads nowhere can't be read.
    else if (st || (existsSync(parent) && statSync(parent).isDirectory() && readdirSync(parent).some((name) => name.startsWith(`${path.basename(target)}.`)))) found.add(parent);
  }
  return found;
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

  // The narrow key is only right when it covers everything the package can import.
  const scopeDirs = (await vitestScopeDirs(realWorktree, realCwd, workspaceCtx))?.sort();
  if (!scopeDirs) return undefined;
  const inScope = (rel: string) => scopeDirs.some((d) => rel === d || rel.startsWith(`${d}/`));

  let stageOut;
  try {
    stageOut = await git(realWorktree, ["ls-files", "--stage", "-z", "--", ...scopeDirs]);
  } catch {
    return undefined;
  }

  const h = createHash("sha256");
  h.update("proctor-vitest-pkg:v2\n");
  h.update(`repo:${repo ?? ""}\n`);
  h.update(`cwd:${relCwd}\n`);
  h.update(`ver:${vitestVersion}\n`);
  h.update(`runtime:${expanded.runtime}\n`);
  h.update(`flags:${JSON.stringify(expanded.keyFlags)}\n`);
  h.update(`pos:${JSON.stringify(expanded.positionals)}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);

  // Root config & lockfiles affect every workspace package.
  const rootTsconfigs = readdirSync(realWorktree).filter((name) => ROOT_TSCONFIG_RE.test(name) && name !== "tsconfig.json").sort();
  for (const name of [...VITEST_CONFIG_FILES, ...rootTsconfigs, ".env", ".env.test"]) {
    const hash = sha256File(path.join(realWorktree, name));
    if (hash) h.update(`root:${name}:${hash}\n`);
  }

  // Tracked files in package + transitive workspace deps (blob SHA from git index).
  h.update(`stage:${createHash("sha256").update(stageOut).digest("hex")}\n`);

  // Dirty / untracked / deleted overrides inside scopeDirs.
  const scopedDirty = Object.keys(gitState.dirtyFiles).filter(inScope).sort();
  for (const rel of scopedDirty) {
    h.update(`dirty:${rel}:${gitState.dirtyFiles[rel]}\n`);
  }

  // Gitignored build outputs (e.g. dist/, generated/, .env) inside scopeDirs, hashed via StatCache.
  try {
    const cache = new StatCache(realWorktree, env);
    const scopedIgnored = await ignoredInputsHash(realWorktree, { scopeDirs, cache });
    cache.save();
    h.update(`ignored:${scopedIgnored}\n`);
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
    repo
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
      diffOut = await git(realWorktree, ["diff", "--name-status", "-z", prev.head, snapshot.head]);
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

  const allDirtyKeys = new Set([...Object.keys(prev.dirtyFiles), ...Object.keys(snapshot.dirtyFiles)]);
  for (const rel of allDirtyKeys) {
    const before = prev.dirtyFiles[rel];
    const after = snapshot.dirtyFiles[rel];
    if (before === after) continue;
    // A file git never tracked leaves no entry when it goes, so look on disk too.
    if (after === "DELETED" || (after === undefined && !existsSync(path.join(realWorktree, rel)))) {
      return { mode: "full", reason: "file-deleted", statePath, snapshot };
    }
    changed.add(rel);
  }

  if (changed.size === 0) {
    return { mode: "full", reason: "no-changed-files", statePath, snapshot };
  }

  const pkgPrefix = relCwd === "." ? "" : `${relCwd}/`;
  const workspaceDepDirs = (await vitestScopeDirs(realWorktree, realCwd, workspaceCtx))?.slice(1);
  if (!workspaceDepDirs) return { mode: "full", reason: "workspace-deps-unknown", statePath, headStatePath, snapshot };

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
