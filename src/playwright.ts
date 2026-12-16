// Playwright end-to-end orchestration:
//
// 1. Inner-loop Fail-First + `--max-failures`: reads failing spec files from the
//    worktree's last failed E2E run, runs those specs first (ahead of the rest of
//    the suite so soundness is never lost), and caps failures on inner-loop runs.
//    Merge-gate runs (`--tier gate`) always run the full suite uncapped.
// 2. Bundle-graph / V8-coverage E2E-RTS: uses traced per-spec source/chunk
//    manifests (`<home>/e2e-rts/<repo>.json` or `.proctor/e2e-rts.json`) to run
//    only affected E2E specs on inner-loop runs, falling back to the full suite
//    whenever any unmapped, shared-core, or config file changed.
// 3. Hybrid Local + Remote LPT Sharding: splits Playwright across local workers
//    and `PROCTOR_REMOTE` concurrently (`--shard=1/N` locally, remaining shards
//    remotely) with automatic local fallback when the remote exits `NOT_STARTED`.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { forwardedAfter, globToRegExp, readPackage, tokenizeSimpleCommand, toPosix, workspacePackages } from "./command.ts";
import { configOf } from "./config.ts";
import { NOT_STARTED, remoteArgvOf, runRemote } from "./remote.ts";
import { type GitPlace, lastFailOf, scriptOf } from "./runs.ts";
import { readJson, writeAtomic } from "./store.ts";

/** One spec's traced runtime dependencies and typical duration. */
export const E2eSpecTrace = v.object({
  files: v.array(v.string()),
  chunks: v.optional(v.array(v.string()), []),
  durationMs: v.optional(v.number()),
  at: v.optional(v.string()),
});
export type E2eSpecTrace = v.InferOutput<typeof E2eSpecTrace>;

/** Per-repo manifest mapping each Playwright spec path (relative to package cwd) to its traced dependencies. */
export const E2eTraceManifest = v.object({
  v: v.literal(1),
  /** Glob patterns of non-runtime files (docs, decks, markdown) that never affect E2E runs. */
  ignoreGlobs: v.optional(v.array(v.string())),
  /** Source file globs that force a full E2E run when changed (e.g. shared shell, DB schema, lockfile). */
  coreGlobs: v.optional(v.array(v.string())),
  specs: v.record(v.string(), E2eSpecTrace),
});
export type E2eTraceManifest = v.InferOutput<typeof E2eTraceManifest>;

/** Parsed Playwright invocation, whether invoked directly or via `bun run e2e`. */
export interface ExpandedPlaywright {
  /** Directory where Playwright runs (the package dir for `--filter` scripts). */
  cwd: string;
  /** Original command prefix before forwarded Playwright flags/positionals. */
  prefix: string[];
  /** Playwright flags and positional spec arguments. */
  args: string[];
  /** Explicit spec file paths passed by the caller (non-flag positionals). */
  explicitSpecs: string[];
  hasMaxFailures: boolean;
  hasShard: boolean;
  hasLastFailed: boolean;
  hasGrep: boolean;
  isInteractiveOrList: boolean;
}

const DEFAULT_IGNORE_GLOBS = [
  "**/*.md",
  "docs/**",
  "decks/**",
  ".github/ISSUE_TEMPLATE/**",
  "LICENSE",
];

const DEFAULT_CORE_GLOBS = [
  "package.json",
  "**/package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "**/playwright.config.*",
  "**/vite.config.*",
  "**/tsconfig*.json",
];

const PW_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-g",
  "--grep",
  "--grep-invert",
  "-j",
  "--workers",
  "--project",
  "--reporter",
  "--retries",
  "--timeout",
  "--global-timeout",
  "--max-failures",
  "--shard",
  "--output",
  "--repeat-each",
  "--trace",
  "--tsconfig",
  "--ui-host",
  "--ui-port",
]);

const PW_SKIP_MODES = new Set(["--list", "--ui", "--debug", "--headed", "-h", "--help", "--version"]);

const SPEC_FILE_RE = /(?:^|\/)[^/]+\.(?:e2e|spec|test)\.(?:[cm]?[jt]sx?)$/;
const LOG_SPEC_RE = /(?:\b|›\s*)([A-Za-z0-9_./-]+\.(?:e2e|spec|test)\.(?:[cm]?[jt]sx?))(?::\d+(?::\d+)?)?/g;

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", ".next", ".turbo", ".cache", "test-results", "playwright-report"]);

/**
 * Expands a `playwright test` or `bun run [--filter <pkg>] e2e*` invocation into structured
 * Playwright arguments. Returns undefined for non-Playwright commands or complex shell scripts.
 */
export function expandPlaywrightCommand({ argv, cwd }: { argv: string[]; cwd: string }): ExpandedPlaywright | undefined {
  const bin = path.basename(argv[0] ?? "");
  let targetCwd = cwd;
  let prefix: string[] = [];
  let rawArgs: string[] = [];

  const script = scriptOf(argv);
  if (script !== undefined) {
    if (!(script === "e2e" || script.startsWith("e2e:")) || script.endsWith(":serve")) return undefined;
    // Resolve `--filter <pkg>` when invoked from workspace root.
    let filterName: string | undefined;
    let scriptIdx = -1;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i] ?? "";
      if (a === "--filter" || a === "-F") {
        filterName = argv[i + 1];
        i++;
        continue;
      }
      if (a.startsWith("--filter=")) {
        filterName = a.slice("--filter=".length);
        continue;
      }
      if (a === "run") continue;
      scriptIdx = i;
      break;
    }
    if (scriptIdx < 0) return undefined;

    if (filterName && filterName !== "*") {
      const pkgInfo = workspacePackages(cwd).find((p) => p.name === filterName || p.relDir === filterName);
      if (!pkgInfo) return undefined;
      targetCwd = pkgInfo.absDir;
    } else {
      const rootPkg = readPackage(cwd);
      const rootScript = typeof rootPkg?.scripts?.[script] === "string" ? tokenizeSimpleCommand(rootPkg.scripts[script]) : undefined;
      if (rootScript) {
        // Follow simple `bun run --filter web e2e` delegation one level.
        const nested = expandPlaywrightCommand({ argv: rootScript, cwd });
        if (nested) {
          return parsePlaywrightArgs({
            cwd: nested.cwd,
            prefix: argv.slice(0, scriptIdx + 1),
            args: [...nested.args, ...forwardedAfter(argv, scriptIdx + 1)],
          });
        }
      }
    }

    const pkg = readPackage(targetCwd);
    const scriptBody = pkg?.scripts?.[script];
    const tokens = typeof scriptBody === "string" ? tokenizeSimpleCommand(scriptBody) : undefined;
    if (!tokens) return undefined;
    const pwAt = tokens.findIndex((t) => path.basename(t) === "playwright");
    if (pwAt < 0 || tokens[pwAt + 1] !== "test") return undefined;

    prefix = argv.slice(0, scriptIdx + 1);
    rawArgs = [...tokens.slice(pwAt + 2), ...forwardedAfter(argv, scriptIdx + 1)];
  } else {
    // Direct `playwright test`, `bunx playwright test`, `npx playwright test`, `bun x playwright test`.
    let testIdx = -1;
    if (bin === "playwright" && argv[1] === "test") testIdx = 1;
    else if ((bin === "bunx" || bin === "npx") && path.basename(argv[1] ?? "") === "playwright" && argv[2] === "test") testIdx = 2;
    else if (bin === "bun" && (argv[1] === "x" || argv[1] === "exec") && path.basename(argv[2] ?? "") === "playwright" && argv[3] === "test") testIdx = 3;
    if (testIdx < 0) return undefined;
    prefix = argv.slice(0, testIdx + 1);
    rawArgs = argv.slice(testIdx + 1);
  }

  return parsePlaywrightArgs({ cwd: targetCwd, prefix, args: rawArgs });
}

function parsePlaywrightArgs({ cwd, prefix, args }: { cwd: string; prefix: string[]; args: string[] }): ExpandedPlaywright {
  const explicitSpecs: string[] = [];
  let hasMaxFailures = false;
  let hasShard = false;
  let hasLastFailed = false;
  let hasGrep = false;
  let isInteractiveOrList = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      explicitSpecs.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) {
      explicitSpecs.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    if (PW_SKIP_MODES.has(flag)) isInteractiveOrList = true;
    if (flag === "--max-failures" || flag === "-x") hasMaxFailures = true;
    if (flag === "--shard") hasShard = true;
    if (flag === "--last-failed") hasLastFailed = true;
    if (flag === "--grep" || flag === "-g") hasGrep = true;
    if (eq < 0 && PW_VALUE_FLAGS.has(flag) && i + 1 < args.length) i++;
  }

  return {
    cwd,
    prefix,
    args,
    explicitSpecs,
    hasMaxFailures,
    hasShard,
    hasLastFailed,
    hasGrep,
    isInteractiveOrList,
  };
}

/** Discovers Playwright spec files under `dir` (looking in `e2e/`, `tests/`, or `playwright/`). */
export function discoverPlaywrightSpecs(cwd: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(cwd, path.join(dir, entry.name)));
        if (SPEC_FILE_RE.test(rel)) found.push(rel);
      }
    }
  };
  for (const candidate of ["e2e", "tests", "playwright"]) {
    const sub = path.join(cwd, candidate);
    if (existsSync(sub)) walk(sub, 0);
  }
  return found.sort();
}

/** Extracts failing Playwright spec file paths from a saved failure log (handles both cwd-relative and testDir-relative paths). */
export function failedSpecsFromLog(logText: string, cwd: string, knownSpecs?: string[]): string[] {
  const clean = logText.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const failed = new Set<string>();
  let discovered: string[] | undefined = knownSpecs;
  const resolveCandidate = (candidate: string): string | undefined => {
    const normalized = toPosix(candidate);
    if (existsSync(path.join(cwd, normalized))) return normalized;
    discovered ??= discoverPlaywrightSpecs(cwd);
    const suffix = `/${normalized}`;
    const matches = discovered.filter((spec) => spec === normalized || spec.endsWith(suffix));
    return matches.length === 1 ? matches[0] : undefined;
  };
  for (const line of clean.split("\n")) {
    // Playwright marks failing lines with `✘`, `✗`, `×`, `1) [project] › file:line`, or `FAIL`.
    if (!/(?:[✘✗×]|\bFAIL\b|^\s*\d+\)\s+\[)/.test(line)) continue;
    for (const match of line.matchAll(LOG_SPEC_RE)) {
      const candidate = match[1];
      if (!candidate) continue;
      const resolved = resolveCandidate(candidate);
      if (resolved) failed.add(resolved);
    }
  }
  return [...failed];
}

/**
 * Rewrites inner-loop Playwright flags to fail fast (`--max-failures`) and run previously
 * failing spec files first (Phase 1), followed by all remaining specs (Phase 2) so zero
 * coverage is dropped while defeating Playwright's alphabetical sorting of positional filters.
 * Never mutates `--tier gate` `--max-failures` or interactive/listed/sharded runs.
 */
export function applyE2eFailFast({
  expanded,
  explicitGate,
  logFile,
  worktree,
  env = process.env,
}: {
  expanded: ExpandedPlaywright;
  explicitGate: boolean;
  logFile: string;
  worktree: string;
  env?: NodeJS.ProcessEnv;
}): { extraArgs: string[]; orderedSpecs: string[]; remainingSpecs: string[]; injectedMaxFailures?: number; prioritized: string[] } {
  const config = configOf(env);
  if (expanded.isInteractiveOrList || expanded.hasShard || expanded.hasLastFailed) {
    return { extraArgs: [], orderedSpecs: [], remainingSpecs: [], prioritized: [] };
  }

  const extraArgs: string[] = [];
  let injectedMaxFailures: number | undefined;
  // Cap failures on non-gate runs so broken builds abort in seconds instead of burning 10-24 min.
  if (!explicitGate && !expanded.hasMaxFailures && config.PROCTOR_E2E_MAX_FAILURES > 0) {
    injectedMaxFailures = config.PROCTOR_E2E_MAX_FAILURES;
    extraArgs.push(`--max-failures=${injectedMaxFailures}`);
  }

  const prioritized: string[] = [];
  let orderedSpecs: string[] = [];
  let remainingSpecs: string[] = [];
  if (config.PROCTOR_E2E_FAIL_FIRST && expanded.explicitSpecs.length === 0 && !expanded.hasGrep) {
    const last = lastFailOf(logFile, { worktree });
    if (last && !last.passedSince && last.row.logPath && existsSync(last.row.logPath)) {
      const logText = readFileSync(last.row.logPath, "utf8");
      const all = discoverPlaywrightSpecs(expanded.cwd);
      const failed = failedSpecsFromLog(logText, expanded.cwd, all);
      if (failed.length > 0) {
        const failedSet = new Set(failed);
        const rest = all.filter((spec) => !failedSet.has(spec));
        if (all.length > 1 && rest.length > 0) {
          prioritized.push(...failed);
          remainingSpecs = rest;
          orderedSpecs = [...failed, ...rest];
        }
      }
    }
  }

  return { extraArgs, orderedSpecs, remainingSpecs, injectedMaxFailures, prioritized };
}

/** Path to a repository's cached E2E trace manifest in `PROCTOR_HOME`. */
export function e2eManifestPath(home: string, repo: string): string {
  return path.join(home, "e2e-rts", `${repo}.json`);
}

/** Loads an E2E-RTS trace manifest from `<home>/e2e-rts/<repo>.json`, falling back to `<worktree>/.proctor/e2e-rts.json`. */
export function loadE2eManifest(home: string, worktree: string, repo: string): E2eTraceManifest | undefined {
  return (
    readJson(e2eManifestPath(home, repo), E2eTraceManifest) ??
    readJson(path.join(worktree, ".proctor", "e2e-rts.json"), E2eTraceManifest)
  );
}

/** Persists an E2E-RTS trace manifest atomically. */
export function saveE2eManifest(home: string, repo: string, manifest: E2eTraceManifest): void {
  writeAtomic(e2eManifestPath(home, repo), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Files modified in `worktree` relative to `baseRef` (default `HEAD` + untracked). */
export function changedFilesInWorktree(worktree: string, baseRef = "HEAD"): string[] {
  const out = new Set<string>();
  const runGit = (args: string[]) => {
    try {
      return execFileSync("git", args, { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  for (const f of runGit(["diff", "--name-only", baseRef])) out.add(toPosix(f));
  for (const f of runGit(["ls-files", "--others", "--exclude-standard"])) out.add(toPosix(f));
  return [...out].sort();
}

export type E2eRtsDecision =
  | { kind: "skip"; reason: string; changed: string[] }
  | { kind: "subset"; specs: string[]; totalSpecs: number; skipped: number; changed: string[] }
  | { kind: "full"; reason: string; changed: string[] };

/**
 * Selects which Playwright specs must run given the changed files and a traced manifest.
 * Soundness invariant: if ANY changed file is a core/config file, or is unmapped by the
 * manifest, returns `{ kind: "full" }` so no affected E2E spec is ever skipped.
 */
export function selectE2eSpecs({
  changed,
  manifest,
  explicitGate,
}: {
  changed: string[];
  manifest: E2eTraceManifest | undefined;
  explicitGate: boolean;
}): E2eRtsDecision {
  if (explicitGate) return { kind: "full", reason: "merge-gate tier", changed };
  if (changed.length === 0) return { kind: "full", reason: "no diff baseline", changed };

  const ignoreRes = (manifest?.ignoreGlobs ?? DEFAULT_IGNORE_GLOBS).map(globToRegExp);
  const coreRes = (manifest?.coreGlobs ?? DEFAULT_CORE_GLOBS).map(globToRegExp);

  const runtimeChanged = changed.filter((file) => !ignoreRes.some((re) => re.test(file)));
  if (runtimeChanged.length === 0) {
    return { kind: "skip", reason: "only docs/non-runtime files changed", changed };
  }

  if (!manifest) return { kind: "full", reason: "no e2e-rts trace manifest", changed: runtimeChanged };
  const allSpecs = Object.keys(manifest.specs).sort();
  if (allSpecs.length === 0) return { kind: "full", reason: "empty e2e-rts manifest", changed: runtimeChanged };

  for (const file of runtimeChanged) {
    if (coreRes.some((re) => re.test(file))) {
      return { kind: "full", reason: `core file changed: ${file}`, changed: runtimeChanged };
    }
  }

  // Match each runtime changed file against traced spec file patterns.
  const selected = new Set<string>();
  const compiled = allSpecs.map((spec) => ({
    spec,
    patterns: manifest.specs[spec]!.files.map(globToRegExp),
  }));

  for (const file of runtimeChanged) {
    let matchedAny = false;
    for (const { spec, patterns } of compiled) {
      if (spec === file || file.endsWith(`/${spec}`) || patterns.some((re) => re.test(file))) {
        selected.add(spec);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      return { kind: "full", reason: `unmapped file changed: ${file}`, changed: runtimeChanged };
    }
  }

  if (selected.size >= allSpecs.length) {
    return { kind: "full", reason: "all specs affected", changed: runtimeChanged };
  }

  return {
    kind: "subset",
    specs: [...selected].sort(),
    totalSpecs: allSpecs.length,
    skipped: allSpecs.length - selected.size,
    changed: runtimeChanged,
  };
}

/**
 * Longest-Processing-Time-first (LPT) greedy bin-packing of specs across `shardCount` shards,
 * minimizing tail latency when per-spec durations are known from trace history.
 */
export function packLptShards(
  specs: Array<{ spec: string; durationMs?: number }>,
  shardCount: number,
): string[][] {
  const k = Math.max(1, Math.min(shardCount, specs.length));
  const sorted = [...specs].sort((a, b) => (b.durationMs ?? 10_000) - (a.durationMs ?? 10_000));
  const bins: string[][] = Array.from({ length: k }, () => []);
  const loads = Array.from({ length: k }, () => 0);
  for (const item of sorted) {
    let minIdx = 0;
    for (let i = 1; i < k; i++) if (loads[i]! < loads[minIdx]!) minIdx = i;
    bins[minIdx]!.push(item.spec);
    loads[minIdx]! += item.durationMs ?? 10_000;
  }
  return bins;
}

export interface HybridShardPlan {
  totalShards: number;
  localShards: number[];
  remoteShards: number[];
}

/**
 * Splits a Playwright suite across local and remote shards proportional to core budgets.
 * Always keeps at least 1 local shard and 1 remote shard so both machines finish together.
 */
export function planHybridShards({
  localCores,
  remoteCores,
}: {
  localCores: number;
  remoteCores: number;
}): HybridShardPlan {
  const localWeight = Math.max(1, Math.round(localCores));
  const remoteWeight = Math.max(1, Math.round(remoteCores));
  // Keep 1 local shard so the local machine never pays sequential double Playwright/webServer startup,
  // and scale remote shards to 2 only when the remote host has at least 2x local cores.
  const localCount = 1;
  const remoteCount = remoteWeight / localWeight >= 2 ? 2 : 1;
  const totalShards = localCount + remoteCount;
  const localShards = Array.from({ length: localCount }, (_, i) => i + 1);
  const remoteShards = Array.from({ length: remoteCount }, (_, i) => localCount + i + 1);
  return { totalShards, localShards, remoteShards };
}

/** Whether hybrid local+remote Playwright sharding is enabled for this run. */
export function hybridEnabled({
  asked,
  repo,
  env = process.env,
}: {
  asked: boolean;
  repo: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const config = configOf(env);
  if (!config.PROCTOR_REMOTE) return false;
  if (config.PROCTOR_REMOTE_REPOS && !config.PROCTOR_REMOTE_REPOS.includes(repo)) return false;
  if (asked) return true;
  const list = config.PROCTOR_REMOTE_HYBRID;
  return Boolean(list?.includes("all") || list?.includes(repo));
}

/** Streams a child's stdout/stderr prefixed with `[label] ` so interleaved shards stay readable. */
function prefixStream(stream: NodeJS.ReadableStream | null, target: NodeJS.WriteStream, label: string) {
  if (!stream) return;
  let buf = "";
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) target.write(`[${label}] ${line}\n`);
  });
  stream.on("end", () => {
    if (buf) target.write(`[${label}] ${buf}\n`);
  });
}

function spawnLocalShard(argv: string[], cwd: string, label: string): Promise<{ exit: number; signal: NodeJS.Signals | null; ms: number }> {
  const started = Date.now();
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PROCTOR_JOB: "1" },
  });
  prefixStream(child.stdout, process.stdout, label);
  prefixStream(child.stderr, process.stderr, label);
  return new Promise((resolve) => {
    child.on("error", () => resolve({ exit: 127, signal: null, ms: Date.now() - started }));
    child.on("close", (code, signal) => resolve({ exit: code ?? 1, signal, ms: Date.now() - started }));
  });
}

/**
 * Executes a Playwright command across local and remote shards in parallel.
 * If any remote shard cannot start (`NOT_STARTED`), that shard falls back locally.
 */
export async function runHybridPlaywright({
  argv,
  cwd,
  place,
  program,
  cacheDir,
  plan,
}: {
  argv: string[];
  cwd: string;
  place: GitPlace;
  program: string;
  cacheDir: string;
  plan: HybridShardPlan;
}): Promise<{
  exit: number;
  ms: number;
  localMs: number;
  remoteMs: number;
  fallbacks: number;
  shards: Array<{ shard: string; where: "local" | "remote" | "fallback-local"; exit: number; ms: number }>;
}> {
  const started = Date.now();
  const withShard = (base: string[], idx: number) => appendPlaywrightArgs(base, [`--shard=${idx}/${plan.totalShards}`]);
  const remoteBase = remoteArgvOf(argv);

  const shardResults: Array<{ shard: string; where: "local" | "remote" | "fallback-local"; exit: number; ms: number }> = [];
  let fallbacks = 0;

  // Run local shards sequentially on the laptop (preserving local slot budget) while remote shards run concurrently.
  const localTask = (async () => {
    const t0 = Date.now();
    for (const idx of plan.localShards) {
      const tag = `local ${idx}/${plan.totalShards}`;
      const res = await spawnLocalShard(withShard(argv, idx), cwd, tag);
      shardResults.push({ shard: `${idx}/${plan.totalShards}`, where: "local", exit: res.exit, ms: res.ms });
    }
    return Date.now() - t0;
  })();

  const remoteTask = (async () => {
    const t0 = Date.now();
    const fallbackQueue: number[] = [];
    await Promise.all(
      plan.remoteShards.map(async (idx) => {
        const tag = `remote ${idx}/${plan.totalShards}`;
        const { child, done } = runRemote({
          program,
          worktree: place.worktree,
          cwd,
          argv: withShard(remoteBase, idx),
          cacheDir,
          piped: true,
        });
        prefixStream(child.stdout, process.stdout, tag);
        prefixStream(child.stderr, process.stderr, tag);
        const res = await done;
        if (res.exit === NOT_STARTED && !res.signal) {
          fallbacks++;
          fallbackQueue.push(idx);
          return;
        }
        shardResults.push({ shard: `${idx}/${plan.totalShards}`, where: "remote", exit: res.exit, ms: res.ms });
      }),
    );
    return { ms: Date.now() - t0, fallbackQueue };
  })();

  const [localMs, remote] = await Promise.all([localTask, remoteTask]);

  for (const idx of remote.fallbackQueue) {
    process.stderr.write(`[proctor] hybrid shard ${idx}/${plan.totalShards}: remote did not start, running locally\n`);
    const res = await spawnLocalShard(withShard(argv, idx), cwd, `fallback ${idx}/${plan.totalShards}`);
    shardResults.push({ shard: `${idx}/${plan.totalShards}`, where: "fallback-local", exit: res.exit, ms: res.ms });
  }

  const exit = shardResults.find((r) => r.exit !== 0)?.exit ?? 0;
  return { exit, ms: Date.now() - started, localMs, remoteMs: remote.ms, fallbacks, shards: shardResults };
}

/** Appends Playwright CLI arguments, inserting `--` for `npm run` so npm forwards flags to the script. */
export function appendPlaywrightArgs(argv: string[], extra: string[]): string[] {
  if (extra.length === 0) return argv;
  const bin = path.basename(argv[0] ?? "");
  const needsDashDash = bin === "npm" && argv[1] === "run" && !argv.includes("--");
  return needsDashDash ? [...argv, "--", ...extra] : [...argv, ...extra];
}

/** Keeps a child reference typed cleanly for callers inspecting processes. */
export type { ChildProcess };
