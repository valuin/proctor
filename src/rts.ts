// Ekstazi-style per-file regression test selection (RTS) and verdict store for
// `bun test` / `bun run test*`.
//
// Each test file's verdict is keyed on the SHA-256 of its traced read-set
// (loaded modules, read files, negative lookups, listed directory entries)
// plus base config/lockfile/node_modules/env/runtime context. Untraceable files
// (subprocess, fetch, in-worktree writes, external reads) automatically fall
// back to the full git working-tree hash so soundness is never compromised.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  globSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import * as v from "valibot";

import type { TestRunner } from "./bun-test.ts";
import { computeCasKey, envForKey, VerdictKey, verdictKeyOf } from "./cas.ts";
import { configOf, type GateTier } from "./config.ts";
import type { Invocation } from "./invocation.ts";
import type { GitPlace } from "./runs.ts";
import { readJson, updateJson, writeAtomic } from "./store.ts";

/** What one test file read in a traced run: the read-set its verdict is keyed on. */
export const FileTrace = v.object({
  v: v.literal(1),
  file: v.string(),
  files: v.array(v.string()),
  missing: v.array(v.string()),
  /** Absolute paths outside the worktree that the file looked up and found absent. */
  absent: v.array(v.string()),
  dirs: v.array(v.string()),
  untraceable: v.nullable(v.string()),
});
export type FileTrace = v.InferOutput<typeof FileTrace>;

const FileVerdict = v.object({
  v: v.literal(1),
  key: VerdictKey,
  file: v.string(),
  repo: v.optional(v.string()),
  exit: v.literal(0),
  ms: v.number(),
  tests: v.number(),
  assertions: v.number(),
  skipped: v.number(),
  at: v.string(),
});
export type FileVerdict = v.InferOutput<typeof FileVerdict>;

export type JunitFileResult = {
  file: string;
  tests: number;
  assertions: number;
  failures: number;
  errors: number;
  skipped: number;
  ms: number;
  passed: boolean;
};

const execFileAsync = promisify(execFile);

const versionCache = new Map<string, string>();

const shortHash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** Per-file test selection runs unless `PROCTOR_RTS` or the pass cache is off. */
export function rtsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = configOf(env);
  return config.PROCTOR_RTS && config.PROCTOR_CAS !== "off";
}

/**
 * Per-run memoized file SHA-256 and directory-listing cache so shared modules
 * (e.g. schema.ts, money.ts) are read and hashed at most once across 60+ files.
 */
export class FileHasher {
  worktree: string;
  fileHashes = new Map<string, string | null>();
  fileMtimes = new Map<string, number | null>();
  dirHashes = new Map<string, string | null>();

  constructor(worktree: string) {
    this.worktree = realpathSync(worktree);
  }

  hashFile(rel: string): string | null {
    if (this.fileHashes.has(rel)) return this.fileHashes.get(rel) ?? null;
    const full = path.join(this.worktree, rel);
    try {
      const st = statSync(full);
      if (!st.isFile()) {
        this.fileHashes.set(rel, null);
        this.fileMtimes.set(rel, null);
        return null;
      }
      const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
      this.fileHashes.set(rel, digest);
      this.fileMtimes.set(rel, st.mtimeMs);
      return digest;
    } catch {
      this.fileHashes.set(rel, null);
      this.fileMtimes.set(rel, null);
      return null;
    }
  }

  exists(rel: string): boolean {
    const full = path.join(this.worktree, rel);
    return statSync(full, { throwIfNoEntry: false }) !== undefined;
  }

  mtimeMs(rel: string): number | null {
    if (this.fileMtimes.has(rel)) return this.fileMtimes.get(rel) ?? null;
    const st = statSync(path.join(this.worktree, rel), { throwIfNoEntry: false });
    const ms = st ? st.mtimeMs : null;
    this.fileMtimes.set(rel, ms);
    return ms;
  }

  hashDir(rel: string): string | null {
    if (this.dirHashes.has(rel)) return this.dirHashes.get(rel) ?? null;
    const full = rel === "." ? this.worktree : path.join(this.worktree, rel);
    try {
      const entries = readdirSync(full).sort();
      const digest = createHash("sha256").update(entries.join("\0")).digest("hex");
      this.dirHashes.set(rel, digest);
      return digest;
    } catch {
      this.dirHashes.set(rel, null);
      return null;
    }
  }
}

async function runtimeVersion(bin: string): Promise<string> {
  const base = path.basename(bin);
  const cached = versionCache.get(base);
  if (cached !== undefined) return cached;
  let ver = "";
  try {
    ver = (await execFileAsync(bin, ["--version"], { encoding: "utf8", timeout: 1_500 })).stdout.trim().split("\n")[0] ?? "";
  } catch {
    ver = "unknown";
  }
  versionCache.set(base, ver);
  return ver;
}

const statStamp = (full: string): string => {
  try {
    const st = statSync(full, { bigint: true });
    return `${st.size}:${st.mtimeNs}`;
  } catch {
    return "-";
  }
};

/**
 * Fingerprints root/workspace config files (package.json, tsconfig.json, bunfig.toml,
 * bun.lock) and node_modules install markers that affect module resolution globally.
 */
function configAndDepsFingerprint(worktree: string, hasher: FileHasher): string {
  const parts: string[] = [];
  const lockfiles = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
  let hasLockfile = false;
  for (const rel of lockfiles) {
    const h = hasher.hashFile(rel);
    if (h) {
      parts.push(`lock:${rel}:${h}`);
      hasLockfile = true;
    }
  }
  const topFiles = ["package.json", "bunfig.toml", "tsconfig.json", ".env", ".env.test", ".env.local"];
  for (const rel of topFiles) {
    const h = hasher.hashFile(rel);
    if (h) parts.push(`cfg:${rel}:${h}`);
  }
  // When a lockfile is present, its content hash is identical across worktrees even when
  // each worktree ran `bun install` at a different time; per-worktree node_modules mtime
  // would break cross-worktree sharing and file-level single-flight. Only fall back to
  // node_modules install markers when no lockfile exists.
  const nmMarkers = [".bun", ".modules.yaml", ".package-lock.json"];
  if (!hasLockfile) {
    parts.push(`nm:.:${nmMarkers.map((m) => statStamp(path.join(worktree, "node_modules", m))).join(":")}`);
  } else {
    parts.push(`nm-present:${existsSync(path.join(worktree, "node_modules")) ? "1" : "0"}`);
  }

  // Also cover immediate workspace package configs (`apps/*/package.json`, `packages/*/tsconfig.json`, etc.).
  for (const parent of ["apps", "packages"]) {
    const dir = path.join(worktree, parent);
    let children: import("node:fs").Dirent[];
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith(".")) continue;
      for (const cfg of ["package.json", "tsconfig.json", "bunfig.toml"]) {
        const rel = `${parent}/${child.name}/${cfg}`;
        const h = hasher.hashFile(rel);
        if (h) parts.push(`cfg:${rel}:${h}`);
      }
      if (!hasLockfile) {
        const wsNm = path.join(dir, child.name, "node_modules");
        if (existsSync(wsNm)) {
          parts.push(`nm:${parent}/${child.name}:${nmMarkers.map((m) => statStamp(path.join(wsNm, m))).join(":")}`);
        }
      }
    }
  }
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
}

export async function computeBaseContextHash({
  worktree,
  cwd,
  bunBin,
  keyFlags,
  runner,
  env = process.env,
  hasher,
}: {
  worktree: string;
  cwd: string;
  bunBin: string;
  keyFlags: string[];
  runner?: TestRunner;
  env?: NodeJS.ProcessEnv;
  hasher: FileHasher;
}): Promise<string> {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = path.relative(realWorktree, realCwd).split(path.sep).join("/") || ".";
  const runtime = await runtimeVersion(bunBin);
  const cfgHash = configAndDepsFingerprint(realWorktree, hasher);
  const h = createHash("sha256");
  h.update("proctor-rts-ctx:v1\n");
  h.update(`runtime:${runtime}\n`);
  h.update(`cwd:${relCwd}\n`);
  h.update(`flags:${JSON.stringify(keyFlags)}\n`);
  h.update(`cfg:${cfgHash}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  if (runner) h.update(`runner:${runnerFingerprint(runner, realWorktree, realCwd, hasher)}\n`);
  return h.digest("hex");
}

/**
 * Hashes a repo test runner's words and the files its `inputs` globs match. No trace sees
 * what the runner reads before `bun test` starts (a migrated test database, say), so a
 * change to any input re-runs every test that goes through the runner.
 */
function runnerFingerprint(runner: TestRunner, worktree: string, cwd: string, hasher: FileHasher): string {
  const h = createHash("sha256");
  h.update(`cmd:${JSON.stringify(runner.command)}\n`);
  const files = new Set<string>();
  for (const pattern of runner.inputs) {
    for (const match of globSync(pattern, { cwd, exclude: (name) => name === "node_modules" })) {
      files.add(path.relative(worktree, path.join(cwd, match)).split(path.sep).join("/"));
    }
  }
  for (const rel of [...files].sort()) {
    const digest = hasher.hashFile(rel);
    if (digest) h.update(`in:${rel}:${digest}\n`);
  }
  return h.digest("hex");
}

/**
 * Computes a sound per-file verdict key from a trace manifest and current working tree.
 * Returns undefined if a previously read file is now missing or a previously missing file
 * now exists (signaling the trace must be re-executed to discover its new read-set).
 */
export function computeTraceVerdictKey({
  baseContextHash,
  trace,
  hasher,
}: {
  baseContextHash: string;
  trace: FileTrace;
  hasher: FileHasher;
}): VerdictKey | undefined {
  if (trace.untraceable) return undefined;
  const h = createHash("sha256");
  h.update("proctor-rts-verdict:v1\n");
  h.update(`ctx:${baseContextHash}\n`);
  h.update(`file:${trace.file}\n`);
  for (const rel of trace.files) {
    const digest = hasher.hashFile(rel);
    if (!digest) return undefined;
    h.update(`f:${rel}:${digest}\n`);
  }
  for (const rel of trace.missing) {
    if (hasher.exists(rel)) return undefined;
    h.update(`m:${rel}\n`);
  }
  for (const abs of trace.absent) {
    if (existsSync(abs)) return undefined;
    h.update(`x:${abs}\n`);
  }
  for (const rel of trace.dirs) {
    const digest = hasher.hashDir(rel);
    if (!digest) return undefined;
    h.update(`d:${rel}:${digest}\n`);
  }
  return verdictKeyOf(h);
}

function tracePath(casDir: string, repoId: string, relFile: string): string {
  return path.join(casDir, "rts-traces", shortHash(repoId), `${shortHash(relFile)}.json`);
}

function verdictPath(casDir: string, verdictKey: VerdictKey): string {
  return path.join(casDir, "rts-verdicts", `${verdictKey}.json`);
}

/** The lease (lease.js) on running one test file, so worktrees share the work of a missed file. */
export function fileClaimFile(casDir: string, verdictKey: VerdictKey): string {
  return path.join(casDir, "rts-claims", `${verdictKey}.running`);
}

export function readFileTrace(casDir: string, repoId: string, relFile: string): FileTrace | undefined {
  const trace = readJson(tracePath(casDir, repoId, relFile), FileTrace);
  return trace?.file === relFile ? trace : undefined;
}

export function writeFileTrace(casDir: string, repoId: string, trace: FileTrace): boolean {
  try {
    writeAtomic(tracePath(casDir, repoId, trace.file), JSON.stringify(trace));
    return true;
  } catch {
    return false;
  }
}

export function readFileVerdict(casDir: string, verdictKey: VerdictKey): FileVerdict | undefined {
  return readJson(verdictPath(casDir, verdictKey), FileVerdict);
}

export function writeFileVerdict(
  casDir: string,
  verdictKey: VerdictKey,
  verdict: Omit<FileVerdict, "v" | "key" | "at"> & { at?: string },
): boolean {
  if (verdict.exit !== 0) return false;
  try {
    writeAtomic(verdictPath(casDir, verdictKey), JSON.stringify({ v: 1, key: verdictKey, ...verdict, at: verdict.at ?? new Date().toISOString() }));
    return true;
  } catch {
    return false;
  }
}

export function dropFileVerdict(casDir: string, verdictKey: VerdictKey): void {
  rmSync(verdictPath(casDir, verdictKey), { force: true });
}

/**
 * Checks whether any file in `trace.files` was modified during or right around the test run,
 * preventing a mid-run edit from poisoning the verdict cache.
 */
export function traceStableAcrossRun(
  trace: FileTrace,
  preHasher: FileHasher,
  postHasher: FileHasher,
  runStartedMs: number,
): boolean {
  for (const rel of trace.files) {
    const postHash = postHasher.hashFile(rel);
    if (!postHash) return false;
    if (preHasher.fileHashes.has(rel)) {
      if (preHasher.fileHashes.get(rel) !== postHash) return false;
    } else {
      const mtime = postHasher.mtimeMs(rel);
      if (mtime !== null && mtime >= runStartedMs - 20) return false;
    }
  }
  for (const rel of trace.dirs) {
    const postDir = postHasher.hashDir(rel);
    if (!postDir) return false;
    if (preHasher.dirHashes.has(rel) && preHasher.dirHashes.get(rel) !== postDir) return false;
  }
  return true;
}

/**
 * Parses Bun's `--reporter=junit` XML output to extract exact per-file pass/fail counts
 * and durations (zero dependencies).
 */
export function parseJunitReport(xmlText: string): Map<string, JunitFileResult> {
  const results = new Map<string, JunitFileResult>();
  // Match top-level file testsuites (they have `file="..."` and NO `line="..."` attribute,
  // whereas nested describe blocks include `line="..."`).
  const re = /<testsuite\s+([^>]+)>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xmlText)) !== null) {
    const attrs = match[1] ?? "";
    if (/\bline="/.test(attrs)) continue;
    const attr = (name: string): string | undefined => {
      const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
      return m ? m[1] : undefined;
    };
    const file = attr("file") ?? attr("name");
    if (!file) continue;
    const normalized = file.replace(/\\/g, "/");
    const tests = Number(attr("tests") ?? 0);
    const assertions = Number(attr("assertions") ?? 0);
    const failures = Number(attr("failures") ?? 0);
    const errors = Number(attr("errors") ?? 0);
    const skipped = Number(attr("skipped") ?? 0);
    const timeSec = Number(attr("time") ?? 0);
    results.set(normalized, {
      file: normalized,
      tests,
      assertions,
      failures,
      errors,
      skipped,
      ms: Math.round(timeSec * 1000),
      passed: failures === 0 && errors === 0,
    });
  }
  return results;
}

/**
 * Lazily computes a whole-tree fallback verdict key for untraceable files (e.g. tests
 * that spawn subprocesses or call fetch), reusing proctor's v3 git working-tree key.
 */
export function makeWholeTreeKeyFactory({
  inv,
  cwd,
  place,
  tier,
  env,
}: {
  inv: Invocation;
  cwd: string;
  place: GitPlace;
  tier: GateTier;
  env: NodeJS.ProcessEnv;
}): (relFile: string) => Promise<VerdictKey | undefined> {
  let pending: Promise<VerdictKey | undefined> | undefined;
  return async (relFile) => {
    if (!pending) pending = computeCasKey({ inv, cwd, place, tier, env });
    const base = await pending;
    if (!base) return undefined;
    return verdictKeyOf(createHash("sha256").update(`proctor-rts-untraceable:v1\n${base}\n${relFile}`));
  };
}

/** Each repo's per-file test durations (ms): `{ [repoId]: { [file]: ms } }`. */
const FileTimings = v.record(v.string(), v.record(v.string(), v.number()));
const timingsFile = (home: string) => path.join(home, "file-timings.json");

export function loadFileTimings(home: string, repoId: string): Record<string, number> {
  return readJson(timingsFile(home), FileTimings)?.[repoId] ?? {};
}

export function saveFileTimings(home: string, repoId: string, updates: Record<string, number>): void {
  if (Object.keys(updates).length === 0) return;
  try {
    updateJson(timingsFile(home), FileTimings, (data = {}) => {
      const repoMap = data[repoId] ?? {};
      for (const [rel, ms] of Object.entries(updates)) {
        if (!Number.isFinite(ms) || ms < 0) continue;
        const prev = repoMap[rel];
        // Exponential moving average keeps estimates responsive without single-run noise.
        repoMap[rel] = prev === undefined ? Math.round(ms) : Math.round(prev * 0.6 + ms * 0.4);
      }
      return { ...data, [repoId]: repoMap };
    });
  } catch {
    // Best-effort timing persistence.
  }
}

export function rtsStats(casDir: string): { verdictCount: number; traceCount: number; totalBytes: number } {
  const countDir = (sub: string): { count: number; bytes: number } => {
    const dir = path.join(casDir, sub);
    if (!existsSync(dir)) return { count: 0, bytes: 0 };
    let count = 0;
    let bytes = 0;
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        try {
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".json")) {
            count++;
            bytes += statSync(full).size;
          }
        } catch {
          // Concurrent removal.
        }
      }
    };
    walk(dir);
    return { count, bytes };
  };
  const verdicts = countDir("rts-verdicts");
  const traces = countDir("rts-traces");
  return {
    verdictCount: verdicts.count,
    traceCount: traces.count,
    totalBytes: verdicts.bytes + traces.bytes,
  };
}
