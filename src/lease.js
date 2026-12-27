// A lease is a directory that names the process holding it: inside is one file, named by a
// fresh nonce, holding that process's pid, its start time and any data the taker stored.
// Every lock-like path in proctor is one: slots and their queue, single-flight claims,
// active-job markers, store locks, warm-service users and the warm reaper.
//
// - Taking one renames a prepared sibling directory, already holding its nonce file, into
//   place. A rename never replaces a directory that holds anything, so the lease appears
//   whole or not at all and a held lease is never replaced. Windows refuses a rename onto
//   any directory, so there an empty one is removed first (`renameDir`).
// - A lease is live while a process with its pid runs and started no later than the lease
//   says (tree.js `keeperAlive`), so a pid the system reused for a newer process never keeps
//   a dead holder's lease alive. A holder states its start as its own clock origin, so only
//   another process's lease costs a start-time lookup. Threads of one process share its pid
//   but not its clock origin (Bun gives each worker its own), so a lease of our pid with
//   another start is looked up like anyone else's.
// - A holder can hand its lease to a process tree it started (`adopt`, with the tree's
//   keeper): the lease then also lives while that tree runs, so a job outlives a killed
//   scheduler without its slot or lock being taken from under it.
// - Letting go, and clearing a dead holder's lease, unlink only that holder's nonce file and
//   then remove the directory if it is empty. Whoever took the lease since owns another
//   nonce file, which keeps the directory and their lease in place. So a live lease is never
//   removed, without a guard: a process killed or stalled at any step leaves either its own
//   nonce file, which dies with it, or an empty directory, which the next taker replaces.
//
// Plain JS, checked by tsc: slots.js imports it, and Node runs slots.js from node_modules,
// where it does not strip types.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import path from "node:path";

import { checkStarts, keeperAlive } from "./tree.js";

/** @typedef {import("./tree.js").Keeper} Keeper */
/**
 * `start` is the holder's start in epoch ms, or 0 when unknown. A tree the holder adopted
 * keeps the lease live too: `group` names a process group, as every proctor version writes
 * it, and `keeper` a process (`{ pid, start }`). Only the helper adapter (tree.js) writes a
 * `keeper`: on Windows, where no older proctor ever ran to share a slot root and ignore it,
 * and on POSIX only when `PROCTOR_HELPER` opts into the helper, a test and development setup.
 * @typedef {{ pid: number, start: number, nonce: string, group?: number, keeper?: unknown }} Owner
 */
/** @typedef {Owner & Record<string, unknown>} Lease */

/** Something at a lease's path that is not a lease is left this long, in case it is being written, then cleared. */
const FOREIGN_GRACE_MS = 10_000;
/** What a killed taker leaves beside a lease: its prepared `<lease>.<nonce>.tmp`. */
const LEFTOVER = /\.\d+\.[0-9a-z]+\.[0-9a-z]+\.tmp$/;
/** What a rename onto a held lease fails with: a directory holding a nonce file, or a file that is no lease. */
const TAKEN = new Set(["ENOTEMPTY", "EEXIST", "ENOTDIR"]);
/**
 * What a rename fails with on Windows while another process (an antivirus scanner, a reader)
 * has the entry open, and what MoveFileExW gives for any directory at the target.
 */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);
/** How many times a step that fails busy is tried, waiting 2, 4, 8... ms in between. */
const BUSY_TRIES = 6;
/** What reading an entry fails with when it is gone or is not the kind read. Any other failure is thrown. */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
/** This process, with the clock origin it was started at; no later than `ps` would say. */
const me = () => ({ pid: process.pid, start: Math.round(performance.timeOrigin) });
const nonce = () => `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}`;

/** @param {Owner} owner */
function holderAlive({ pid, start }) {
  return (pid === process.pid && start === me().start) || keeperAlive({ pid, start });
}

/**
 * Whether the process that holds `owner`, or the tree it adopted, still runs. A start time
 * that cannot be read on either side falls back to the pid alone.
 * @param {Owner} owner
 */
export function ownerAlive(owner) {
  if (holderAlive(owner)) return true;
  const adopted = adoptedOf(owner);
  return adopted !== undefined && keeperAlive(adopted);
}

/**
 * The tree `owner` adopted, if any, as its lease file names it.
 * @param {Owner} owner
 * @returns {Keeper | undefined}
 */
function adoptedOf({ group, keeper }) {
  if (typeof group === "number") return { group };
  const named = /** @type {{ pid?: unknown, start?: unknown } | null | undefined} */ (keeper);
  if (typeof named?.pid === "number" && typeof named.start === "number") return { pid: named.pid, start: named.start };
  return undefined;
}

/**
 * The lease in the file at `file`, or undefined when it does not parse as one.
 * @param {string} file
 * @returns {Lease | undefined}
 */
function parse(file) {
  const text = unlessAbsent(() => readFileSync(file, "utf8"));
  if (text === undefined) return undefined;
  try {
    const lease = JSON.parse(text);
    return typeof lease?.pid === "number" && typeof lease.nonce === "string" ? lease : undefined;
  } catch {
    return undefined;
  }
}

/** The names in directory `dir`, or undefined when it is missing or not a directory. @param {string} dir */
const namesIn = (dir) => unlessAbsent(() => readdirSync(dir));

/**
 * `read()`, or undefined when what it reads is gone or is not the kind it reads. Any other
 * failure is thrown: a lease that cannot be read is not known to be dead.
 * @template T
 * @param {() => T} read
 */
function unlessAbsent(read) {
  try {
    return read();
  } catch (error) {
    if (ABSENT.has(codeOf(error))) return undefined;
    throw error;
  }
}

/**
 * The lease at `file`, or undefined when there is none or it does not parse.
 * @param {string} file
 * @returns {Lease | undefined}
 */
export function readLease(file) {
  for (const name of namesIn(file) ?? []) {
    const lease = parse(path.join(file, name));
    if (lease?.nonce === name) return lease;
  }
  return undefined;
}

/**
 * `adopt(keeper)` keeps a held lease live while the tree `keeper` names runs, after this
 * process ends. A number is a process group, as `{ group }` is.
 * @typedef {{ held: true, release: () => void, adopt: (keeper: number | Keeper) => void } | { held: false, holder: Lease | undefined }} Acquired
 */

/**
 * Takes the lease at `file` for this process, with `data` stored beside the owner.
 * Returns its release, or the live holder when another process has it.
 * @param {string} file
 * @param {Record<string, unknown>} [data]
 * @returns {Acquired}
 */
export function acquire(file, data = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const lease = { ...data, ...me(), nonce: nonce() };
    if (place(file, lease)) return { held: true, release: releaseOf(file, lease.nonce), adopt: adoptOf(file, lease) };
    const current = readLease(file);
    if (current && ownerAlive(current)) return { held: false, holder: current };
    if (!clearIfStale(file, current)) break;
  }
  return { held: false, holder: readLease(file) };
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * `acquire`, retried every few milliseconds with this thread blocked, until it holds or
 * `waitMs` has passed.
 * @param {string} file
 * @param {number} waitMs
 * @param {Record<string, unknown>} [data]
 * @returns {Acquired}
 */
export function acquireWithin(file, waitMs, data) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const taken = acquire(file, data);
    if (taken.held || Date.now() > deadline) return taken;
    Atomics.wait(pause, 0, 0, 5);
  }
}

/**
 * Puts `lease` at `file`, unless another lease is there. Returns whether it did.
 * @param {string} file
 * @param {Owner} lease
 */
function place(file, lease) {
  const tmp = `${file}.${lease.nonce}.tmp`;
  mkdirSync(tmp);
  let placed = false;
  try {
    writeFileSync(path.join(tmp, lease.nonce), JSON.stringify(lease));
    placed = renameDir(tmp, file);
  } finally {
    if (!placed) {
      unlinkQuiet(path.join(tmp, lease.nonce));
      rmdirQuiet(tmp);
    }
  }
  if (!placed) return false;
  // A cleaner that took the prepared directory for a killed taker's may have emptied it.
  if (existsQuiet(path.join(file, lease.nonce))) return true;
  rmdirQuiet(file);
  return false;
}

/** What `renameDir` throws inside its retries when a lease is at the target. */
const HELD = Symbol("held");

/**
 * Renames directory `from` to `to` unless something is there; returns whether it did. POSIX
 * rename replaces an empty directory and refuses one that holds anything. Windows refuses any
 * directory, even an empty one, with EPERM, and fails now and then while the entry is open.
 * So a busy failure looks at `to`: anything in it, or a file there, is taken; an empty
 * directory (a lease let go part way) is removed; then the rename is tried again.
 * @param {string} from
 * @param {string} to
 * @param {(from: string, to: string) => void} [rename] tests pass one that fails as Windows does
 */
export function renameDir(from, to, rename = renameSync) {
  try {
    whileBusy(() => {
      try {
        rename(from, to);
      } catch (error) {
        if (BUSY.has(codeOf(error))) {
          const names = namesIn(to);
          if (names ? names.length > 0 : existsQuiet(to)) throw HELD;
          if (names) rmdirQuiet(to);
        }
        throw error;
      }
    });
    return true;
  } catch (error) {
    if (error === HELD || TAKEN.has(codeOf(error))) return false;
    throw error;
  }
}

/**
 * `step()`, tried again after a short wait each time it fails busy, at most `BUSY_TRIES` times.
 * @template T
 * @param {() => T} step
 * @returns {T}
 */
export function whileBusy(step) {
  for (let tries = 1; ; tries++) {
    try {
      return step();
    } catch (error) {
      if (tries >= BUSY_TRIES || !BUSY.has(codeOf(error))) throw error;
      Atomics.wait(pause, 0, 0, 2 ** tries);
    }
  }
}

/** @param {unknown} error */
const codeOf = (error) => /** @type {NodeJS.ErrnoException} */ (error)?.code ?? "";

/**
 * Lets go of the lease with `nonce` at `file`, once, and leaves any later lease there alone.
 * @param {string} file
 * @param {string} nonce
 */
function releaseOf(file, nonce) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlinkQuiet(path.join(file, nonce));
    rmdirQuiet(file);
  };
}

/**
 * Rewrites the lease `lease` at `file` to name the tree `keeper`, while it is still there.
 * The new file is renamed over the old one, so a reader sees either whole. A process group
 * is written as `group`, the field every proctor version reads.
 * @param {string} file
 * @param {Lease} lease
 */
function adoptOf(file, lease) {
  return (/** @type {number | Keeper} */ keeper) => {
    const own = path.join(file, lease.nonce);
    if (!existsQuiet(own)) return;
    const adopted = typeof keeper === "number" ? { group: keeper } : "group" in keeper ? { group: keeper.group } : { keeper };
    const tmp = `${file}.${lease.nonce}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...lease, ...adopted }));
    try {
      whileBusy(() => renameSync(tmp, own));
    } catch (error) {
      unlinkQuiet(tmp);
      if (!ABSENT.has(codeOf(error))) throw error;
    }
  };
}

/**
 * Removes the lease at `file` if its holder is dead: `seen` (what the caller read) or, when
 * nothing there parses, what was left for longer than the grace period. Returns whether
 * `file` is now gone.
 * @param {string} file
 * @param {Lease | undefined} seen
 */
export function clearIfStale(file, seen) {
  const names = seen ? undefined : namesIn(file);
  if (seen) {
    if (ownerAlive(seen)) return !existsQuiet(file);
    // `seen` may predate an `adopt`. Its holder is the only writer of this nonce file and is
    // now dead, so what the file holds now is final: read it again before removing it.
    const final = parse(path.join(file, seen.nonce));
    if (final && ownerAlive(final)) return false;
    unlinkQuiet(path.join(file, seen.nonce));
    rmdirQuiet(file);
  } else if (names) {
    // An empty directory is a lease let go part way, and rmdir leaves a full one alone.
    // Anything else here that is not a lease is removed once it is old.
    if (names.length > 0 && !foreignAndOld(file)) return false;
    for (const name of names) {
      const entry = path.join(file, name);
      if (parse(entry)?.nonce !== name) rmSync(entry, { recursive: true, force: true });
    }
    rmdirQuiet(file);
  } else if (foreignAndOld(file)) {
    unlinkQuiet(file);
  }
  return !existsQuiet(file);
}

/** @param {string} file */
function foreignAndOld(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return Boolean(stat && Date.now() - stat.mtimeMs > FOREIGN_GRACE_MS);
}

/** @param {string} file */
function existsQuiet(file) {
  return statSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** Unlinks `file` unless it is gone or a directory has taken its place. @param {string} file */
function unlinkQuiet(file) {
  try {
    unlinkSync(file);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return;
    // Unlink refuses a directory with EISDIR, or EPERM on macOS, where EPERM can also be real.
    if ((code === "EISDIR" || code === "EPERM") && statSync(file, { throwIfNoEntry: false })?.isDirectory()) return;
    throw error;
  }
}

/** What rmdir fails with when the directory is gone, is not one, or still holds a lease. */
const KEPT = new Set(["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"]);

/** Removes directory `dir` if it is empty. @param {string} dir */
function rmdirQuiet(dir) {
  try {
    rmdirSync(dir);
  } catch (error) {
    if (!KEPT.has(codeOf(error))) throw error;
  }
}

/**
 * Whether `holder` still holds the lease at `file`: it has not let go, and it runs.
 * @param {string} file
 * @param {Owner} holder
 */
export function stillHeld(file, holder) {
  return readLease(file)?.nonce === holder.nonce && ownerAlive(holder);
}

/**
 * A snapshot counts even dead owners. It can show there is room, but
 * only a live check can prove the pool is full or remove a dead owner.
 * @param {string} dir
 * @param {(name: string) => boolean} keep
 * @param {"live" | "snapshot"} [mode]
 * @param {number} [verifyAt] Below this count, even counting dead leases leaves room.
 */
export function leaseEntries(dir, keep, mode = "live", verifyAt = 1) {
  const entries = [];
  for (const name of namesIn(dir) ?? []) {
    const file = path.join(dir, name);
    if (LEFTOVER.test(name)) {
      // Left beside one of these leases by a process killed while taking or clearing it.
      const of = name.replace(LEFTOVER, "");
      if (keep(of) && foreignAndOld(file)) rmSync(file, { recursive: true, force: true });
      continue;
    }
    if (!keep(name)) continue;
    const lease = readLease(file);
    if (lease) entries.push({ file, lease });
    else clearIfStale(file, lease);
  }
  if (mode === "snapshot" || entries.length < verifyAt) return entries;
  return liveEntries(entries);
}

/** @param {{file: string, lease: Lease}[]} entries */
export function liveEntries(entries) {
  if (entries.length > 1) checkStarts(entries.map(({ lease }) => lease));
  return entries.filter(({ file, lease }) => {
    if (ownerAlive(lease)) return true;
    clearIfStale(file, lease);
    return false;
  });
}

/**
 * @param {string} dir
 * @param {(name: string) => boolean} [keep]
 */
export function liveLeases(dir, keep = () => true) {
  return leaseEntries(dir, keep).map(({ lease }) => lease);
}

/** @param {{file: string, lease: Lease}} entry */
export function noncePath({ file, lease }) {
  return path.join(file, lease.nonce);
}

/**
 * After the original holder dies, rescan for a tree it may have adopted.
 * @param {ReturnType<typeof leaseEntries>} held
 */
export function holdersPresent(held) {
  if (!held.every((entry) => existsQuiet(noncePath(entry)))) return false;
  if (held.length > 1) checkStarts(held.map(({ lease }) => lease));
  return held.every(({ lease }) => holderAlive(lease));
}

/**
 * Watch a directory or the exact nonce files blocking a slot. A nonce missing
 * at watch installation means the release already happened. Keep the timer for
 * missed events, unavailable watches, cap changes and dead owners.
 * @param {string | string[]} target
 * @param {number} fallbackMs
 * @param {() => boolean} [stillBlocked]
 * @returns {Promise<boolean>} True for a change, false for a timed recheck.
 */
export async function waitForDirChange(target, fallbackMs, stillBlocked) {
  /** @type {import("node:fs").FSWatcher[]} */
  const watchers = [];
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let poll;
  try {
    return await new Promise((resolve, reject) => {
      timer = setInterval(() => {
        try {
          if (!stillBlocked?.()) resolve(false);
        } catch (error) {
          reject(error);
        }
      }, fallbackMs);
      // Bun on macOS often misses unlink events on individual files. Poll
      // just the nonce paths there, keeping identity and cap checks off this timer.
      if (Array.isArray(target) && process.platform === "darwin" && process.versions.bun) {
        poll = setInterval(() => {
          try {
            if (!target.every(existsQuiet)) resolve(true);
          } catch (error) {
            reject(error);
          }
        }, 4);
        return;
      }
      try {
        for (const file of typeof target === "string" ? [target] : target) {
          const watcher = watch(file, { persistent: false }, () => resolve(true));
          watchers.push(watcher);
          watcher.on("error", () => {});
        }
      } catch (error) {
        if (Array.isArray(target) && ABSENT.has(codeOf(error))) resolve(true);
      }
    });
  } finally {
    clearInterval(timer);
    clearInterval(poll);
    for (const watcher of watchers) watcher.close();
  }
}
