// A lease is a directory that names the process holding it: inside is one file, named by a
// fresh nonce, holding that process's pid, its start time and any data the taker stored.
// Every lock-like path in proctor is one: slots and their queue, single-flight claims,
// active-job markers, store locks, warm-service users and the warm reaper.
//
// - Taking one renames a prepared sibling directory, already holding its nonce file, into
//   place. A rename never replaces a directory that holds anything, so the lease appears
//   whole or not at all and a held lease is never replaced.
// - A lease is live while a process with its pid runs and started no later than the lease
//   says, so a pid the system reused for a newer process never keeps a dead holder's lease
//   alive. A holder states its start as its own clock origin, so only another process's
//   lease costs a `ps` call. Threads of one process share its pid but not its clock origin
//   (Bun gives each worker its own), so a lease of our pid with another start is checked
//   with `ps` like anyone else's.
// - A holder can hand its lease to a process group it started (`adopt`): the lease then also
//   lives while any process of that group runs, so a job outlives a killed scheduler without
//   its slot or lock being taken from under it.
// - Letting go, and clearing a dead holder's lease, unlink only that holder's nonce file and
//   then remove the directory if it is empty. Whoever took the lease since owns another
//   nonce file, which keeps the directory and their lease in place. So a live lease is never
//   removed, without a guard: a process killed or stalled at any step leaves either its own
//   nonce file, which dies with it, or an empty directory, which the next taker replaces.
//
// Plain JS, checked by tsc: slots.js imports it, and Node runs slots.js from node_modules,
// where it does not strip types.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * `start` is the holder's start in epoch ms, or 0 when unknown; `group`, a process group it
 * started whose processes keep the lease live too.
 * @typedef {{ pid: number, start: number, nonce: string, group?: number }} Owner
 */
/** @typedef {Owner & Record<string, unknown>} Lease */

/** Something at a lease's path that is not a lease is left this long, in case it is being written, then cleared. */
const FOREIGN_GRACE_MS = 10_000;
/** What a killed taker leaves beside a lease: its prepared `<lease>.<nonce>.tmp`. */
const LEFTOVER = /\.\d+\.[0-9a-z]+\.[0-9a-z]+\.tmp$/;
/** What a rename onto a held lease fails with: a directory holding a nonce file, or a file that is no lease. */
const TAKEN = new Set(["ENOTEMPTY", "EEXIST", "ENOTDIR"]);
/** What reading an entry fails with when it is gone or is not the kind read. Any other failure is thrown. */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
/** How long a holder's start time, once checked, is trusted without asking `ps` again. */
const CHECKED_TTL_MS = 10_000;
/** `ps` prints whole seconds, so a holder's start can read up to this much later than it was. */
const PS_ROUNDING_MS = 1_000;
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";

/**
 * When the process with `pid` started, in epoch ms, or 0 when it is gone or `ps` is missing
 * or prints something else.
 * @param {number} pid
 */
function startOf(pid) {
  let out;
  try {
    out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
  } catch {
    return 0;
  }
  // "Fri Dec 11 09:36:23 2026"
  const m = /^\w{3} (\w{3}) +(\d+) (\d+):(\d+):(\d+) (\d+)$/.exec(out.trim());
  if (!m) return 0;
  const [, month = "", day, hour, minute, second, year] = m;
  return Date.UTC(Number(year), MONTHS.indexOf(month) / 3, Number(day), Number(hour), Number(minute), Number(second));
}

/** This process, with the clock origin it was started at; no later than `ps` would say. */
const me = () => ({ pid: process.pid, start: Math.round(performance.timeOrigin) });
const nonce = () => `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}`;

/** @type {Map<string, number>} */
const checked = new Map();

/**
 * Whether the process that holds `owner` still runs. A start time that cannot be read on
 * either side falls back to the pid alone.
 * @param {Owner} owner
 */
export function ownerAlive({ pid, start, group }) {
  return holderAlive(pid, start) || groupAlive(group);
}

/** @param {number} pid @param {number} start */
function holderAlive(pid, start) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EPERM") return false;
  }
  if (!start) return true;
  if (pid === process.pid && start === me().start) return true;
  const key = `${pid}\0${start}`;
  const until = checked.get(key);
  if (until !== undefined && until > Date.now()) return true;
  // A process that reused the pid started after the holder wrote its lease.
  const began = startOf(pid);
  if (began > start + PS_ROUNDING_MS) return false;
  checked.set(key, Date.now() + CHECKED_TTL_MS);
  return true;
}

/** Whether any process in process group `group` runs. @param {number | undefined} group */
function groupAlive(group) {
  if (!group || group < 0) return false;
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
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
    if (ABSENT.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) return undefined;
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
 * `adopt(group)` keeps a held lease live while process group `group` runs, after this process ends.
 * @typedef {{ held: true, release: () => void, adopt: (group: number) => void } | { held: false, holder: Lease | undefined }} Acquired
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
  try {
    writeFileSync(path.join(tmp, lease.nonce), JSON.stringify(lease));
    renameSync(tmp, file);
  } catch (error) {
    unlinkQuiet(path.join(tmp, lease.nonce));
    rmdirQuiet(tmp);
    if (TAKEN.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) return false;
    throw error;
  }
  // A cleaner that took the prepared directory for a killed taker's may have emptied it.
  if (existsQuiet(path.join(file, lease.nonce))) return true;
  rmdirQuiet(file);
  return false;
}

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
 * Rewrites the lease `lease` at `file` to name process group `group`, while it is still there.
 * The new file is renamed over the old one, so a reader sees either whole.
 * @param {string} file
 * @param {Lease} lease
 */
function adoptOf(file, lease) {
  return (/** @type {number} */ group) => {
    const own = path.join(file, lease.nonce);
    if (!existsQuiet(own)) return;
    const tmp = `${file}.${lease.nonce}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...lease, group }));
    try {
      renameSync(tmp, own);
    } catch (error) {
      unlinkQuiet(tmp);
      if (!ABSENT.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) throw error;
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
    const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? "";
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
    if (!KEPT.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) throw error;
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
 * The live leases in `dir` whose names pass `keep`, clearing dead holders' leases as it goes.
 * @param {string} dir
 * @param {(name: string) => boolean} [keep]
 * @returns {{ file: string, lease: Lease }[]}
 */
export function liveLeases(dir, keep = () => true) {
  /** @type {{ file: string, lease: Lease }[]} */
  const live = [];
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
    if (lease && ownerAlive(lease)) live.push({ file, lease });
    else clearIfStale(file, lease);
  }
  return live;
}
