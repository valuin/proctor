// Ekstazi-style per-file regression test selection (RTS) and verdict store for `bun test` / `bun run test*`.
import { createHash } from "node:crypto";
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import type { TestRunner } from "./bun-test.ts";
import { computeCasKey, envForKey, VerdictKey, verdictKeyOf } from "./cas.ts";
import type { GateTier } from "./config.ts";
import { collectStaticNamedExports, decomposeExportHashes, isExternalImport } from "./export-hash.ts";
import { isTsModule, LOCKFILES, runtimeVersionOf, sha256File, StatCache } from "./hash.ts";
import type { Invocation } from "./invocation.ts";
import type { GitPlace } from "./runs.ts";
import { readJson, updateJson, writeAtomic } from "./store.ts";

export const FileTrace = v.object({
  v: v.literal(1),
  file: v.string(),
  files: v.array(v.string()),
  fsFiles: v.optional(v.array(v.string())),
  missing: v.array(v.string()),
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
  file: string; tests: number; assertions: number; failures: number; errors: number; skipped: number; ms: number; passed: boolean;
};

export const shortHash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** Per-run memoized file SHA-256 and directory-listing cache backed by persistent `StatCache`. */
export class FileHasher {
  worktree: string;
  fileHashes = new Map<string, string | null>();
  semHashes = new Map<string, string | null>();
  fileMtimes = new Map<string, number | null>();
  dirHashes = new Map<string, string | null>();
  private textCache = new Map<string, string | undefined>();
  private externalCache = new Map<string, boolean>();
  private exportMapCache = new Map<string, Map<string, string> | null>();
  private statCache: StatCache;

  constructor(worktree: string, env: NodeJS.ProcessEnv = process.env) {
    this.worktree = realpathSync(worktree);
    this.statCache = new StatCache(this.worktree, env);
  }

  readText(rel: string): string | undefined {
    if (this.textCache.has(rel)) return this.textCache.get(rel);
    let txt: string | undefined;
    try {
      txt = readFileSync(path.join(this.worktree, rel), "utf8");
    } catch {
      txt = undefined;
    }
    this.textCache.set(rel, txt);
    return txt;
  }

  isExternal(importerDir: string, spec: string): boolean {
    const key = `${importerDir}\0${spec}`;
    let external = this.externalCache.get(key);
    if (external === undefined) this.externalCache.set(key, (external = isExternalImport(this.worktree, importerDir, spec)));
    return external;
  }

  hashExportSubset(rel: string, usedExports: string[]): string | null {
    // Ensure raw hash is recorded for `traceStableAcrossRun`.
    if (!this.hashFile(rel)) return null;
    let map = this.exportMapCache.get(rel);
    if (map === undefined) {
      const src = this.readText(rel);
      map = src !== undefined ? (decomposeExportHashes(rel, src) ?? null) : null;
      this.exportMapCache.set(rel, map);
    }
    if (!map) return null;
    const h = createHash("sha256");
    h.update("proctor-exp-subset:v1\n");
    for (const sym of usedExports) {
      const digest = map.get(sym);
      if (!digest) return null;
      h.update(`${sym}:${digest}\n`);
    }
    return `ex:${h.digest("hex")}`;
  }

  hashFile(rel: string): string | null {
    if (this.fileHashes.has(rel)) return this.fileHashes.get(rel) ?? null;
    const hashed = this.statCache.hashFile(rel);
    if (!hashed?.sha256) {
      this.fileHashes.set(rel, null);
      this.fileMtimes.set(rel, null);
      return null;
    }
    this.fileHashes.set(rel, hashed.sha256);
    this.fileMtimes.set(rel, hashed.mtimeMs);
    if (hashed.semHash) this.semHashes.set(rel, hashed.semHash);
    return hashed.sha256;
  }

  hashSemantic(rel: string): string | null {
    if (this.semHashes.has(rel)) return this.semHashes.get(rel) ?? null;
    const hashed = this.statCache.hashFile(rel, { needSemantic: true });
    if (!hashed?.sha256) {
      this.fileHashes.set(rel, null);
      this.semHashes.set(rel, null);
      this.fileMtimes.set(rel, null);
      return null;
    }
    this.fileHashes.set(rel, hashed.sha256);
    this.fileMtimes.set(rel, hashed.mtimeMs);
    const digest = hashed.semHash || hashed.sha256;
    this.semHashes.set(rel, digest);
    return digest;
  }

  save(): void { this.statCache.save(); }
  exists(rel: string): boolean { return statSync(path.join(this.worktree, rel), { throwIfNoEntry: false }) !== undefined; }

  mtimeMs(rel: string): number | null {
    if (this.fileMtimes.has(rel)) return this.fileMtimes.get(rel) ?? null;
    const ms = statSync(path.join(this.worktree, rel), { throwIfNoEntry: false })?.mtimeMs ?? null;
    this.fileMtimes.set(rel, ms);
    return ms;
  }

  hashDir(rel: string): string | null {
    if (this.dirHashes.has(rel)) return this.dirHashes.get(rel) ?? null;
    try {
      const entries = readdirSync(rel === "." ? this.worktree : path.join(this.worktree, rel)).sort();
      const digest = createHash("sha256").update(entries.join("\0")).digest("hex");
      this.dirHashes.set(rel, digest);
      return digest;
    } catch {
      this.dirHashes.set(rel, null);
      return null;
    }
  }
}

const statStamp = (full: string): string => {
  try { const st = statSync(full); return `${st.size}:${st.mtimeMs}`; } catch { return "-"; }
};

/** The `.env` files in a folder. Bun reads them itself, so no trace names them, and which ones depends on NODE_ENV. */
function envFilesIn(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => /^\.env(?:\.|$)/.test(name)); } catch { return []; }
}

function configAndDepsFingerprint(worktree: string, relCwd: string, hasher: FileHasher): string {
  const parts: string[] = [];
  let hasLockfile = false;
  for (const rel of LOCKFILES) {
    const h = hasher.hashFile(rel);
    if (h) { parts.push(`lock:${rel}:${h}`); hasLockfile = true; }
  }
  for (const dir of new Set([".", relCwd])) {
    for (const name of ["package.json", "bunfig.toml", "tsconfig.json", ...envFilesIn(path.join(worktree, dir))]) {
      const rel = path.posix.join(dir, name);
      const h = hasher.hashFile(rel);
      if (h) parts.push(`cfg:${rel}:${h}`);
    }
  }
  const nmMarkers = [".bun", ".modules.yaml", ".package-lock.json"];
  parts.push(
    hasLockfile
      ? `nm-present:${existsSync(path.join(worktree, "node_modules")) ? "1" : "0"}`
      : `nm:.:${nmMarkers.map((m) => statStamp(path.join(worktree, "node_modules", m))).join(":")}`,
  );
  for (const parent of ["apps", "packages"]) {
    const dir = path.join(worktree, parent);
    let children: import("node:fs").Dirent[];
    try { children = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith(".")) continue;
      for (const cfg of ["package.json", "tsconfig.json", "bunfig.toml"]) {
        const rel = `${parent}/${child.name}/${cfg}`;
        const h = hasher.hashFile(rel);
        if (h) parts.push(`cfg:${rel}:${h}`);
      }
      if (!hasLockfile) {
        const wsNm = path.join(dir, child.name, "node_modules");
        if (existsSync(wsNm)) parts.push(`nm:${parent}/${child.name}:${nmMarkers.map((m) => statStamp(path.join(wsNm, m))).join(":")}`);
      }
    }
  }
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
}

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

export async function computeBaseContextHash({
  worktree, cwd, bunBin, keyFlags, runner, env = process.env, hasher,
}: {
  worktree: string; cwd: string; bunBin: string; keyFlags: string[]; runner?: TestRunner; env?: NodeJS.ProcessEnv; hasher: FileHasher;
}): Promise<string> {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = path.relative(realWorktree, realCwd).split(path.sep).join("/") || ".";
  const runtime = await runtimeVersionOf(bunBin, { env });
  const cfgHash = configAndDepsFingerprint(realWorktree, relCwd, hasher);
  const h = createHash("sha256");
  h.update(`proctor-rts-ctx:v2\nruntime:${runtime}\ncwd:${relCwd}\nflags:${JSON.stringify(keyFlags)}\ncfg:${cfgHash}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  // Bun reads the files these flags name itself, so no trace has them.
  for (const flag of keyFlags) {
    const named = flag.match(/^--(?:env-file|tsconfig-override)=(.+)$/)?.[1];
    for (const file of named?.split(",") ?? []) h.update(`flagfile:${file}:${sha256File(path.resolve(realCwd, file)) ?? "-"}\n`);
  }
  if (runner) h.update(`runner:${runnerFingerprint(runner, realWorktree, realCwd, hasher)}\n`);
  return h.digest("hex");
}

export function computeTraceVerdictKey({ baseContextHash, trace, hasher, semantic = false }: {
  baseContextHash: string; trace: FileTrace; hasher: FileHasher; semantic?: boolean;
}): VerdictKey | undefined {
  if (trace.untraceable) return undefined;
  const h = createHash("sha256");
  h.update(`proctor-rts-verdict:v1\nctx:${baseContextHash}\nfile:${trace.file}\n`);
  const fsSet = semantic && trace.fsFiles ? new Set(trace.fsFiles) : undefined;
  const usedExports = fsSet
    ? collectStaticNamedExports(trace.file, trace.files, fsSet, (r) => hasher.readText(r), (dir, spec) => hasher.isExternal(dir, spec))
    : undefined;
  for (const rel of trace.files) {
    const syms = usedExports?.get(rel);
    if (syms && syms.length > 0) {
      const expDigest = hasher.hashExportSubset(rel, syms);
      if (expDigest) {
        h.update(`e:${rel}:${expDigest}\n`);
        continue;
      }
    }
    const useSem = fsSet !== undefined && !fsSet.has(rel) && isTsModule(rel);
    const digest = useSem ? hasher.hashSemantic(rel) : hasher.hashFile(rel);
    if (!digest) return undefined;
    h.update(`${useSem ? "s" : "f"}:${rel}:${digest}\n`);
  }
  for (const rel of trace.missing) { if (hasher.exists(rel)) return undefined; h.update(`m:${rel}\n`); }
  for (const abs of trace.absent) { if (existsSync(abs)) return undefined; h.update(`x:${abs}\n`); }
  for (const rel of trace.dirs) {
    const digest = hasher.hashDir(rel);
    if (!digest) return undefined;
    h.update(`d:${rel}:${digest}\n`);
  }
  return verdictKeyOf(h);
}

const tracePath = (casDir: string, repoId: string, relFile: string, scope?: string) =>
  path.join(casDir, "rts-traces", shortHash(repoId), `${shortHash(scope ? `${scope}\0${relFile}` : relFile)}.json`);
const verdictPath = (casDir: string, verdictKey: VerdictKey) => path.join(casDir, "rts-verdicts", `${verdictKey}.json`);
export const fileClaimFile = (casDir: string, verdictKey: VerdictKey): string => path.join(casDir, "rts-claims", `${verdictKey}.running`);

export function readFileTrace(casDir: string, repoId: string, relFile: string, scope?: string): FileTrace | undefined {
  const trace = readJson(tracePath(casDir, repoId, relFile, scope), FileTrace);
  return trace?.file === relFile ? trace : undefined;
}
export function writeFileTrace(casDir: string, repoId: string, trace: FileTrace, scope?: string): void {
  writeAtomic(tracePath(casDir, repoId, trace.file, scope), JSON.stringify(trace));
}

/** Merges traces collected across concurrent intra-file shards into one sound file trace. */
export function mergeFileTraces(file: string, traces: FileTrace[]): FileTrace {
  const files = new Set<string>();
  const fsFiles = new Set<string>();
  const missing = new Set<string>();
  const absent = new Set<string>();
  const dirs = new Set<string>();
  let untraceable: string | null = null;
  for (const t of traces) {
    if (t.untraceable && !untraceable) untraceable = t.untraceable;
    for (const f of t.files) files.add(f);
    for (const f of t.fsFiles ?? []) fsFiles.add(f);
    for (const m of t.missing) missing.add(m);
    for (const a of t.absent) absent.add(a);
    for (const d of t.dirs) dirs.add(d);
  }
  for (const f of files) missing.delete(f);
  return {
    v: 1,
    file,
    files: [...files].sort(),
    fsFiles: [...fsFiles].sort(),
    missing: [...missing].sort(),
    absent: [...absent].sort(),
    dirs: [...dirs].sort(),
    untraceable,
  };
}
export const readFileVerdict = (casDir: string, verdictKey: VerdictKey): FileVerdict | undefined => readJson(verdictPath(casDir, verdictKey), FileVerdict);
export function writeFileVerdict(casDir: string, verdictKey: VerdictKey, verdict: Omit<FileVerdict, "v" | "key" | "at">): void {
  writeAtomic(verdictPath(casDir, verdictKey), JSON.stringify({ v: 1, key: verdictKey, ...verdict, at: new Date().toISOString() }));
}
export const dropFileVerdict = (casDir: string, verdictKey: VerdictKey): void => rmSync(verdictPath(casDir, verdictKey), { force: true });

export function traceStableAcrossRun(trace: FileTrace, preHasher: FileHasher, postHasher: FileHasher, runStartedMs: number): boolean {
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
    if (!postDir || (preHasher.dirHashes.has(rel) && preHasher.dirHashes.get(rel) !== postDir)) return false;
  }
  return true;
}

export function parseJunitReport(xmlText: string): Map<string, JunitFileResult> {
  const results = new Map<string, JunitFileResult>();
  const re = /<testsuite\s+([^>]+)>/g;
  for (let match = re.exec(xmlText); match !== null; match = re.exec(xmlText)) {
    const attrs = match[1] ?? "";
    if (/\bline="/.test(attrs)) continue;
    const attr = (name: string) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
    const file = attr("file") ?? attr("name");
    if (!file) continue;
    const normalized = file.replace(/\\/g, "/");
    const failures = Number(attr("failures") ?? 0);
    const errors = Number(attr("errors") ?? 0);
    results.set(normalized, {
      file: normalized,
      tests: Number(attr("tests") ?? 0),
      assertions: Number(attr("assertions") ?? 0),
      failures,
      errors,
      skipped: Number(attr("skipped") ?? 0),
      ms: Math.round(Number(attr("time") ?? 0) * 1000),
      passed: failures === 0 && errors === 0,
    });
  }
  return results;
}

export function makeWholeTreeKeyFactory({ inv, cwd, place, tier, env }: {
  inv: Invocation; cwd: string; place: GitPlace; tier: GateTier; env: NodeJS.ProcessEnv;
}): (relFile: string) => Promise<VerdictKey | undefined> {
  let pending: Promise<VerdictKey | undefined> | undefined;
  return async (relFile) => {
    pending ??= computeCasKey({ inv, cwd, place, tier, env });
    const base = await pending;
    return base ? verdictKeyOf(createHash("sha256").update(`proctor-rts-untraceable:v1\n${base}\n${relFile}`)) : undefined;
  };
}

const FileTimings = v.record(v.string(), v.record(v.string(), v.number()));
const timingsFile = (home: string) => path.join(home, "file-timings.json");
export const loadFileTimings = (home: string, repoId: string): Record<string, number> => readJson(timingsFile(home), FileTimings)?.[repoId] ?? {};

const LastFailed = v.record(v.string(), v.array(v.string()));
const lastFailedFile = (home: string) => path.join(home, "last-failed.json");
export const loadLastFailed = (home: string, repoId: string): string[] => readJson(lastFailedFile(home), LastFailed)?.[repoId] ?? [];

export function saveLastFailed(home: string, repoId: string, { passed, failed }: { passed: string[]; failed: string[] }): void {
  if (passed.length === 0 && failed.length === 0) return;
  try {
    updateJson(lastFailedFile(home), LastFailed, (data = {}) => {
      const prev = new Set(data[repoId] ?? []);
      for (const f of passed) prev.delete(f);
      for (const f of failed) prev.add(f);
      if (prev.size === 0) {
        if (!(repoId in data)) return data;
        const { [repoId]: _, ...rest } = data;
        return rest;
      }
      return { ...data, [repoId]: [...prev].sort() };
    });
  } catch { /* best effort */ }
}

export function saveFileTimings(home: string, repoId: string, updates: Record<string, number>): void {
  if (Object.keys(updates).length === 0) return;
  try {
    updateJson(timingsFile(home), FileTimings, (data = {}) => {
      const repoMap = data[repoId] ?? {};
      for (const [rel, ms] of Object.entries(updates)) {
        if (!Number.isFinite(ms) || ms < 0) continue;
        const prev = repoMap[rel];
        repoMap[rel] = prev === undefined ? Math.round(ms) : Math.round(prev * 0.6 + ms * 0.4);
      }
      return { ...data, [repoId]: repoMap };
    });
  } catch { /* best effort */ }
}

export function rtsStats(casDir: string): { verdictCount: number; traceCount: number; totalBytes: number } {
  const countDir = (sub: string) => {
    const dir = path.join(casDir, sub);
    if (!existsSync(dir)) return { count: 0, bytes: 0 };
    let count = 0, bytes = 0;
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        try {
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".json")) { count++; bytes += statSync(full).size; }
        } catch { /* concurrent removal */ }
      }
    };
    walk(dir);
    return { count, bytes };
  };
  const verdicts = countDir("rts-verdicts"), traces = countDir("rts-traces");
  return { verdictCount: verdicts.count, traceCount: traces.count, totalBytes: verdicts.bytes + traces.bytes };
}
