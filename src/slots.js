// A slot is a directory, since `mkdir` is atomic on every filesystem; the holder
// writes its pid, and a slot whose holder died (a killed run) is taken over.
//
// Waiters register in `<root>/queue/` with an estimated work priority (ms) so
// short jobs (e.g. single-file `bun test` or small Ekstazi diffs) jump ahead of
// queued full suites (SRPT) with anti-starvation aging.
//
// Plain JS: Playwright's config and specs run under Node, which does not strip
// types under node_modules. The types and docs are in slots.d.ts.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

/** @type {import("./slots.d.ts").SLOTS_ROOT} */
export const SLOTS_ROOT = path.join(tmpdir(), "proctor-e2e-slots");

/** @type {import("./slots.d.ts").defaultSlotCount} */
export const defaultSlotCount = () => Math.max(1, Math.min(4, availableParallelism() >> 2));

const DEFAULT_PRIORITY_MS = 30_000;
const AGING_HALF_LIFE_SEC = 30;
let waiterSeq = 0;

/** @param {number} pid */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return String(error).includes("EPERM");
  }
};

/** @param {string} slot */
function tryTake(slot) {
  try {
    mkdirSync(slot, { recursive: false });
  } catch {
    let holder = 0;
    try {
      holder = Number(readFileSync(path.join(slot, "pid"), "utf8"));
    } catch {
      // Released in between, or just taken and its pid not written yet; a pid
      // still missing after seconds belongs to a holder that died in between.
      const stale = statSync(slot, { throwIfNoEntry: false });
      if (stale && Date.now() - stale.mtimeMs > 10_000) rmSync(slot, { recursive: true, force: true });
      return false;
    }
    if (!holder || alive(holder)) return false;
    rmSync(slot, { recursive: true, force: true });
    return false;
  }
  writeFileSync(path.join(slot, "pid"), String(process.pid));
  return true;
}

/**
 * Aged SRPT score (lower runs first). Waiting 30 s halves effective priority,
 * bounding worst-case wait so long suites never starve under continuous short jobs.
 * @param {{ priority: number, enqueuedAt: number }} entry
 * @param {number} now
 */
export function effectivePriority(entry, now) {
  const waitedSec = Math.max(0, (now - entry.enqueuedAt) / 1000);
  return entry.priority / (1 + waitedSec / AGING_HALF_LIFE_SEC);
}

/**
 * Lists live waiters ordered by aged SRPT priority (tie-broken by enqueue time, then id)
 * and prunes dead-process waiter files.
 * @param {string} queueDir
 * @param {number} now
 */
function readQueue(queueDir, now) {
  /** @type {{ id: string, pid: number, priority: number, enqueuedAt: number, score: number }[]} */
  const entries = [];
  let names;
  try {
    names = readdirSync(queueDir);
  } catch {
    return entries;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(queueDir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed?.pid !== "number" || !alive(parsed.pid)) {
        rmSync(file, { force: true });
        continue;
      }
      const priority = Number.isFinite(parsed.priority) && parsed.priority > 0 ? parsed.priority : DEFAULT_PRIORITY_MS;
      const enqueuedAt = Number.isFinite(parsed.enqueuedAt) ? parsed.enqueuedAt : now;
      entries.push({
        id: String(parsed.id ?? name),
        pid: parsed.pid,
        priority,
        enqueuedAt,
        score: effectivePriority({ priority, enqueuedAt }, now),
      });
    } catch {
      const stale = statSync(file, { throwIfNoEntry: false });
      if (stale && now - stale.mtimeMs > 10_000) rmSync(file, { force: true });
    }
  }
  entries.sort((a, b) => a.score - b.score || a.enqueuedAt - b.enqueuedAt || a.id.localeCompare(b.id));
  return entries;
}

/** Counts currently live held slots in `root` for `0..n-1`. @param {string} root @param {number} n */
function freeSlotEstimate(root, n) {
  let held = 0;
  for (let i = 0; i < n; i++) {
    const slot = path.join(root, `slot-${i}`);
    try {
      const holder = Number(readFileSync(path.join(slot, "pid"), "utf8"));
      if (holder > 0 && alive(holder)) held++;
    } catch {
      // Free or being created.
    }
  }
  return Math.max(0, n - held);
}

/** @type {import("./slots.d.ts").hasQueuedWaiters} */
export function hasQueuedWaiters(root = SLOTS_ROOT) {
  return readQueue(path.join(root, "queue"), Date.now()).length > 0;
}

/** @type {import("./slots.d.ts").countHeldSlots} */
export function countHeldSlots(root = SLOTS_ROOT) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let held = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("slot-")) continue;
    try {
      const holder = Number(readFileSync(path.join(root, entry.name, "pid"), "utf8"));
      if (holder > 0 && alive(holder)) held++;
    } catch {
      // Slot released or pid file being written right now.
    }
  }
  return held;
}

/** @type {import("./slots.d.ts").takeSlot} */
export async function takeSlot({ count = defaultSlotCount(), root = SLOTS_ROOT, priority = DEFAULT_PRIORITY_MS } = {}) {
  const countNow = typeof count === "function" ? count : () => count;
  if (countNow() === 0) return () => {};
  mkdirSync(root, { recursive: true });
  const queueDir = path.join(root, "queue");
  const normalizedPriority = Number.isFinite(priority) && priority > 0 ? priority : DEFAULT_PRIORITY_MS;
  const enqueuedAt = Date.now();
  const id = `${process.pid}-${++waiterSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const waiterFile = path.join(queueDir, `${id}.json`);
  let registered = false;

  const unregister = () => {
    if (!registered) return;
    registered = false;
    rmSync(waiterFile, { force: true });
  };
  const onExit = () => unregister();

  try {
    for (;;) {
      const n = countNow();
      const now = Date.now();
      const queue = readQueue(queueDir, now);
      const myRank = registered ? queue.findIndex((e) => e.id === id) : -1;
      const myScore = effectivePriority({ priority: normalizedPriority, enqueuedAt }, now);
      const freeEst = freeSlotEstimate(root, n);

      // Only contend for a slot if no strictly higher-priority live waiter is ahead of us
      // (or there are enough free slots for everyone ahead of us too).
      let canTry = false;
      if (queue.length === 0) {
        canTry = true;
      } else if (registered && myRank >= 0) {
        canTry = myRank === 0 || myRank < freeEst;
      } else {
        const ahead = queue.filter((e) => e.score < myScore).length;
        canTry = ahead === 0 || ahead < freeEst;
      }

      if (canTry) {
        // Start at a random slot so equal-priority waiters don't all race for slot 0.
        const offset = Math.floor(Math.random() * n);
        for (let i = 0; i < n; i++) {
          const slot = path.join(root, `slot-${(offset + i) % n}`);
          if (tryTake(slot)) {
            unregister();
            return () => rmSync(slot, { recursive: true, force: true });
          }
        }
      }

      if (!registered) {
        mkdirSync(queueDir, { recursive: true });
        writeFileSync(waiterFile, JSON.stringify({ id, pid: process.pid, priority: normalizedPriority, enqueuedAt }));
        registered = true;
        process.once("exit", onExit);
      }

      await new Promise((resolve) => setTimeout(resolve, 40 + Math.random() * 40));
    }
  } finally {
    process.off("exit", onExit);
    unregister();
  }
}
