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

const traceDir = process.env.PROCTOR_TRACE_DIR;
const worktreeEnv = process.env.PROCTOR_WORKTREE;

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
  ].map((p) => (p.endsWith(path.sep) ? p : `${p}${path.sep}`));

  /** @param {string} p */
  function safeRealpath(p) {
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

  /** @param {unknown} p @returns {string | undefined} */
  function pathLikeToAbs(p) {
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

  /** @param {string} abs */
  function isAllowedExternal(abs) {
    if (abs.includes(`${path.sep}node_modules${path.sep}`)) return true;
    const withSep = abs.endsWith(path.sep) ? abs : `${abs}${path.sep}`;
    return allowedExternalPrefixes.some((prefix) => withSep.startsWith(prefix));
  }

  const NM_SEG = `${path.sep}node_modules${path.sep}`;
  const BUN_NM_SEG = `${NM_SEG}.bun${path.sep}`;
  /** @type {Map<string, { kind: "in", rel: string } | { kind: "nm" } | { kind: "out", abs: string }>} */
  const classifyCache = new Map();
  /** @type {Set<string>} */
  const seenReads = new Set();
  /** @type {Set<string>} */
  const seenDirs = new Set();

  /** @param {string} abs @returns {{ kind: "in", rel: string } | { kind: "nm" } | { kind: "out", abs: string }} */
  function classify(abs) {
    const cached = classifyCache.get(abs);
    if (cached) return cached;
    /** @type {{ kind: "in", rel: string } | { kind: "nm" } | { kind: "out", abs: string }} */
    let result;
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

  /** @type {Set<string>} */
  const files = new Set();
  /** @type {Set<string>} */
  const missing = new Set();
  /** @type {Set<string>} */
  const dirs = new Set();
  /** @type {string | null} */
  let untraceable = null;

  /** @param {string} reason */
  function markUntraceable(reason) {
    if (!untraceable) untraceable = reason;
  }

  /** @param {unknown} p */
  function recordRead(p) {
    if (typeof p === "string" && p.charCodeAt(0) === 47 && seenReads.has(p)) return;
    const abs = pathLikeToAbs(p);
    if (!abs || seenReads.has(abs)) return;
    const c = classify(abs);
    if (c.kind === "nm") {
      seenReads.add(abs);
      return;
    }
    if (c.kind === "out") {
      if (!isAllowedExternal(c.abs)) markUntraceable(`external-read:${c.abs}`);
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

  /** @param {unknown} p */
  function recordDir(p) {
    if (typeof p === "string" && p.charCodeAt(0) === 47 && seenDirs.has(p)) return;
    const abs = pathLikeToAbs(p);
    if (!abs || seenDirs.has(abs)) return;
    seenDirs.add(abs);
    const c = classify(abs);
    if (c.kind === "nm") return;
    if (c.kind === "out") {
      if (!isAllowedExternal(c.abs)) markUntraceable(`external-dir:${c.abs}`);
      return;
    }
    dirs.add(c.rel);
  }

  /** @param {unknown} p */
  function recordWrite(p) {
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

  /**
   * @template {Function} F
   * @param {F} fn
   * @param {(arg0: unknown, arg1?: unknown) => void} hook
   * @returns {F}
   */
  const wrap1 = (fn, hook) =>
    typeof fn === "function"
      ? /** @type {any} */ (
          function (p) {
            hook(p);
            return fn.apply(this, arguments);
          }
        )
      : fn;

  const wrap2 = (fn, hook0, hook1) =>
    typeof fn === "function"
      ? /** @type {any} */ (
          function (a, b) {
            hook0(a);
            hook1(b);
            return fn.apply(this, arguments);
          }
        )
      : fn;

  const wrappedFsPromises = {
    ...fspSnap,
    readFile: wrap1(fspSnap.readFile, recordRead),
    stat: wrap1(fspSnap.stat, recordRead),
    lstat: wrap1(fspSnap.lstat, recordRead),
    access: wrap1(fspSnap.access, recordRead),
    open: wrap1(fspSnap.open, recordRead),
    realpath: wrap1(fspSnap.realpath, recordRead),
    readlink: wrap1(fspSnap.readlink, recordRead),
    readdir: wrap1(fspSnap.readdir, recordDir),
    opendir: wrap1(fspSnap.opendir, recordDir),
    writeFile: wrap1(fspSnap.writeFile, recordWrite),
    appendFile: wrap1(fspSnap.appendFile, recordWrite),
    unlink: wrap1(fspSnap.unlink, recordWrite),
    rm: wrap1(fspSnap.rm, recordWrite),
    mkdir: wrap1(fspSnap.mkdir, recordWrite),
    rename: wrap2(fspSnap.rename, recordWrite, recordWrite),
    copyFile: wrap2(fspSnap.copyFile, recordRead, recordWrite),
  };
  wrappedFsPromises.default = wrappedFsPromises;

  const wrappedFs = {
    ...fsSnap,
    promises: wrappedFsPromises,
    readFileSync: wrap1(fsSnap.readFileSync, recordRead),
    readFile: wrap1(fsSnap.readFile, recordRead),
    statSync: wrap1(fsSnap.statSync, recordRead),
    stat: wrap1(fsSnap.stat, recordRead),
    lstatSync: wrap1(fsSnap.lstatSync, recordRead),
    lstat: wrap1(fsSnap.lstat, recordRead),
    existsSync: wrap1(fsSnap.existsSync, recordRead),
    accessSync: wrap1(fsSnap.accessSync, recordRead),
    access: wrap1(fsSnap.access, recordRead),
    openSync: wrap1(fsSnap.openSync, recordRead),
    open: wrap1(fsSnap.open, recordRead),
    createReadStream: wrap1(fsSnap.createReadStream, recordRead),
    realpathSync: wrap1(fsSnap.realpathSync, recordRead),
    realpath: wrap1(fsSnap.realpath, recordRead),
    readlinkSync: wrap1(fsSnap.readlinkSync, recordRead),
    readlink: wrap1(fsSnap.readlink, recordRead),
    readdirSync: wrap1(fsSnap.readdirSync, recordDir),
    readdir: wrap1(fsSnap.readdir, recordDir),
    opendirSync: wrap1(fsSnap.opendirSync, recordDir),
    opendir: wrap1(fsSnap.opendir, recordDir),
    writeFileSync: wrap1(fsSnap.writeFileSync, recordWrite),
    writeFile: wrap1(fsSnap.writeFile, recordWrite),
    appendFileSync: wrap1(fsSnap.appendFileSync, recordWrite),
    appendFile: wrap1(fsSnap.appendFile, recordWrite),
    unlinkSync: wrap1(fsSnap.unlinkSync, recordWrite),
    unlink: wrap1(fsSnap.unlink, recordWrite),
    rmSync: wrap1(fsSnap.rmSync, recordWrite),
    rm: wrap1(fsSnap.rm, recordWrite),
    mkdirSync: wrap1(fsSnap.mkdirSync, recordWrite),
    mkdir: wrap1(fsSnap.mkdir, recordWrite),
    createWriteStream: wrap1(fsSnap.createWriteStream, recordWrite),
    renameSync: wrap2(fsSnap.renameSync, recordWrite, recordWrite),
    rename: wrap2(fsSnap.rename, recordWrite, recordWrite),
    copyFileSync: wrap2(fsSnap.copyFileSync, recordRead, recordWrite),
    copyFile: wrap2(fsSnap.copyFile, recordRead, recordWrite),
  };
  wrappedFs.default = wrappedFs;

  mock.module("node:fs", () => wrappedFs);
  mock.module("fs", () => wrappedFs);
  mock.module("node:fs/promises", () => wrappedFsPromises);
  mock.module("fs/promises", () => wrappedFsPromises);

  // Any subprocess execution can read arbitrary untraced files or git state.
  const wrapCp = (fn, name) =>
    typeof fn === "function"
      ? /** @type {any} */ (
          function (...args) {
            markUntraceable(`subprocess:${name}`);
            return fn.apply(this, args);
          }
        )
      : fn;

  const wrappedCp = {
    ...cpSnap,
    spawn: wrapCp(cpSnap.spawn, "spawn"),
    spawnSync: wrapCp(cpSnap.spawnSync, "spawnSync"),
    exec: wrapCp(cpSnap.exec, "exec"),
    execSync: wrapCp(cpSnap.execSync, "execSync"),
    execFile: wrapCp(cpSnap.execFile, "execFile"),
    execFileSync: wrapCp(cpSnap.execFileSync, "execFileSync"),
    fork: wrapCp(cpSnap.fork, "fork"),
  };
  wrappedCp.default = wrappedCp;
  mock.module("node:child_process", () => wrappedCp);
  mock.module("child_process", () => wrappedCp);

  // Wrap Bun.file, Bun.write, Bun.spawn, Bun.spawnSync, Bun.Glob, and globalThis.fetch.
  const origBunSpawn = typeof Bun !== "undefined" ? Bun.spawn : undefined;
  if (typeof Bun !== "undefined") {
    const origBunFile = Bun.file;
    Bun.file = function (p, opts) {
      recordRead(p);
      return origBunFile.call(this, p, opts);
    };
    const origBunWrite = Bun.write;
    Bun.write = function (dest, ...rest) {
      if (dest && typeof dest === "object" && "name" in dest && typeof dest.name === "string") {
        recordWrite(dest.name);
      } else {
        recordWrite(dest);
      }
      return origBunWrite.call(this, dest, ...rest);
    };
    Bun.spawn = function (...args) {
      markUntraceable("subprocess:Bun.spawn");
      return origBunSpawn.apply(this, args);
    };
    const origBunSpawnSync = Bun.spawnSync;
    Bun.spawnSync = function (...args) {
      markUntraceable("subprocess:Bun.spawnSync");
      return origBunSpawnSync.apply(this, args);
    };
    if (Bun.Glob?.prototype) {
      const origScan = Bun.Glob.prototype.scan;
      Bun.Glob.prototype.scan = function (opts) {
        const cwd = typeof opts === "string" ? opts : opts?.cwd ?? process.cwd();
        markUntraceable(`glob:${cwd}`);
        return origScan.call(this, opts);
      };
      const origScanSync = Bun.Glob.prototype.scanSync;
      Bun.Glob.prototype.scanSync = function (opts) {
        const cwd = typeof opts === "string" ? opts : opts?.cwd ?? process.cwd();
        markUntraceable(`glob:${cwd}`);
        return origScanSync.call(this, opts);
      };
    }
  }

  if (typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (...args) {
      markUntraceable("network:fetch");
      return origFetch.apply(this, args);
    };
  }

  /** @type {{ afterTest: () => Promise<void> | undefined, afterFile: () => Promise<void> } | null} */
  let pgliteCleanup = null;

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

    /** @param {string} entryPath */
    const findPgliteVersion = (entryPath) => {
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

    /** @param {string} snapPath @param {string} realPath */
    const maybeWarmSnapDetached = (snapPath, realPath) => {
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
        const builder = origBunSpawn([process.execPath, "-e", script], {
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
      const real = require(realPath);
      const RealPGlite = real.PGlite;
      const version = findPgliteVersion(realPath);
      const snapPath = path.join(snapRoot, `empty-${version.replace(/[^a-zA-Z0-9._-]/g, "_")}.tar`);

      /** @type {Blob | undefined} */
      let cachedBlob;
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

      const canInject = (a, b) => {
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

      const withSnap = (a, b) => {
        const snap = getEmptySnap();
        if (!snap || !canInject(a, b)) {
          return b !== undefined ? [a, b] : a !== undefined ? [a] : [];
        }
        if (a === undefined) return [{ loadDataDir: snap }];
        if (typeof a === "string") return [a, { ...(b || {}), loadDataDir: snap }];
        return [{ ...a, loadDataDir: snap }];
      };

      /** @type {Set<any>} */
      const openInners = new Set();
      /** @type {Set<Promise<void>>} */
      const pendingCloses = new Set();
      let allocsSinceReclaim = 0;
      let closesSinceGc = 0;
      const RSS_GC_THRESHOLD_MB = 512;

      const rssMB = () => process.memoryUsage.rss() / 1048576;

      /** @param {any} inner */
      const closeInner = (inner) => {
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

      const finalizer = pgliteGcActive ? new FinalizationRegistry((inner) => closeInner(inner)) : null;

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

      /** @param {any} inner */
      const wrapInstance = (inner) => {
        if (!pgliteGcActive || !inner || typeof inner !== "object") return inner;
        openInners.add(inner);
        allocsSinceReclaim++;
        const handle = new Proxy(inner, {
          get(target, prop) {
            if (prop === "close") {
              return async (...args) => {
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
              return async (...args) => {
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

      const forwardArgs = (a, b) =>
        pgliteSnapActive ? withSnap(a, b) : b !== undefined ? [a, b] : a !== undefined ? [a] : [];

      // Transparent Proxy keeps RealPGlite.prototype as PGlite.prototype, so instances
      // returned by new PGlite(), PGlite.create(), and db.clone() all pass `instanceof PGlite`.
      const ProxiedPGlite = new Proxy(RealPGlite, {
        construct(target, args, newTarget) {
          if (pgliteGcActive && allocsSinceReclaim >= 2 && rssMB() >= RSS_GC_THRESHOLD_MB) {
            Bun.gc(true);
          }
          const forwardTarget = newTarget === ProxiedPGlite ? target : newTarget;
          return wrapInstance(Reflect.construct(target, forwardArgs(args[0], args[1]), forwardTarget));
        },
        get(target, prop) {
          if (prop === "create") {
            return async (a, b) => {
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
