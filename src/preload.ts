// Bun --preload tracer for proctor per-file Ekstazi regression test selection.
//
// Captures every file, directory listing, and negative lookup a test file touches
// inside the git worktree (static/dynamic imports via require.cache, plus node:fs,
// node:fs/promises, Bun.file, and Bun.Glob). Marks a file `untraceable` if it
// spawns a subprocess, performs a fetch, writes into the worktree, or reads
// non-system files outside the worktree so proctor falls back to whole-tree keys.
import * as bunTestOrig from "bun:test";
import * as realCp from "node:child_process";
import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import * as realFsPromises from "node:fs/promises";
import { homedir, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const { afterAll, afterEach, mock } = bunTestOrig;
const traceDir = process.env.PROCTOR_TRACE_DIR;
const worktreeEnv = process.env.PROCTOR_WORKTREE;

// Optional intra-file sharding (`PROCTOR_FILE_SHARD=<i>/<N>`): executes every N-th test()
// block in this worker and marks the rest skipped so one slow file runs across N cores.
const fileShardMatch = process.env.PROCTOR_FILE_SHARD?.match(/^(\d+)\/(\d+)$/);
if (fileShardMatch) {
  const shardIdx = Number(fileShardMatch[1]);
  const shardCount = Number(fileShardMatch[2]);
  if (shardCount > 1 && shardIdx >= 0 && shardIdx < shardCount) {
    let testCounter = 0;
    const origTest = bunTestOrig.test;
    const shardedTest = Object.assign(
      function (this: unknown, ...args: unknown[]) {
        const mine = testCounter++ % shardCount === shardIdx;
        return mine ? Reflect.apply(origTest, this, args) : Reflect.apply(origTest.skip, this, args);
      },
      origTest,
    );
    mock.module("bun:test", () => ({ ...bunTestOrig, test: shardedTest, it: shardedTest }));
  }
}

type PgliteOptions = {
  dataDir?: string;
  loadDataDir?: Blob;
  fs?: unknown;
  extensions?: unknown;
  username?: unknown;
  database?: unknown;
  initialMemory?: unknown;
};
type PgliteArg = string | PgliteOptions | undefined;
type PgliteInner = {
  closed?: boolean;
  waitReady?: unknown;
  close(...args: unknown[]): Promise<unknown>;
  clone(...args: unknown[]): Promise<PgliteInner>;
  exec?(sql: string, ...args: unknown[]): Promise<unknown>;
  dumpDataDir?(compression?: string): Promise<Blob>;
};
type PgliteCtor = {
  new (...args: unknown[]): PgliteInner;
  create(...args: unknown[]): Promise<PgliteInner>;
};

if (traceDir && worktreeEnv) {
  // Snapshot all built-in module exports BEFORE mock.module mutates live bindings.
  const fsSnap = { ...realFs };
  const fspSnap = { ...realFsPromises };
  const cpSnap = { ...realCp };

  const origRealpathSync = fsSnap.realpathSync;
  const origStatSync = fsSnap.statSync;
  const origLstatSync = fsSnap.lstatSync;
  const origReadFileSync = fsSnap.readFileSync;
  const origWriteFileSync = fsSnap.writeFileSync;
  const origRenameSync = fsSnap.renameSync;
  const origMkdirSync = fsSnap.mkdirSync;

  const worktree = origRealpathSync(worktreeEnv);
  const worktreePrefix = worktree.endsWith(path.sep) ? worktree : `${worktree}${path.sep}`;
  // A linked git worktree's `.git` file points outside the worktree to `<main>/.git/worktrees/<id>`
  // and its `commondir`. Treat them like `.git/` in a primary checkout so reading git metadata does not
  // mark the test untraceable.
  const gitMetaPrefixes: string[] = [];
  try {
    const dotGit = path.join(worktree, ".git");
    if (origLstatSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
      const line = origReadFileSync(dotGit, "utf8").trim();
      if (line.startsWith("gitdir:")) {
        const gitDir = safeRealpath(path.resolve(worktree, line.slice(7).trim()));
        gitMetaPrefixes.push(gitDir.endsWith(path.sep) ? gitDir : `${gitDir}${path.sep}`);
        const cdFile = path.join(gitDir, "commondir");
        if (origStatSync(cdFile, { throwIfNoEntry: false })?.isFile()) {
          const commonDir = safeRealpath(path.resolve(gitDir, origReadFileSync(cdFile, "utf8").trim()));
          gitMetaPrefixes.push(commonDir.endsWith(path.sep) ? commonDir : `${commonDir}${path.sep}`);
        }
      }
    }
  } catch {
    // Primary checkout or unreadable .git.
  }
  const realTmp = safeRealpath(tmpdir());
  const home = homedir();
  const proctorHome = process.env.PROCTOR_HOME ? safeRealpath(process.env.PROCTOR_HOME) : "";
  const allowedExternalPrefixes = [
    realTmp, "/tmp", "/private/tmp", "/var", "/private/var", "/dev", "/System", "/usr", "/Library", "/etc", "/opt",
    path.join(home, ".bun"), path.join(home, ".cache"), path.join(home, "Library", "Caches"),
    ...(proctorHome ? [proctorHome] : []), safeRealpath(traceDir),
  ]
    // Reads are classified by real path, so /etc must also match as /private/etc on macOS.
    .flatMap((p) => [p, safeRealpath(p)])
    .map((p) => (p.endsWith(path.sep) ? p : `${p}${path.sep}`));

  function safeRealpath(p: string): string {
    try {
      return origRealpathSync(p);
    } catch {
      const parent = path.dirname(p);
      if (parent && parent !== p) {
        try {
          return path.join(origRealpathSync(parent), path.basename(p));
        } catch {
          return path.resolve(p);
        }
      }
      return path.resolve(p);
    }
  }

  function pathLikeToAbs(p: unknown): string | undefined {
    if (typeof p === "string") {
      if (p.startsWith("file://")) {
        try {
          return fileURLToPath(p);
        } catch {
          return undefined;
        }
      }
      return path.resolve(p);
    }
    if (p instanceof URL) {
      if (p.protocol !== "file:") return undefined;
      try {
        return fileURLToPath(p);
      } catch {
        return undefined;
      }
    }
    if (Buffer.isBuffer(p)) return path.resolve(p.toString("utf8"));
    return undefined;
  }

  function isAllowedExternal(abs: string): boolean {
    if (abs.includes(`${path.sep}node_modules${path.sep}`)) return true;
    const withSep = abs.endsWith(path.sep) ? abs : `${abs}${path.sep}`;
    return allowedExternalPrefixes.some((prefix) => withSep.startsWith(prefix));
  }

  const NM_SEG = `${path.sep}node_modules${path.sep}`;
  const BUN_NM_SEG = `${NM_SEG}.bun${path.sep}`;
  type Classified = { kind: "in"; rel: string } | { kind: "nm" } | { kind: "out"; abs: string };
  const classifyCache = new Map<string, Classified>();
  const seenReads = new Set<string>();
  const seenDirs = new Set<string>();

  function classify(abs: string): Classified {
    const cached = classifyCache.get(abs);
    if (cached) return cached;
    let result: Classified;
    if (abs.includes(BUN_NM_SEG)) {
      result = { kind: "nm" };
    } else {
      const resolved = safeRealpath(abs);
      if (resolved === worktree || resolved.startsWith(worktreePrefix)) {
        const rel = path.relative(worktree, resolved).split(path.sep).join("/");
        if (!rel || rel === ".") result = { kind: "in", rel: "." };
        else {
          const parts = rel.split("/");
          result = parts.includes("node_modules") || parts[0] === ".git" ? { kind: "nm" } : { kind: "in", rel };
        }
      } else {
        const withSep = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
        result = gitMetaPrefixes.some((p) => withSep.startsWith(p)) ? { kind: "nm" } : { kind: "out", abs: resolved };
      }
    }
    classifyCache.set(abs, result);
    return result;
  }

  const files = new Set<string>();
  const fsFiles = new Set<string>();
  const missing = new Set<string>();
  const dirs = new Set<string>();
  const absent = new Set<string>();
  const ephemeralRoots = new Set<string>();
  let untraceable: string | null = null;

  function markUntraceable(reason: string) {
    if (!untraceable) untraceable = reason;
  }

  /**
   * A path outside the worktree that does not exist, such as a walk up from a temp dir looking
   * for `.git` or a made-up fixture path, keys on staying absent. One that exists out there
   * can change without the worktree changing, so it makes the file untraceable.
   */
  function recordOutside(abs: string, reason: string) {
    if (isAllowedExternal(abs) || absent.has(abs)) return;
    if (origStatSync(abs, { throwIfNoEntry: false })) markUntraceable(`${reason}:${abs}`);
    else absent.add(abs);
  }

  function recordRead(p: unknown) {
    if (typeof p === "string" && p.charCodeAt(0) === 47 && seenReads.has(p)) return;
    const abs = pathLikeToAbs(p);
    if (!abs || seenReads.has(abs)) return;
    const c = classify(abs);
    if (c.kind === "nm") {
      seenReads.add(abs);
      return;
    }
    if (c.kind === "out") {
      recordOutside(c.abs, "external-read");
      seenReads.add(abs);
      return;
    }
    if (c.rel === ".") {
      seenReads.add(abs);
      return;
    }
    if (files.has(c.rel)) {
      fsFiles.add(c.rel);
      seenReads.add(abs);
      return;
    }
    const st = origStatSync(path.join(worktree, c.rel), { throwIfNoEntry: false });
    if (!st) missing.add(c.rel);
    else if (st.isFile()) {
      files.add(c.rel);
      fsFiles.add(c.rel);
      seenReads.add(abs);
    }
  }

  function recordDir(p: unknown) {
    if (typeof p === "string" && p.charCodeAt(0) === 47 && seenDirs.has(p)) return;
    const abs = pathLikeToAbs(p);
    if (!abs || seenDirs.has(abs)) return;
    seenDirs.add(abs);
    const c = classify(abs);
    if (c.kind === "nm") return;
    if (c.kind === "out") {
      recordOutside(c.abs, "external-dir");
      return;
    }
    dirs.add(c.rel);
  }

  function isUnderEphemeral(rel: string): boolean {
    for (const root of ephemeralRoots) {
      if (rel === root || rel.startsWith(`${root}/`)) return true;
    }
    return false;
  }

  function recordWrite(p: unknown, isMkdir = false) {
    const abs = pathLikeToAbs(p);
    if (!abs) return;
    // Invalidate classify cache for written path in case a missing file was created.
    classifyCache.delete(abs);
    seenReads.delete(abs);
    const c = classify(abs);
    if (c.kind === "in" && c.rel !== ".") {
      const full = path.join(worktree, c.rel);
      const st = origStatSync(full, { throwIfNoEntry: false });
      if (isMkdir && st?.isDirectory()) return; // No-op `mkdir(existing, { recursive: true })`.
      if (isUnderEphemeral(c.rel)) return;
      if (!st) {
        // Defer check to afterAll: a test that creates and removes its own temp dir leaves the tree clean.
        ephemeralRoots.add(c.rel);
        return;
      }
      markUntraceable(`worktree-write:${c.rel}`);
    }
  }
  const recordMkdir: Hook = (p) => recordWrite(p, true);

  type Hook = (arg: unknown) => void;
  /**
   * `fn` with `hooks[i]` called on its i-th argument before each call. It keeps `fn`'s own
   * properties, such as `realpathSync.native`, and hooks `.native` the same way.
   */
  const wrap = <F extends Function>(fn: F, hooks: Hook[]): F => {
    if (typeof fn !== "function") return fn;
    const wrapped = Object.assign(function (this: unknown, ...args: unknown[]) {
      for (let i = 0; i < hooks.length; i++) hooks[i]!(args[i]);
      return fn.apply(this, args);
    }, fn);
    const native = (fn as { native?: unknown }).native;
    if (typeof native === "function") Object.assign(wrapped, { native: wrap(native, hooks) });
    return wrapped as unknown as F;
  };
  const wrapAll = <M extends object>(mod: M, table: Record<string, Hook[]>): M & { default?: unknown } => {
    const out = { ...mod } as Record<string, unknown>;
    for (const [name, hooks] of Object.entries(table)) out[name] = wrap(out[name] as Function, hooks);
    return out as M & { default?: unknown };
  };

  // What each fs/promises method touches; fs has it twice, as a callback and as `<name>Sync`.
  const touches: Record<string, Hook[]> = { rename: [recordWrite, recordWrite], copyFile: [recordRead, recordWrite] };
  for (const name of ["readFile", "stat", "lstat", "access", "open", "realpath", "readlink"]) touches[name] = [recordRead];
  for (const name of ["readdir", "opendir"]) touches[name] = [recordDir];
  for (const name of ["writeFile", "appendFile", "unlink", "rm"]) touches[name] = [recordWrite];
  touches.mkdir = [recordMkdir];

  const wrappedFsPromises = wrapAll(fspSnap, touches);
  wrappedFsPromises.default = wrappedFsPromises;
  const wrappedFs = {
    ...wrapAll(fsSnap, {
      ...touches,
      ...Object.fromEntries(Object.entries(touches).map(([name, hooks]) => [`${name}Sync`, hooks])),
      existsSync: [recordRead],
      createReadStream: [recordRead],
      createWriteStream: [recordWrite],
    }),
    promises: wrappedFsPromises,
  };
  wrappedFs.default = wrappedFs;

  mock.module("node:fs", () => wrappedFs);
  mock.module("fs", () => wrappedFs);
  mock.module("node:fs/promises", () => wrappedFsPromises);
  mock.module("fs/promises", () => wrappedFsPromises);

  // Any subprocess execution can read arbitrary untraced files or git state.
  const untraced = (fn: Function, name: string) =>
    function (this: unknown, ...args: unknown[]) {
      markUntraceable(`subprocess:${name}`);
      return fn.apply(this, args);
    };
  const wrapCp = <F extends Function>(fn: F, name: string): F => {
    if (typeof fn !== "function") return fn;
    const wrapped = untraced(fn, name);
    // exec and execFile carry their own promise form, which `promisify` uses to resolve
    // { stdout, stderr }; without it a test's `promisify(execFile)` resolves to stdout alone.
    const custom: unknown = (fn as { [promisify.custom]?: unknown })[promisify.custom];
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, promisify.custom, { value: untraced(custom, name) });
    }
    return wrapped as unknown as F;
  };

  const wrappedCp: typeof cpSnap & { default?: unknown } = { ...cpSnap };
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
    Object.assign(wrappedCp, { [name]: wrapCp(cpSnap[name], name) });
  }
  wrappedCp.default = wrappedCp;
  mock.module("node:child_process", () => wrappedCp);
  mock.module("child_process", () => wrappedCp);

  // Wrap Bun.file, Bun.write, Bun.spawn, Bun.spawnSync, Bun.Glob, and globalThis.fetch.
  const origBunSpawn = typeof Bun !== "undefined" ? Bun.spawn : undefined;
  if (typeof Bun !== "undefined") {
    const origBunFile = Bun.file;
    Bun.file = function (this: unknown, p: unknown, opts?: unknown) { recordRead(p); return Reflect.apply(origBunFile, this, [p, opts]); };
    const origBunWrite = Bun.write;
    Bun.write = function (this: unknown, dest: unknown, ...rest: unknown[]) {
      recordWrite(dest && typeof dest === "object" && "name" in dest && typeof dest.name === "string" ? dest.name : dest);
      return Reflect.apply(origBunWrite, this, [dest, ...rest]);
    };
    Bun.spawn = untraced(origBunSpawn!, "Bun.spawn") as typeof Bun.spawn;
    Bun.spawnSync = untraced(Bun.spawnSync, "Bun.spawnSync") as typeof Bun.spawnSync;
    if (Bun.Glob?.prototype) {
      const globPatterns = new WeakMap<object, string>();
      const OrigGlob = Bun.Glob;
      Bun.Glob = new Proxy(OrigGlob, {
        construct(target, args, newTarget) {
          const inst = Reflect.construct(target, args, newTarget === Bun.Glob ? target : newTarget);
          if (typeof args[0] === "string") globPatterns.set(inst, args[0]);
          return inst;
        },
      });
      const wrapScan = <F extends Function>(fn: F): F =>
        function (this: object, opts?: string | { cwd?: string }) {
          const rawCwd = typeof opts === "string" ? opts : opts?.cwd ?? process.cwd();
          const abs = pathLikeToAbs(rawCwd);
          if (abs) {
            const c = classify(abs);
            if (c.kind === "nm") {
              // Inside node_modules or git metadata (covered by lockfile hash).
            } else if (c.kind === "out") {
              recordOutside(c.abs, "glob");
            } else {
              const pat = globPatterns.get(this);
              if (pat !== undefined && !pat.includes("**") && !pat.includes("/")) recordDir(abs);
              else markUntraceable(`glob:${c.rel}`);
            }
          }
          return Reflect.apply(fn, this, [opts]);
        } as unknown as F;
      OrigGlob.prototype.scan = wrapScan(OrigGlob.prototype.scan);
      OrigGlob.prototype.scanSync = wrapScan(OrigGlob.prototype.scanSync);
    }
  }
  if (typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (this: unknown, ...args: unknown[]) {
      markUntraceable("network:fetch");
      return Reflect.apply(origFetch, this, args);
    } as typeof fetch;
  }

  let pgliteCleanup: { afterTest: () => Promise<void> | undefined; afterFile: () => Promise<void> } | null = null;

  afterAll(() => {
    const main = typeof Bun !== "undefined" ? Bun.main : process.argv[1];
    if (!main) return pgliteCleanup?.afterFile();
    const mainClass = classify(main);
    if (mainClass.kind !== "in" || mainClass.rel === ".") return pgliteCleanup?.afterFile();
    files.add(mainClass.rel);

    // Bun isolates require.cache per test file even under --parallel=N, and records
    // every static ESM/CJS/TS/JSON and dynamic await import() module loaded.
    for (const modPath of Object.keys(require.cache ?? {})) {
      if (modPath.includes(BUN_NM_SEG)) continue;
      const c = classify(modPath);
      if (c.kind === "in" && c.rel !== "." && !files.has(c.rel)) {
        const st = origStatSync(path.join(worktree, c.rel), { throwIfNoEntry: false });
        if (st?.isFile()) files.add(c.rel);
      }
    }

    // Finalize deferred ephemeral worktree writes: cleaned-up paths stay traceable;
    // anything left behind marks the file untraceable.
    for (const rel of ephemeralRoots) {
      if (origStatSync(path.join(worktree, rel), { throwIfNoEntry: false })) {
        markUntraceable(`worktree-write:${rel}`);
      } else {
        const prefix = `${rel}/`;
        for (const s of [files, fsFiles, dirs]) {
          for (const item of [...s]) {
            if (item === rel || item.startsWith(prefix)) s.delete(item);
          }
        }
        missing.add(rel);
      }
    }

    // If a file was later created/read after being probed missing, keep it in files.
    for (const f of files) missing.delete(f);

    const payload = {
      v: 1,
      file: mainClass.rel,
      files: [...files].sort(),
      fsFiles: [...fsFiles].sort(),
      missing: [...missing].sort(),
      absent: [...absent].sort(),
      dirs: [...dirs].sort(),
      untraceable,
    };
    try {
      origMkdirSync(traceDir, { recursive: true });
      const key = createHash("sha256").update(mainClass.rel).digest("hex").slice(0, 24);
      const target = path.join(traceDir, `${key}.json`);
      const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      origWriteFileSync(tmp, JSON.stringify(payload));
      origRenameSync(tmp, target);
    } catch {
      // Best-effort trace emit; proctor treats missing traces as uncached.
    }
    return pgliteCleanup?.afterFile();
  });

  // Transparent lazy PGlite wrapper (0 ms overhead for non-PGlite files):
  // 1. Weak-handle FinalizationRegistry auto-close breaks Emscripten's self-root leak so
  //    unreachable unclosed ~200 MB PGlite WASM heaps are closed and returned to the OS
  //    between tests and at file exit without ever closing reachable instances.
  // 2. Empty-initdb snapshot cache (`PROCTOR_PGLITE_SNAP=auto|on|off`).
  const pgliteSnapMode = process.env.PROCTOR_PGLITE_SNAP ?? "auto";
  const pgliteSnapActive =
    pgliteSnapMode === "on" ||
    pgliteSnapMode === "1" ||
    (pgliteSnapMode === "auto" && totalmem() >= 32 * 1024 ** 3);
  const pgliteGcActive = process.env.PROCTOR_PGLITE_GC !== "off" && process.env.PROCTOR_PGLITE_GC !== "0";
  if ((pgliteSnapActive || pgliteGcActive) && typeof Bun !== "undefined") {
    const snapRoot = path.join(proctorHome || path.join(home, ".cache", "proctor"), "pglite-snapshots");
    const origRmSync = fsSnap.rmSync;

    const findPgliteVersion = (entryPath: string) => {
      let cur = path.dirname(entryPath);
      for (let i = 0; i < 6; i++) {
        const pkgPath = path.join(cur, "package.json");
        try {
          const pkg = JSON.parse(origReadFileSync(pkgPath, "utf8"));
          if (pkg?.name === "@electric-sql/pglite" && typeof pkg.version === "string") return pkg.version;
        } catch {
          // Walk up.
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return "unknown";
    };

    const maybeWarmSnapDetached = (snapPath: string, realPath: string) => {
      const lockPath = `${snapPath}.building`;
      try {
        origMkdirSync(snapRoot, { recursive: true });
        origWriteFileSync(lockPath, String(process.pid), { flag: "wx" });
      } catch {
        const st = origStatSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > 60_000) try { origRmSync(lockPath, { force: true }); } catch { /* ignore */ }
        return;
      }
      const script = `import { PGlite } from ${JSON.stringify(realPath)};
import { writeFileSync, renameSync, rmSync } from "node:fs";
try {
  const pg = new PGlite(); await pg.waitReady;
  const buf = Buffer.from(await (await pg.dumpDataDir("none")).arrayBuffer()); await pg.close();
  const tmp = ${JSON.stringify(snapPath)} + "." + process.pid + ".tmp";
  writeFileSync(tmp, buf); renameSync(tmp, ${JSON.stringify(snapPath)});
} finally { rmSync(${JSON.stringify(lockPath)}, { force: true }); }`;
      try {
        // Call saved unwrapped Bun.spawn directly so warming the snapshot never marks this test untraceable.
        origBunSpawn!([process.execPath, "-e", script], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
          env: { ...process.env, PROCTOR_JOB: "1", PROCTOR_TRACE_DIR: "", PROCTOR_PGLITE_SNAP: "off" },
        }).unref();
      } catch {
        try { origRmSync(lockPath, { force: true }); } catch { /* ignore */ }
      }
    };

    mock.module("@electric-sql/pglite", () => {
      const fromDir = path.dirname(Bun.main || process.cwd());
      const realPath = Bun.resolveSync("@electric-sql/pglite", fromDir);
      const real: { PGlite: PgliteCtor } = require(realPath);
      const RealPGlite = real.PGlite;
      const version = findPgliteVersion(realPath);
      const snapPath = path.join(snapRoot, `empty-${version.replace(/[^a-zA-Z0-9._-]/g, "_")}.tar`);

      let cachedBlob: Blob | undefined;
      let warmAttempted = false;

      // Content-addressed post-DDL PGlite snapshots: skip re-running identical CREATE TABLE/INDEX
      // migration blocks on subsequent instances in the same file and future runs.
      const DDL_START_RE = /^(?:CREATE|ALTER|DROP|COMMENT|SET|BEGIN|COMMIT|DO|GRANT|REVOKE|TRUNCATE)\b/i;
      const MIG_INSERT_RE = /^INSERT\s+INTO\s+["`]?(?:[a-z0-9_]+\.)?["`]?(?:__drizzle_migrations|_prisma_migrations|schema_migrations|knex_migrations|flyway_schema_history)\b/i;
      const isDdlSql = (sql: string): boolean => {
        if (sql.length < 200) return false;
        const stripped = sql
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/--[^\n]*/g, " ")
          .replace(/\$\$[\s\S]*?\$\$/g, "''")
          .replace(/'(?:''|[^'])*'/g, "''");
        let hasDdl = false;
        for (const raw of stripped.split(";")) {
          const stmt = raw.trim();
          if (!stmt) continue;
          if (DDL_START_RE.test(stmt)) {
            if (/^(?:CREATE|ALTER)\b/i.test(stmt)) hasDdl = true;
            continue;
          }
          if (MIG_INSERT_RE.test(stmt)) continue;
          return false;
        }
        return hasDdl;
      };

      type DdlResultShape = { rows: unknown[]; fields: unknown[]; affectedRows: number };
      type DdlEntry = { blob: Blob; sqlHash: string; results: DdlResultShape[] };
      type FileDdlHint = { ddlKey: string; sqlHash: string };
      const ddlBlobs = new Map<string, DdlEntry>();
      const fileKey = createHash("sha256").update(`${Bun.main || ""}\0${version}`).digest("hex").slice(0, 20);
      const hintPath = path.join(snapRoot, `file-ddl-${fileKey}.json`);
      let inMemHint: FileDdlHint | null | undefined;

      const loadFileHint = (): FileDdlHint | null => {
        if (inMemHint !== undefined) return inMemHint;
        try {
          const parsed = JSON.parse(origReadFileSync(hintPath, "utf8")) as Partial<FileDdlHint>;
          inMemHint = parsed.ddlKey && parsed.sqlHash ? { ddlKey: parsed.ddlKey, sqlHash: parsed.sqlHash } : null;
        } catch {
          inMemHint = null;
        }
        return inMemHint;
      };
      const saveFileHint = (hint: FileDdlHint) => {
        inMemHint = hint;
        try {
          origMkdirSync(snapRoot, { recursive: true });
          const tmp = `${hintPath}.${process.pid}.tmp`;
          origWriteFileSync(tmp, JSON.stringify(hint));
          origRenameSync(tmp, hintPath);
        } catch { /* best effort */ }
      };
      const getDdlEntry = (ddlKey: string): DdlEntry | undefined => {
        const hit = ddlBlobs.get(ddlKey);
        if (hit) return hit;
        const tarPath = path.join(snapRoot, `ddl-${ddlKey}.tar`);
        const metaPath = path.join(snapRoot, `ddl-${ddlKey}.meta.json`);
        try {
          const st = origStatSync(tarPath, { throwIfNoEntry: false });
          if (!st || !st.isFile() || st.size <= 0) return undefined;
          const meta = JSON.parse(origReadFileSync(metaPath, "utf8")) as { sqlHash?: string; results?: DdlResultShape[] };
          if (!meta.sqlHash || !Array.isArray(meta.results)) return undefined;
          const entry: DdlEntry = { blob: new Blob([origReadFileSync(tarPath)]), sqlHash: meta.sqlHash, results: meta.results };
          ddlBlobs.set(ddlKey, entry);
          return entry;
        } catch {
          return undefined;
        }
      };
      const saveDdlDisk = (ddlKey: string, dump: Buffer, meta: { sqlHash: string; results: DdlResultShape[] }) => {
        try {
          origMkdirSync(snapRoot, { recursive: true });
          const tarPath = path.join(snapRoot, `ddl-${ddlKey}.tar`);
          const metaPath = path.join(snapRoot, `ddl-${ddlKey}.meta.json`);
          const tmpTar = `${tarPath}.${process.pid}.tmp`;
          const tmpMeta = `${metaPath}.${process.pid}.tmp`;
          origWriteFileSync(tmpTar, dump);
          origRenameSync(tmpTar, tarPath);
          origWriteFileSync(tmpMeta, JSON.stringify(meta));
          origRenameSync(tmpMeta, metaPath);
          // Cap cached DDL snapshots to 8 most recent so disk usage stays bounded.
          const tars = fsSnap
            .readdirSync(snapRoot)
            .filter((f) => f.startsWith("ddl-") && f.endsWith(".tar"))
            .map((f) => ({ f, mt: origStatSync(path.join(snapRoot, f), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
            .sort((a, b) => b.mt - a.mt);
          for (const old of tars.slice(8)) {
            origRmSync(path.join(snapRoot, old.f), { force: true });
            origRmSync(path.join(snapRoot, old.f.replace(/\.tar$/, ".meta.json")), { force: true });
          }
        } catch { /* best effort */ }
      };

      const getEmptySnap = () => {
        if (!cachedBlob) {
          const st = origStatSync(snapPath, { throwIfNoEntry: false });
          if (st && st.isFile() && st.size > 0) {
            try {
              // Reuse ONE immutable Blob per worker instead of copying 40 MB per `new PGlite()`.
              cachedBlob = new Blob([origReadFileSync(snapPath)]);
            } catch {
              cachedBlob = undefined;
            }
          } else if (!warmAttempted) {
            warmAttempted = true;
            maybeWarmSnapDetached(snapPath, realPath);
          }
        }
        return cachedBlob;
      };

      const canInject = (a: PgliteArg, b: PgliteOptions | undefined) => {
        if (a === undefined) return true;
        if (typeof a === "string") {
          if (a !== "" && a !== "memory://") return false;
          const o = b || {};
          return !o.loadDataDir && !o.fs && !o.extensions && !o.username && !o.database && !o.initialMemory;
        }
        if (typeof a === "object" && a !== null) {
          if (a.dataDir && a.dataDir !== "memory://") return false;
          return !a.loadDataDir && !a.fs && !a.extensions && !a.username && !a.database && !a.initialMemory;
        }
        return false;
      };

      const injectBlob = (a: PgliteArg, b: PgliteOptions | undefined, blob: Blob | undefined): unknown[] => {
        if (!blob) return b !== undefined ? [a, b] : a !== undefined ? [a] : [];
        if (a === undefined) return [{ loadDataDir: blob }];
        if (typeof a === "string") return [a, { ...(b || {}), loadDataDir: blob }];
        return [{ ...a, loadDataDir: blob }];
      };

      const withEmptySnap = (a: PgliteArg, b: PgliteOptions | undefined): unknown[] =>
        canInject(a, b) ? injectBlob(a, b, getEmptySnap()) : b !== undefined ? [a, b] : a !== undefined ? [a] : [];

      type DdlState =
        | { mode: "none" }
        | { mode: "fresh"; a: PgliteArg; b: PgliteOptions | undefined }
        | { mode: "speculative"; a: PgliteArg; b: PgliteOptions | undefined; entry: DdlEntry }
        | { mode: "used" };

      const prepareArgs = (a: PgliteArg, b: PgliteOptions | undefined): { args: unknown[]; ddlState: DdlState } => {
        if (!pgliteSnapActive || !canInject(a, b)) {
          return { args: b !== undefined ? [a, b] : a !== undefined ? [a] : [], ddlState: { mode: "none" } };
        }
        const hint = loadFileHint();
        const entry = hint ? getDdlEntry(hint.ddlKey) : undefined;
        if (entry) {
          return { args: injectBlob(a, b, entry.blob), ddlState: { mode: "speculative", a, b, entry } };
        }
        return { args: injectBlob(a, b, getEmptySnap()), ddlState: { mode: "fresh", a, b } };
      };

      const openInners = new Set<PgliteInner>();
      const pendingCloses = new Set<Promise<unknown>>();
      let allocsSinceReclaim = 0;
      let closesSinceGc = 0;
      const RSS_GC_THRESHOLD_MB = 512;

      const rssMB = () => process.memoryUsage.rss() / 1048576;

      const closeInner = (inner: PgliteInner) => {
        if (!openInners.delete(inner)) return;
        if (inner.closed) return;
        const p = Promise.resolve(inner.waitReady)
          .then(() => (inner.closed ? undefined : inner.close()))
          .catch(() => {})
          .finally(() => {
            pendingCloses.delete(p);
            closesSinceGc++;
            if (pendingCloses.size === 0 && closesSinceGc >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
              closesSinceGc = 0;
              Bun.gc(true);
            }
          });
        pendingCloses.add(p);
      };

      const finalizer = pgliteGcActive ? new FinalizationRegistry((ref: { current: PgliteInner }) => closeInner(ref.current)) : null;

      const drainAndGc = async () => {
        // Yield first so the just-finished test's async frame unwinds off the JS stack
        // before GC scans for unreachable weak handles (avoids 1-test retention lag).
        await new Promise((resolve) => setTimeout(resolve, 0));
        Bun.gc(true);
        // FinalizationRegistry callbacks run in a turn after GC completes.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (pendingCloses.size > 0) {
          await Promise.allSettled([...pendingCloses]);
          Bun.gc(true);
        }
        allocsSinceReclaim = 0;
        closesSinceGc = 0;
      };

      const ASYNC_DB_METHODS = new Set([
        "query", "sql", "transaction", "dumpDataDir", "listen", "describeQuery", "execProtocol", "execProtocolRaw",
      ]);

      const wrapInstance = (inner: PgliteInner, ddlState: DdlState = { mode: "none" }): PgliteInner => {
        if ((!pgliteGcActive && ddlState.mode === "none") || !inner || typeof inner !== "object") return inner;
        // Plain object (no closure over `handle`) so FinalizationRegistry does not retain `handle`.
        const holder = { current: inner };
        let state: DdlState = ddlState;
        if (pgliteGcActive) {
          openInners.add(holder.current);
          allocsSinceReclaim++;
        }

        const fallbackToEmpty = async (toFresh: boolean) => {
          if (state.mode !== "speculative") return;
          const { a, b } = state;
          state = toFresh ? { mode: "fresh", a, b } : { mode: "used" };
          const old = holder.current;
          openInners.delete(old);
          try {
            await Promise.resolve(old.waitReady);
            if (!old.closed) await old.close();
          } catch { /* ignore */ }
          const fresh = Reflect.construct(RealPGlite, withEmptySnap(a, b)) as PgliteInner;
          if (pgliteGcActive) openInners.add(fresh);
          holder.current = fresh;
          await Promise.resolve(fresh.waitReady);
        };

        const handle: PgliteInner = new Proxy(inner, {
          get(_target, prop) {
            if (prop === "close") {
              return async (...args: unknown[]) => {
                state = { mode: "used" };
                openInners.delete(holder.current);
                finalizer?.unregister(handle);
                try {
                  return await holder.current.close(...args);
                } finally {
                  closesSinceGc++;
                  if (closesSinceGc >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
                    closesSinceGc = 0;
                    Bun.gc(true);
                  }
                }
              };
            }
            if (prop === Symbol.asyncDispose) {
              return () => handle.close();
            }
            if (prop === "exec") {
              return async (sql: unknown, ...rest: unknown[]) => {
                if (typeof sql === "string" && rest.length === 0) {
                  const sqlHash = createHash("sha256").update(sql).digest("hex");
                  if (state.mode === "speculative") {
                    if (sqlHash === state.entry.sqlHash) {
                      const results = state.entry.results;
                      state = { mode: "used" };
                      await Promise.resolve(holder.current.waitReady);
                      return results.map((r) => ({ rows: [...r.rows], fields: [...r.fields], affectedRows: r.affectedRows }));
                    }
                    await fallbackToEmpty(true);
                  }
                  if (state.mode === "fresh" && isDdlSql(sql)) {
                    state = { mode: "used" };
                    const ddlKey = createHash("sha256").update(`${version}\0${sqlHash}`).digest("hex").slice(0, 24);
                    const existing = getDdlEntry(ddlKey);
                    const res = await holder.current.exec!(sql);
                    if (existing) {
                      saveFileHint({ ddlKey, sqlHash });
                    } else if (typeof holder.current.dumpDataDir === "function") {
                      try {
                        const dump = Buffer.from(await (await holder.current.dumpDataDir("none")).arrayBuffer());
                        const results: DdlResultShape[] = Array.isArray(res)
                          ? res.map((r: { rows?: unknown[]; fields?: unknown[]; affectedRows?: number }) => ({
                              rows: r?.rows ?? [],
                              fields: r?.fields ?? [],
                              affectedRows: r?.affectedRows ?? 0,
                            }))
                          : [];
                        ddlBlobs.set(ddlKey, { blob: new Blob([dump]), sqlHash, results });
                        saveDdlDisk(ddlKey, dump, { sqlHash, results });
                        saveFileHint({ ddlKey, sqlHash });
                      } catch { /* best effort */ }
                    }
                    return res;
                  }
                  state = { mode: "used" };
                } else {
                  if (state.mode === "speculative") await fallbackToEmpty(false);
                  state = { mode: "used" };
                }
                return holder.current.exec!(sql as string, ...rest);
              };
            }
            if (prop === "clone") {
              return async (...args: unknown[]) => {
                if (state.mode === "speculative") await fallbackToEmpty(false);
                state = { mode: "used" };
                if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) await drainAndGc();
                return wrapInstance(await holder.current.clone(...args));
              };
            }
            if (typeof prop === "string" && ASYNC_DB_METHODS.has(prop)) {
              return async (...args: unknown[]) => {
                if (state.mode === "speculative") await fallbackToEmpty(false);
                state = { mode: "used" };
                const fn = Reflect.get(holder.current, prop, holder.current) as Function;
                return fn.apply(holder.current, args);
              };
            }
            const val = Reflect.get(holder.current, prop, holder.current);
            return typeof val === "function" ? val.bind(holder.current) : val;
          },
          set(_target, prop, val) {
            return Reflect.set(holder.current, prop, val, holder.current);
          },
        });
        if (pgliteGcActive) finalizer?.register(handle, holder, handle);
        return handle;
      };

      if (pgliteGcActive) {
        pgliteCleanup = {
          afterTest() {
            if (allocsSinceReclaim > 0) return drainAndGc();
            if (closesSinceGc > 0 && rssMB() >= RSS_GC_THRESHOLD_MB) {
              closesSinceGc = 0;
              Bun.gc(true);
            }
          },
          async afterFile() {
            cachedBlob = undefined;
            ddlBlobs.clear();
            for (const inner of [...openInners]) closeInner(inner);
            if (pendingCloses.size > 0) await Promise.allSettled([...pendingCloses]);
            openInners.clear();
            Bun.gc(true);
          },
        };
        // Register afterEach lazily only for test files that actually import PGlite.
        afterEach(() => pgliteCleanup?.afterTest());
      }

      // Transparent Proxy keeps RealPGlite.prototype as PGlite.prototype, so instances
      // returned by new PGlite(), PGlite.create(), and db.clone() all pass `instanceof PGlite`.
      const ProxiedPGlite: PgliteCtor = new Proxy(RealPGlite, {
        construct(target, args, newTarget) {
          if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
            Bun.gc(true);
          }
          const forwardTarget = newTarget === ProxiedPGlite ? target : newTarget;
          const prep = prepareArgs(args[0], args[1]);
          return wrapInstance(Reflect.construct(target, prep.args, forwardTarget), prep.ddlState);
        },
        get(target, prop) {
          if (prop === "create") {
            return async (a: PgliteArg, b: PgliteOptions | undefined) => {
              if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
                await drainAndGc();
              }
              const prep = prepareArgs(a, b);
              return wrapInstance(await target.create(...prep.args), prep.ddlState);
            };
          }
          return Reflect.get(target, prop, target);
        },
      });

      return { ...real, PGlite: ProxiedPGlite };
    });
  }
}
