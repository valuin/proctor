// Ekstazi-style per-file regression test selection (RTS) and verdict store for
// `bun test` / `bun run test*`.
//
// Each test file's verdict is keyed on the SHA-256 of its traced read-set
// (loaded modules, read files, negative lookups, listed directory entries)
// plus base config/lockfile/node_modules/env/runtime context. Untraceable files
// (subprocess, fetch, in-worktree writes, external reads) automatically fall
// back to the full git working-tree hash so soundness is never compromised.
//
// Plain JS (Node + Bun compatible); types live in rts.d.ts.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { casModeOf, computeCasKey, envForKey, runIsLive } from "./cas.js";

const execFileAsync = promisify(execFile);

/** @type {Map<string, string>} */
const versionCache = new Map();

/** @param {string} target @param {string | Buffer} data */
function atomicWrite(target, data) {
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, target);
}

/** @param {string} s */
const shortHash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 24);

/** @type {import("./rts.d.ts").rtsModeOf} */
export function rtsModeOf(env = process.env) {
  if (env.PROCTOR_RTS === "off" || env.PROCTOR_RTS === "0") return "off";
  const casMode = casModeOf(env);
  if (casMode === "off") return "off";
  return "on";
}

/**
 * Per-run memoized file SHA-256 and directory-listing cache so shared modules
 * (e.g. schema.ts, money.ts) are read and hashed at most once across 60+ files.
 */
export class FileHasher {
  /** @param {string} worktree */
  constructor(worktree) {
    this.worktree = realpathSync(worktree);
    /** @type {Map<string, string | null>} */
    this.fileHashes = new Map();
    /** @type {Map<string, number | null>} */
    this.fileMtimes = new Map();
    /** @type {Map<string, string | null>} */
    this.dirHashes = new Map();
  }

  /** @param {string} rel @returns {string | null} */
  hashFile(rel) {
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

  /** @param {string} rel @returns {boolean} */
  exists(rel) {
    const full = path.join(this.worktree, rel);
    return statSync(full, { throwIfNoEntry: false }) !== undefined;
  }

  /** @param {string} rel @returns {number | null} */
  mtimeMs(rel) {
    if (this.fileMtimes.has(rel)) return this.fileMtimes.get(rel) ?? null;
    const st = statSync(path.join(this.worktree, rel), { throwIfNoEntry: false });
    const ms = st ? st.mtimeMs : null;
    this.fileMtimes.set(rel, ms);
    return ms;
  }

  /** @param {string} rel @returns {string | null} */
  hashDir(rel) {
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

/** @param {string} bin */
async function runtimeVersion(bin) {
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

/** @param {string} full */
const statStamp = (full) => {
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
 * @param {string} worktree
 * @param {FileHasher} hasher
 */
function configAndDepsFingerprint(worktree, hasher) {
  /** @type {string[]} */
  const parts = [];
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
    let children;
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

/** @type {import("./rts.d.ts").computeBaseContextHash} */
export async function computeBaseContextHash({ worktree, cwd, bunBin, keyFlags, runner, env = process.env, hasher }) {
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
 * @param {import("./bun-test.d.ts").TestRunner} runner
 * @param {string} worktree
 * @param {string} cwd
 * @param {FileHasher} hasher
 */
function runnerFingerprint(runner, worktree, cwd, hasher) {
  const h = createHash("sha256");
  h.update(`cmd:${JSON.stringify(runner.command)}\n`);
  const files = new Set();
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
 * @param {{
 *   baseContextHash: string,
 *   trace: import("./rts.d.ts").FileTrace,
 *   hasher: FileHasher,
 * }} args
 */
export function computeTraceVerdictKey({ baseContextHash, trace, hasher }) {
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
  for (const rel of trace.dirs) {
    const digest = hasher.hashDir(rel);
    if (!digest) return undefined;
    h.update(`d:${rel}:${digest}\n`);
  }
  return h.digest("hex").slice(0, 32);
}

/**
 * @param {string} casDir
 * @param {string} repoId
 * @param {string} relFile
 */
function tracePath(casDir, repoId, relFile) {
  return path.join(casDir, "rts-traces", shortHash(repoId), `${shortHash(relFile)}.json`);
}

/** @param {string} casDir @param {string} verdictKey */
function verdictPath(casDir, verdictKey) {
  return path.join(casDir, "rts-verdicts", `${verdictKey}.json`);
}

/** @param {string} casDir @param {string} verdictKey */
function claimPath(casDir, verdictKey) {
  return path.join(casDir, "rts-claims", `${verdictKey}.running`);
}

/** @type {import("./rts.d.ts").readFileTrace} */
export function readFileTrace(casDir, repoId, relFile) {
  try {
    const raw = JSON.parse(readFileSync(tracePath(casDir, repoId, relFile), "utf8"));
    if (raw?.v !== 1 || raw.file !== relFile) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/** @type {import("./rts.d.ts").writeFileTrace} */
export function writeFileTrace(casDir, repoId, trace) {
  try {
    const target = tracePath(casDir, repoId, trace.file);
    mkdirSync(path.dirname(target), { recursive: true });
    atomicWrite(target, JSON.stringify(trace));
    return true;
  } catch {
    return false;
  }
}

/** @type {import("./rts.d.ts").readFileVerdict} */
export function readFileVerdict(casDir, verdictKey) {
  try {
    const raw = JSON.parse(readFileSync(verdictPath(casDir, verdictKey), "utf8"));
    if (raw?.v !== 1 || raw.exit !== 0) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/** @type {import("./rts.d.ts").writeFileVerdict} */
export function writeFileVerdict(casDir, verdictKey, verdict) {
  if (verdict.exit !== 0) return false;
  try {
    const target = verdictPath(casDir, verdictKey);
    mkdirSync(path.dirname(target), { recursive: true });
    atomicWrite(target, JSON.stringify({ v: 1, key: verdictKey, ...verdict, at: verdict.at ?? new Date().toISOString() }));
    return true;
  } catch {
    return false;
  }
}

/** @type {import("./rts.d.ts").dropFileVerdict} */
export function dropFileVerdict(casDir, verdictKey) {
  rmSync(verdictPath(casDir, verdictKey), { force: true });
}

/** @type {import("./rts.d.ts").claimFileKey} */
export function claimFileKey(casDir, verdictKey) {
  const file = claimPath(casDir, verdictKey);
  mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return { leader: true };
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (runIsLive(holder)) return { leader: false, holder };
      rmSync(file, { force: true });
    }
  }
  return { leader: false, holder: 0 };
}

/** @type {import("./rts.d.ts").releaseFileKey} */
export function releaseFileKey(casDir, verdictKey) {
  const file = claimPath(casDir, verdictKey);
  try {
    if (Number(readFileSync(file, "utf8")) === process.pid) rmSync(file, { force: true });
  } catch {
    // Already released.
  }
}

/**
 * Checks whether any file in `trace.files` was modified during or right around the test run,
 * preventing a mid-run edit from poisoning the verdict cache.
 * @param {import("./rts.d.ts").FileTrace} trace
 * @param {FileHasher} preHasher
 * @param {FileHasher} postHasher
 * @param {number} runStartedMs
 */
export function traceStableAcrossRun(trace, preHasher, postHasher, runStartedMs) {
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
 * @param {string} xmlText
 * @returns {Map<string, import("./rts.d.ts").JunitFileResult>}
 */
export function parseJunitReport(xmlText) {
  /** @type {Map<string, import("./rts.d.ts").JunitFileResult>} */
  const results = new Map();
  // Match top-level file testsuites (they have `file="..."` and NO `line="..."` attribute,
  // whereas nested describe blocks include `line="..."`).
  const re = /<testsuite\s+([^>]+)>/g;
  let match;
  while ((match = re.exec(xmlText)) !== null) {
    const attrs = match[1] ?? "";
    if (/\bline="/.test(attrs)) continue;
    const attr = (name) => {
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
 * @param {{ argv: string[], cwd: string, place: import("./runs.d.ts").GitPlace, tier: import("./cas.d.ts").GateTier, env: NodeJS.ProcessEnv }} args
 */
export function makeWholeTreeKeyFactory({ argv, cwd, place, tier, env }) {
  /** @type {Promise<string | undefined> | undefined} */
  let pending;
  return async (/** @type {string} */ relFile) => {
    if (!pending) pending = computeCasKey({ argv, cwd, place, tier, env });
    const base = await pending;
    if (!base) return undefined;
    return createHash("sha256").update(`proctor-rts-untraceable:v1\n${base}\n${relFile}`).digest("hex").slice(0, 32);
  };
}

/** @param {string} home @param {string} repoId @returns {Record<string, number>} */
export function loadFileTimings(home, repoId) {
  try {
    const data = JSON.parse(readFileSync(path.join(home, "file-timings.json"), "utf8"));
    return data?.[repoId] ?? {};
  } catch {
    return {};
  }
}

/** @param {string} home @param {string} repoId @param {Record<string, number>} updates */
export function saveFileTimings(home, repoId, updates) {
  if (Object.keys(updates).length === 0) return;
  const file = path.join(home, "file-timings.json");
  try {
    let data = {};
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      data = {};
    }
    const repoMap = data[repoId] ?? {};
    for (const [rel, ms] of Object.entries(updates)) {
      if (!Number.isFinite(ms) || ms < 0) continue;
      const prev = repoMap[rel];
      // Exponential moving average keeps estimates responsive without single-run noise.
      repoMap[rel] = prev === undefined ? Math.round(ms) : Math.round(prev * 0.6 + ms * 0.4);
    }
    data[repoId] = repoMap;
    mkdirSync(home, { recursive: true });
    atomicWrite(file, JSON.stringify(data));
  } catch {
    // Best-effort timing persistence.
  }
}

/** @param {string} casDir */
export function rtsStats(casDir) {
  const countDir = (sub) => {
    const dir = path.join(casDir, sub);
    if (!existsSync(dir)) return { count: 0, bytes: 0 };
    let count = 0;
    let bytes = 0;
    const walk = (d) => {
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
