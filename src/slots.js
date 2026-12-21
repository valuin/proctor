// A slot is a lease (lease.js) in `<root>`, `slot-0` to `slot-<n-1>`; a slot whose
// holder died (a killed run) is taken over.
//
// Waiters register in `<root>/queue/` with an estimated work priority (ms) so
// short jobs (e.g. single-file `bun test` or small Ekstazi diffs) jump ahead of
// queued full suites (SRPT) with anti-starvation aging.
//
// Plain JS: Playwright's config and specs run under Node, which does not strip
// types under node_modules. The types and docs are in slots.d.ts.
import { mkdirSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { acquire, liveLeases, waitForDirChange } from "./lease.js";

/**
 * Where every suite's slots live, so suites from different repositories share one budget.
 * proctor 0.1.0 kept slots of another shape in `proctor-e2e-slots`; a separate root keeps
 * either version from clearing the other's live slots while both are installed.
 */
export const SLOTS_ROOT = path.join(tmpdir(), "proctor-slots");

/** A quarter of the cores, at most 4. */
export const defaultSlotCount = () => Math.max(1, Math.min(4, availableParallelism() >> 2));

const DEFAULT_PRIORITY_MS = 30_000;
const AGING_HALF_LIFE_SEC = 30;
let waiterSeq = 0;

/** What a waiter's lease in `<root>/queue` holds: `takeSlot` writes it, `readQueue` reads it. */
const Waiter = v.object({
  id: v.string(),
  /** Estimated work in ms; lower runs first. */
  priority: v.pipe(v.number(), v.gtValue(0)),
  enqueuedAt: v.pipe(v.number(), v.finite()),
});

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
  const entries = liveLeases(queueDir, (name) => name.endsWith(".json"))
    .map(({ lease }) => lease)
    .filter((lease) => v.is(Waiter, lease))
    .map(({ id, priority, enqueuedAt }) => ({ id, priority, enqueuedAt, score: effectivePriority({ priority, enqueuedAt }, now) }));
  entries.sort((a, b) => a.score - b.score || a.enqueuedAt - b.enqueuedAt || a.id.localeCompare(b.id));
  return entries;
}

/**
 * Returns true if any live waiter is currently queued in `root`.
 * @param {string} [root]
 * @returns {boolean}
 */
export function hasQueuedWaiters(root = SLOTS_ROOT) {
  return readQueue(path.join(root, "queue"), Date.now()).length > 0;
}

/**
 * Counts currently held live slots (`slot-*`) in `root`.
 * @param {string} [root]
 * @returns {number}
 */
export function countHeldSlots(root = SLOTS_ROOT) {
  return liveLeases(root, (name) => /^slot-\d+$/.test(name)).length;
}

/** @typedef {import("./tree.js").Keeper} Keeper */
/** @typedef {(() => void) & { adopt: (keeper: number | Keeper) => void }} SlotRelease */
/** @type {SlotRelease} */
const noSlot = Object.assign(() => {}, { adopt: () => {} });

/**
 * Waits for one of `count` slots (default `defaultSlotCount()`; 0 turns the
 * budget off) and returns its release. Pass `priority` (estimated work in ms,
 * lower runs first) for SRPT ordering with anti-starvation aging.
 * @param {{ count?: number | (() => number), root?: string, priority?: number, ready?: () => boolean }} [options]
 * Every held slot counts against `count`, also one above a cap that has since shrunk.
 * @returns {Promise<SlotRelease>}
 */
export async function takeSlot({ count = defaultSlotCount(), root = SLOTS_ROOT, priority = DEFAULT_PRIORITY_MS, ready } = {}) {
  const countNow = typeof count === "function" ? count : () => count;
  if (countNow() === 0) return noSlot;
  mkdirSync(root, { recursive: true });
  const queueDir = path.join(root, "queue");
  const normalizedPriority = Number.isFinite(priority) && priority > 0 ? priority : DEFAULT_PRIORITY_MS;
  const enqueuedAt = Date.now();
  const id = `${process.pid}-${++waiterSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const waiterFile = path.join(queueDir, `${id}.json`);
  /** @type {(() => void) | undefined} */
  let registered;

  const unregister = () => {
    registered?.();
    registered = undefined;
  };
  const onExit = () => unregister();

  try {
    for (;;) {
      const n = countNow();
      const now = Date.now();
      const queue = readQueue(queueDir, now);
      const myRank = registered ? queue.findIndex((e) => e.id === id) : -1;
      const myScore = effectivePriority({ priority: normalizedPriority, enqueuedAt }, now);
      const freeEst = Math.max(0, n - countHeldSlots(root));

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

      if (canTry && freeEst > 0 && (!ready || ready())) {
        // Start at a random slot so equal-priority waiters don't all race for slot 0.
        const offset = Math.floor(Math.random() * n);
        for (let i = 0; i < n; i++) {
          const slot = path.join(root, `slot-${(offset + i) % n}`);
          const taken = acquire(slot);
          if (!taken.held) continue;
          // Another taker may have filled the cap since it was counted: then let go and wait.
          if (countHeldSlots(root) > n) {
            taken.release();
            break;
          }
          unregister();
          return Object.assign(taken.release, { adopt: taken.adopt });
        }
      }

      if (!registered) {
        /** @satisfies {v.InferInput<typeof Waiter>} */
        const data = { id, priority: normalizedPriority, enqueuedAt };
        const waiter = acquire(waiterFile, data);
        registered = waiter.held ? waiter.release : () => {};
        process.once("exit", onExit);
      }

      await waitForDirChange(root, 40 + Math.random() * 40);
    }
  } finally {
    process.off("exit", onExit);
    unregister();
  }
}
