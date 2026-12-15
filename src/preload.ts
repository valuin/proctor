// Bun --preload tracer for proctor per-file Ekstazi regression test selection.
//
// Captures every file, directory listing, and negative lookup a test file touches
// inside the git worktree (static/dynamic imports via require.cache, plus node:fs,
// node:fs/promises, Bun.file, and Bun.Glob). Marks a file `untraceable` if it
// spawns a subprocess, performs a fetch, writes into the worktree, or reads
// non-system files outside the worktree so proctor falls back to whole-tree keys.
import { afterAll, afterEach, mock } from "bun:test";
import * as realCp from "node:child_process";
import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import * as realFsPromises from "node:fs/promises";
import { homedir, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const traceDir = process.env.PROCTOR_TRACE_DIR;
const worktreeEnv = process.env.PROCTOR_WORKTREE;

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
  const origWriteFileSync = fsSnap.writeFileSync;
  const origRenameSync = fsSnap.renameSync;
  const origMkdirSync = fsSnap.mkdirSync;

  const worktree = origRealpathSync(worktreeEnv);
  const worktreePrefix = worktree.endsWith(path.sep) ? worktree : `${worktree}${path.sep}`;
  const realTmp = safeRealpath(tmpdir());
  const home = homedir();
  const proctorHome = process.env.PROCTOR_HOME ? safeRealpath(process.env.PROCTOR_HOME) : "";
  const allowedExternalPrefixes = [
    realTmp,
    "/tmp",
    "/private/tmp",
    "/var",
    "/private/var",
    "/dev",
    "/System",
    "/usr",
    "/Library",
    "/etc",
    "/opt",
    path.join(home, ".bun"),
    path.join(home, ".cache"),
    path.join(home, "Library", "Caches"),
    ...(proctorHome ? [proctorHome] : []),
    safeRealpath(traceDir),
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
        result = { kind: "out", abs: resolved };
      }
    }
    classifyCache.set(abs, result);
    return result;
  }

  const files = new Set<string>();
  const missing = new Set<string>();
  const dirs = new Set<string>();
  const absent = new Set<string>();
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
      seenReads.add(abs);
      return;
    }
    const st = origStatSync(path.join(worktree, c.rel), { throwIfNoEntry: false });
    if (!st) missing.add(c.rel);
    else if (st.isFile()) {
      files.add(c.rel);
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

  function recordWrite(p: unknown) {
    const abs = pathLikeToAbs(p);
    if (!abs) return;
    // Invalidate classify cache for written path in case a missing file was created.
    classifyCache.delete(abs);
    seenReads.delete(abs);
    const c = classify(abs);
    if (c.kind === "in" && c.rel !== ".") {
      markUntraceable(`worktree-write:${c.rel}`);
    }
  }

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
  for (const name of ["writeFile", "appendFile", "unlink", "rm", "mkdir"]) touches[name] = [recordWrite];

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
    Bun.file = function (this: unknown, p: unknown, opts?: unknown) {
      recordRead(p);
      return Reflect.apply(origBunFile, this, [p, opts]);
    };
    const origBunWrite = Bun.write;
    Bun.write = function (this: unknown, dest: unknown, ...rest: unknown[]) {
      if (dest && typeof dest === "object" && "name" in dest && typeof dest.name === "string") {
        recordWrite(dest.name);
      } else {
        recordWrite(dest);
      }
      return Reflect.apply(origBunWrite, this, [dest, ...rest]);
    };
    Bun.spawn = function (this: unknown, ...args: unknown[]) {
      markUntraceable("subprocess:Bun.spawn");
      return Reflect.apply(origBunSpawn!, this, args);
    };
    const origBunSpawnSync = Bun.spawnSync;
    Bun.spawnSync = function (this: unknown, ...args: unknown[]) {
      markUntraceable("subprocess:Bun.spawnSync");
      return Reflect.apply(origBunSpawnSync, this, args);
    };
    if (Bun.Glob?.prototype) {
      const origScan = Bun.Glob.prototype.scan;
      Bun.Glob.prototype.scan = function (this: unknown, opts?: string | { cwd?: string }) {
        const cwd = typeof opts === "string" ? opts : opts?.cwd ?? process.cwd();
        markUntraceable(`glob:${cwd}`);
        return Reflect.apply(origScan, this, [opts]);
      };
      const origScanSync = Bun.Glob.prototype.scanSync;
      Bun.Glob.prototype.scanSync = function (this: unknown, opts?: string | { cwd?: string }) {
        const cwd = typeof opts === "string" ? opts : opts?.cwd ?? process.cwd();
        markUntraceable(`glob:${cwd}`);
        return Reflect.apply(origScanSync, this, [opts]);
      };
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

    // If a file was later created/read after being probed missing, keep it in files.
    for (const f of files) missing.delete(f);

    const payload = {
      v: 1,
      file: mainClass.rel,
      files: [...files].sort(),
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
    const origReadFileSync = fsSnap.readFileSync;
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
        // Another worker is building it; check if stale (>60s).
        const st = origStatSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > 60_000) {
          try {
            origRmSync(lockPath, { force: true });
          } catch {
            // Ignore.
          }
        }
        return;
      }
      const script = [
        `import { PGlite } from ${JSON.stringify(realPath)};`,
        `import { writeFileSync, renameSync, rmSync } from "node:fs";`,
        `try {`,
        `  const pg = new PGlite();`,
        `  await pg.waitReady;`,
        `  const snap = await pg.dumpDataDir("none");`,
        `  const buf = Buffer.from(await snap.arrayBuffer());`,
        `  await pg.close();`,
        `  const tmp = ${JSON.stringify(snapPath)} + "." + process.pid + ".tmp";`,
        `  writeFileSync(tmp, buf);`,
        `  renameSync(tmp, ${JSON.stringify(snapPath)});`,
        `} finally {`,
        `  rmSync(${JSON.stringify(lockPath)}, { force: true });`,
        `}`,
      ].join("\n");
      try {
        // Call saved unwrapped Bun.spawn directly so warming the snapshot never marks this test untraceable.
        const builder = origBunSpawn!([process.execPath, "-e", script], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env: { ...process.env, PROCTOR_JOB: "1", PROCTOR_TRACE_DIR: "", PROCTOR_PGLITE_SNAP: "off" },
        });
        builder.unref();
      } catch {
        try {
          origRmSync(lockPath, { force: true });
        } catch {
          // Ignore.
        }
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

      const withSnap = (a: PgliteArg, b: PgliteOptions | undefined): unknown[] => {
        const snap = getEmptySnap();
        if (!snap || !canInject(a, b)) {
          return b !== undefined ? [a, b] : a !== undefined ? [a] : [];
        }
        if (a === undefined) return [{ loadDataDir: snap }];
        if (typeof a === "string") return [a, { ...(b || {}), loadDataDir: snap }];
        return [{ ...a, loadDataDir: snap }];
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

      const finalizer = pgliteGcActive ? new FinalizationRegistry((inner: PgliteInner) => closeInner(inner)) : null;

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

      const wrapInstance = (inner: PgliteInner): PgliteInner => {
        if (!pgliteGcActive || !inner || typeof inner !== "object") return inner;
        openInners.add(inner);
        allocsSinceReclaim++;
        const handle: PgliteInner = new Proxy(inner, {
          get(target, prop) {
            if (prop === "close") {
              return async (...args: unknown[]) => {
                openInners.delete(target);
                finalizer?.unregister(handle);
                try {
                  return await target.close(...args);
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
            if (prop === "clone") {
              return async (...args: unknown[]) => {
                if (allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) await drainAndGc();
                return wrapInstance(await target.clone(...args));
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
          set(target, prop, val) {
            return Reflect.set(target, prop, val, target);
          },
        });
        finalizer?.register(handle, inner, handle);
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
            for (const inner of [...openInners]) closeInner(inner);
            if (pendingCloses.size > 0) await Promise.allSettled([...pendingCloses]);
            openInners.clear();
            Bun.gc(true);
          },
        };
        // Register afterEach lazily only for test files that actually import PGlite.
        afterEach(() => pgliteCleanup?.afterTest());
      }

      const forwardArgs = (a: PgliteArg, b: PgliteOptions | undefined) =>
        pgliteSnapActive ? withSnap(a, b) : b !== undefined ? [a, b] : a !== undefined ? [a] : [];

      // Transparent Proxy keeps RealPGlite.prototype as PGlite.prototype, so instances
      // returned by new PGlite(), PGlite.create(), and db.clone() all pass `instanceof PGlite`.
      const ProxiedPGlite: PgliteCtor = new Proxy(RealPGlite, {
        construct(target, args, newTarget) {
          if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
            Bun.gc(true);
          }
          const forwardTarget = newTarget === ProxiedPGlite ? target : newTarget;
          return wrapInstance(Reflect.construct(target, forwardArgs(args[0], args[1]), forwardTarget));
        },
        get(target, prop) {
          if (prop === "create") {
            return async (a: PgliteArg, b: PgliteOptions | undefined) => {
              if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
                await drainAndGc();
              }
              return wrapInstance(await target.create(...forwardArgs(a, b)));
            };
          }
          return Reflect.get(target, prop, target);
        },
      });

      return { ...real, PGlite: ProxiedPGlite };
    });
  }
}
