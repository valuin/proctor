// Unified git, content-hashing, ignored-input, and runtime-version engine.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { promisify } from "node:util";

import * as v from "valibot";

import { proctorHome } from "./config.ts";
import { readJson, writeAtomic } from "./store.ts";

const execFileAsync = promisify(execFile);

export const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;
const IGNORED_NOISE = /(^|\/)(\.DS_Store|\.eslintcache|[^/]*\.tsbuildinfo|[^/]*\.log|[^/]*\.sw[po])$/;
const CACHE_DIRS = new Set(["coverage", "_", "tmp", "playwright-report", "test-results"]);
export const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "coverage", "out", ".output", ".next",
  ".nuxt", ".svelte-kit", ".turbo", ".cache", ".tanstack", ".vite", ".afk", ".vercel",
  "test-results", "playwright-report",
]);

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
  const run = execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000, ...(env && { env }) });
  if (input !== undefined) run.child.stdin?.end(input);
  return (await run).stdout;
}

/** The entries of `git status --porcelain=v1 -z`; `from` is a rename's or copy's old path. */
export function porcelainEntries(status: string): { path: string; from: string | undefined }[] {
  const tokens = status.split("\0");
  const entries: { path: string; from: string | undefined }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    // For renames/copies (`R` or `C`), the next NUL-delimited token is the old path.
    entries.push({ path: entry.slice(3), from: /[RC]/.test(entry.slice(0, 2)) ? tokens[++i] : undefined });
  }
  return entries;
}

/** Walks up from `cwd` to locate `.git` directly (~0.05 ms, zero subprocesses). */
export function findGitDirs(cwd: string): { worktree: string; gitDir: string; commonDir: string } | undefined {
  try {
    let dir = realpathSync(cwd);
    for (;;) {
      if (path.basename(dir) === ".git") return undefined;
      const dotGit = path.join(dir, ".git");
      const st = lstatSync(dotGit, { throwIfNoEntry: false });
      if (st?.isDirectory()) return { worktree: dir, gitDir: dotGit, commonDir: dotGit };
      if (st?.isFile()) {
        const line = readFileSync(dotGit, "utf8").trim();
        if (line.startsWith("gitdir:")) {
          const gitDir = realpathSync(path.resolve(dir, line.slice(7).trim()));
          const cdFile = path.join(gitDir, "commondir");
          const commonDir = existsSync(cdFile) ? realpathSync(path.resolve(gitDir, readFileSync(cdFile, "utf8").trim())) : gitDir;
          return { worktree: dir, gitDir, commonDir };
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

/** Resolves HEAD commit SHA directly from `.git/HEAD` + refs/packed-refs in ~0.05 ms (zero subprocesses). */
export function readHeadDirect(worktree: string, gitDir?: string, commonDir?: string): string | undefined {
  const dirs = gitDir ? { gitDir, commonDir: commonDir ?? gitDir } : findGitDirs(worktree);
  if (!dirs) return undefined;
  let headText: string;
  try {
    headText = readFileSync(path.join(dirs.gitDir, "HEAD"), "utf8").trim();
  } catch {
    return undefined;
  }
  if (/^[0-9a-f]{40,64}$/i.test(headText)) return headText;
  if (!headText.startsWith("ref:")) return undefined;
  return readRef(headText.slice(4).trim(), dirs);
}

/** The commit `ref` (its full name) is at, following a ref that names another, without a subprocess. */
export function readRef(ref: string, dirs: { gitDir: string; commonDir: string }): string | undefined {
  for (const base of dirs.gitDir === dirs.commonDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]) {
    try {
      const sha = readFileSync(path.join(base, ref), "utf8").trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
      if (sha.startsWith("ref: ") && sha.slice(5) !== ref) return readRef(sha.slice(5), dirs);
    } catch {
      // Try packed-refs next.
    }
  }
  try {
    const suffix = ` ${ref}`;
    for (const line of readFileSync(path.join(dirs.commonDir, "packed-refs"), "utf8").split("\n")) {
      if (line.endsWith(suffix) && !line.startsWith("#") && !line.startsWith("^")) {
        const sha = line.slice(0, line.length - suffix.length).trim();
        if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
      }
    }
  } catch {
    // No packed-refs.
  }
  return undefined;
}

const TS_MODULE_RE = /\.(?:[cm]?ts|tsx)$/i;
const DTS_RE = /\.d\.[cm]?ts$/i;
export const isTsModule = (rel: string): boolean => TS_MODULE_RE.test(rel) && !DTS_RE.test(rel);

let bunTsTranspiler: { transformSync(code: string): string } | undefined;
let bunTsxTranspiler: { transformSync(code: string): string } | undefined;

/** Strips comments outside strings, templates and regex literals, keeping line breaks. */
export function stripComments(code: string): string {
  let out = "";
  const n = code.length;
  let i = 0;
  let prevNonWs = "";
  const regexPrev = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "\n"]);
  while (i < n) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let hadNl = false;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") hadNl = true;
        i++;
      }
      i += 2;
      out += hadNl ? "\n" : " ";
      continue;
    }
    // String or template literal (preserve verbatim; templates may contain `${}` comments, kept conservative)
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = code[i]!;
        out += c;
        i++;
        if (c === "\\" && i < n) { out += code[i]!; i++; continue; }
        if (c === q) break;
      }
      prevNonWs = q;
      continue;
    }
    // Regex literal heuristic
    if (ch === "/" && regexPrev.has(prevNonWs)) {
      out += ch;
      i++;
      let inClass = false;
      while (i < n) {
        const c = code[i]!;
        out += c;
        i++;
        if (c === "\\" && i < n) { out += code[i]!; i++; continue; }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        else if (c === "\n") break;
      }
      prevNonWs = "/";
      continue;
    }
    out += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\r") prevNonWs = ch;
    i++;
  }
  return out;
}

/**
 * Comment-free text with horizontal and blank-line whitespace collapsed (line breaks kept for ASI
 * safety). Used under Node when Bun's native transpiler is unavailable.
 */
function stripCommentsAndFormat(code: string): string {
  return stripComments(code)
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Strips TypeScript types, comments, and formatting into canonical JS text.
 * Returns "" for non-TS files or on parser fallback.
 */
export function stripToCanonicalJs(rel: string, src: string): string {
  if (!isTsModule(rel)) return "";
  const isTsx = rel.endsWith(".tsx") || rel.endsWith(".TSX");
  if (typeof Bun !== "undefined" && typeof Bun.Transpiler === "function") {
    try {
      if (isTsx) bunTsxTranspiler ??= new Bun.Transpiler({ loader: "tsx" });
      else bunTsTranspiler ??= new Bun.Transpiler({ loader: "ts" });
      return (isTsx ? bunTsxTranspiler : bunTsTranspiler)!.transformSync(src);
    } catch {
      return "";
    }
  }
  if (!isTsx && typeof nodeModule.stripTypeScriptTypes === "function") {
    try {
      return stripCommentsAndFormat(nodeModule.stripTypeScriptTypes(src, { mode: "strip" }));
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Computes a semantic hash of a TypeScript module by stripping types, comments, and formatting.
 * Returns "" for non-TS files or on any parser fallback so callers safely fall back to raw SHA-256.
 */
function semanticHashTs(rel: string, buf: Buffer): string {
  const js = stripToCanonicalJs(rel, buf.toString("utf8"));
  if (!js) return "";
  const prefix = typeof Bun !== "undefined" && typeof Bun.Transpiler === "function" ? "b1:" : "n1:";
  return `${prefix}${createHash("sha256").update(js).digest("hex")}`;
}

type StatEntry = { ino: number; size: number; mtimeMs: number; ctimeMs: number; sha256: string; blobSha1: string; semHash: string };

const MAX_STAT_CACHE_ENTRIES = 25_000;
const RACY_GUARD_MS = 1_000;

/**
 * Persistent per-worktree stat-indexed content hash cache keyed by `(ino, size, mtimeMs, ctimeMs)`
 * with Git's 1-second racy-stat guard (`mtimeMs < savedAtMs - 1000`).
 */
export class StatCache {
  readonly worktree: string;
  private readonly file: string;
  private readonly entries = new Map<string, StatEntry>();
  private readonly touched = new Set<string>();
  private savedAtMs = 0;
  private dirty = false;

  constructor(worktree: string, env: NodeJS.ProcessEnv = process.env) {
    this.worktree = realpathSync(worktree);
    this.file = path.join(proctorHome(env), "stat-cache", `${createHash("sha256").update(this.worktree).digest("hex").slice(0, 16)}.tsv`);
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return;
    }
    const nl = raw.indexOf("\n");
    if (nl < 0) return;
    const header = raw.slice(0, nl).split("\t");
    const saved = header[0] === "v3" ? Number(header[1]) : Number.NaN;
    if (!Number.isFinite(saved)) return;
    this.savedAtMs = saved;
    for (let pos = nl + 1; pos < raw.length; ) {
      let end = raw.indexOf("\n", pos);
      if (end < 0) end = raw.length;
      if (end > pos) {
        const p = raw.slice(pos, end).split("\t");
        if (p.length === 8) {
          const ino = Number(p[0]), size = Number(p[1]), mtimeMs = Number(p[2]), ctimeMs = Number(p[3]);
          if (Number.isFinite(ino) && Number.isFinite(size) && Number.isFinite(mtimeMs) && Number.isFinite(ctimeMs) && p[4] && p[7]) {
            this.entries.set(p[7], { ino, size, mtimeMs, ctimeMs, sha256: p[4], blobSha1: p[5] ?? "", semHash: p[6] ?? "" });
          }
        }
      }
      pos = end + 1;
    }
  }

  hashFile(rel: string, { needBlob = false, needSemantic = false, maxBytes }: { needBlob?: boolean; needSemantic?: boolean; maxBytes?: number } = {}): {
    size: number; mtimeMs: number; sha256?: string; blobSha1?: string; semHash?: string;
  } | null {
    const full = path.join(this.worktree, rel);
    let st: import("node:fs").Stats;
    try {
      st = statSync(full);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    if (maxBytes !== undefined && st.size > maxBytes) return { size: st.size, mtimeMs: st.mtimeMs };
    const wantSem = needSemantic && isTsModule(rel);
    const semPrefix = typeof Bun !== "undefined" ? "b1:" : "n1:";
    const canCache = !/[\t\n\r]/.test(rel);
    if (canCache) {
      this.touched.add(rel);
      const hit = this.entries.get(rel);
      if (
        hit && hit.ino === st.ino && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs &&
        st.mtimeMs < this.savedAtMs - RACY_GUARD_MS &&
        (!needBlob || hit.blobSha1.length === 40) &&
        (!wantSem || hit.semHash.startsWith(semPrefix))
      ) {
        return { size: st.size, mtimeMs: st.mtimeMs, sha256: hit.sha256, blobSha1: hit.blobSha1, semHash: hit.semHash };
      }
    }
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      return null;
    }
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const prev = canCache ? this.entries.get(rel) : undefined;
    const blobSha1 = needBlob
      ? createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex")
      : prev && prev.sha256 === sha256 ? prev.blobSha1 : "";
    const semHash = wantSem
      ? semanticHashTs(rel, buf)
      : prev && prev.sha256 === sha256 ? prev.semHash : "";
    if (canCache) {
      this.entries.set(rel, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sha256, blobSha1, semHash });
      this.dirty = true;
    }
    return { size: st.size, mtimeMs: st.mtimeMs, sha256, blobSha1, semHash };
  }

  stampIgnored(rel: string): string {
    const res = this.hashFile(rel, { maxBytes: 2 * 1024 * 1024 });
    return !res ? "-" : res.sha256 ? `${res.size}:${res.sha256.slice(0, 16)}` : `${res.size}:${res.mtimeMs}`;
  }

  save(): void {
    if (!this.dirty) return;
    const now = Date.now();
    const lines = [`v3\t${now}`];
    const prune = this.entries.size > MAX_STAT_CACHE_ENTRIES;
    for (const [rel, e] of this.entries) {
      if (prune && !this.touched.has(rel)) continue;
      lines.push(`${e.ino}\t${e.size}\t${e.mtimeMs}\t${e.ctimeMs}\t${e.sha256}\t${e.blobSha1}\t${e.semHash}\t${rel}`);
    }
    try {
      writeAtomic(this.file, `${lines.join("\n")}\n`);
      this.savedAtMs = now;
      this.dirty = false;
    } catch {
      // Best-effort cache persistence.
    }
  }
}

function contentOrStatStamp(file: string): string {
  try {
    const st = statSync(file);
    return st.isFile() && st.size <= 2 * 1024 * 1024
      ? `${st.size}:${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16)}`
      : `${st.size}:${st.mtimeMs}`;
  } catch {
    return "-";
  }
}

export function sha256File(file: string): string | undefined {
  try {
    const st = statSync(file);
    return st.isFile() ? createHash("sha256").update(readFileSync(file)).digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

const lsIgnored = async (worktree: string, args: string[]): Promise<string[]> =>
  (await git(worktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...args])).split("\0");

export async function ignoredInputs(
  worktree: string,
  { scopeDirs, topEntries }: { scopeDirs?: string[]; topEntries?: string[] } = {},
): Promise<{ files: string[]; installs: string[] }> {
  const files: string[] = [], installs: string[] = [], expand: string[] = [];
  const scopeArgs = scopeDirs?.length ? ["--", ...scopeDirs] : [];
  for (const rel of topEntries ?? (await lsIgnored(worktree, ["--directory", ...scopeArgs]))) {
    if (!rel || IGNORED_NOISE.test(rel)) continue;
    const parts = rel.replace(/\/$/, "").split("/");
    if (parts.slice(0, -1).includes("node_modules")) continue;
    if (!rel.endsWith("/")) { files.push(rel); continue; }
    const base = parts.at(-1) ?? "";
    if (base === "node_modules") installs.push(rel);
    else if (!base.startsWith(".") && !CACHE_DIRS.has(base) && !existsSync(path.join(worktree, rel, ".git"))) expand.push(rel);
  }
  if (expand.length > 0) {
    for (const rel of await lsIgnored(worktree, ["--", ...expand])) {
      if (!rel || rel.endsWith("/") || IGNORED_NOISE.test(rel)) continue;
      const segs = rel.split("/");
      if (segs.includes("node_modules") || segs.slice(0, -1).some((seg) => seg.startsWith("."))) continue;
      files.push(rel);
    }
  }
  return { files, installs };
}

export async function ignoredInputsHash(
  worktree: string,
  { scopeDirs, cache, topEntries }: { scopeDirs?: string[]; cache?: StatCache; topEntries?: string[] } = {},
): Promise<string> {
  const hasLockfile = LOCKFILES.some((f) => existsSync(path.join(worktree, f)));
  const { files, installs } = await ignoredInputs(worktree, { scopeDirs, topEntries });
  const stamps = files.map((rel) => `${rel}:${cache ? cache.stampIgnored(rel) : contentOrStatStamp(path.join(worktree, rel))}`);
  for (const rel of installs) {
    stamps.push(
      hasLockfile
        ? `${rel}:installed`
        : `${rel}:${["", ".bun", ".modules.yaml", ".package-lock.json"].map((m) => contentOrStatStamp(path.join(worktree, rel, m))).join(":")}`,
    );
  }
  return createHash("sha256").update(stamps.sort().join("\n")).digest("hex");
}

/** Computes `{ head, treeHash, ignoredHash }` without copying `.git/index` or writing git objects. */
export async function worktreeSnapshot(
  worktree: string,
  env: NodeJS.ProcessEnv = process.env,
  place?: { gitDir?: string; commonDir?: string },
): Promise<{ head: string; treeHash: string; ignoredHash: string }> {
  const directHead = readHeadDirect(worktree, place?.gitDir, place?.commonDir);
  const headPromise = directHead ? Promise.resolve(directHead) : git(worktree, ["rev-parse", "-q", "--verify", "HEAD"]).then((s) => s.trim()).catch(() => "");
  const diffPromise = git(worktree, ["diff-index", "--raw", "-z", "HEAD"]).catch(() => null);
  const untrackedPromise = git(worktree, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const ignoredTopPromise = lsIgnored(worktree, ["--directory"]);
  const cache = new StatCache(worktree, env);

  const [rawHead, diffOut, untrackedOut, ignoredTop] = await Promise.all([headPromise, diffPromise, untrackedPromise, ignoredTopPromise]);
  const hasHead = Boolean(rawHead && diffOut !== null);
  const head = hasHead ? rawHead : "-";
  const ignoredPromise = ignoredInputsHash(worktree, { cache, topEntries: ignoredTop });

  const deltas = new Map<string, string>();
  const isWin = process.platform === "win32";
  const record = (rel: string, oldMode?: string, oldSha?: string, newMode?: string): void => {
    const full = path.join(worktree, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) { if (oldMode && oldMode !== "000000") deltas.set(rel, "D"); return; }
    if (st.isSymbolicLink()) {
      const target = readlinkSync(full);
      if (oldMode === "120000" && oldSha) {
        const buf = Buffer.from(target, "utf8");
        if (createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex") === oldSha) return;
      }
      deltas.set(rel, `L:${target}`);
    } else if (st.isFile()) {
      const mode = isWin
        ? (newMode && newMode !== "000000" ? newMode : oldMode && oldMode !== "000000" ? oldMode : "100644")
        : (st.mode & 0o111 ? "100755" : "100644");
      const needBlob = Boolean(oldSha && oldMode === mode && oldMode !== "000000");
      const hashed = cache.hashFile(rel, { needBlob });
      if (!hashed?.sha256) { if (oldMode && oldMode !== "000000") deltas.set(rel, "D"); return; }
      if (needBlob && hashed.blobSha1 === oldSha) return;
      deltas.set(rel, `F:${mode}:${hashed.sha256}`);
    } else if (st.isDirectory()) {
      deltas.set(rel, `G:${oldSha ?? ""}:${newMode ?? ""}`);
    }
  };

  if (hasHead) {
    if (diffOut) {
      const parts = diffOut.split("\0");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        if (!parts[i] || !parts[i + 1]) continue;
        const cols = parts[i]!.slice(1).split(" ");
        record(parts[i + 1]!, cols[0], cols[2], cols[1]);
      }
    }
    for (const rel of untrackedOut.split("\0")) if (rel) record(rel);
  } else {
    for (const rel of (await git(worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0")) {
      if (rel) record(rel);
    }
  }

  const h = createHash("sha256");
  h.update(`proctor-tree:v2\nhead:${head}\n`);
  for (const rel of [...deltas.keys()].sort()) h.update(`${rel}\0${deltas.get(rel)}\n`);

  const ignoredHash = await ignoredPromise;
  cache.save();
  return { head, treeHash: h.digest("hex"), ignoredHash };
}

const RuntimeVersionStore = v.record(v.string(), v.object({ size: v.number(), mtimeMs: v.number(), version: v.string() }));
const memoryVersionCache = new Map<string, string>();
let diskVersionStore: v.InferOutput<typeof RuntimeVersionStore> | undefined;
let diskVersionFile: string | undefined;

function resolveExecutable(bin: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!bin) return undefined;
  const check = (cand: string) => {
    try {
      if (!statSync(cand).isFile()) return undefined;
      const real = realpathSync(cand);
      return real.includes(`${path.sep}shims${path.sep}`) ? undefined : real;
    } catch {
      return undefined;
    }
  };
  if (bin.includes("/") || bin.includes("\\")) return check(bin);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const hit = dir ? check(path.join(dir, bin)) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

export async function runtimeVersionOf(
  bin: string,
  { exe = path.basename(bin), extraArgs = [], cwd, env = process.env, timeout = 1_500 }: {
    exe?: string; extraArgs?: string[]; cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number;
  } = {},
): Promise<string> {
  if (exe === "node" && extraArgs.length === 0) return process.version;
  const memKey = `${bin}\0${extraArgs.join("\0")}`;
  const memHit = memoryVersionCache.get(memKey);
  if (memHit !== undefined) return memHit;

  const storePath = path.join(proctorHome(env), "runtime-versions.json");
  const resolved = extraArgs.length === 0 ? resolveExecutable(bin, env) : undefined;
  let statKey: { size: number; mtimeMs: number } | undefined;
  if (resolved) {
    try {
      const st = statSync(resolved);
      if (st.isFile()) statKey = { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      statKey = undefined;
    }
  }
  if (resolved && statKey) {
    if (diskVersionFile !== storePath) {
      diskVersionFile = storePath;
      diskVersionStore = readJson(storePath, RuntimeVersionStore) ?? {};
    }
    const hit = diskVersionStore?.[resolved];
    if (hit && hit.size === statKey.size && hit.mtimeMs === statKey.mtimeMs) {
      memoryVersionCache.set(memKey, hit.version);
      return hit.version;
    }
  }

  let ver = "";
  try {
    ver = (await execFileAsync(bin, [...extraArgs, "--version"], { cwd, encoding: "utf8", timeout })).stdout.trim().split("\n")[0] ?? "";
  } catch {
    ver = "unknown";
  }
  memoryVersionCache.set(memKey, ver);
  if (resolved && statKey && ver !== "unknown") {
    diskVersionStore ??= {};
    diskVersionStore[resolved] = { ...statKey, version: ver };
    try { writeAtomic(storePath, JSON.stringify(diskVersionStore)); } catch { /* best effort */ }
  }
  return ver;
}
