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

import { acquire, holdersPresent, leaseEntries, liveEntries, noncePath, waitForDirChange } from "./lease.js";

export const SLOTS_ROOT = path.join(tmpdir(), "proctor-slots");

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
 * @param {string} queueDir
 * @param {number} now
 * @param {"live" | "snapshot"} [mode]
 */
function readQueue(queueDir, now, mode = "live") {
  const entries = leaseEntries(queueDir, (name) => name.endsWith(".json"), mode).flatMap((entry) => {
    const waiter = entry.lease;
    if (!v.is(Waiter, waiter)) return [];
    return [{ entry, id: waiter.id, enqueuedAt: waiter.enqueuedAt, score: effectivePriority(waiter, now) }];
  });
  entries.sort((a, b) => a.score - b.score || a.enqueuedAt - b.enqueuedAt || a.id.localeCompare(b.id));
  return entries;
}

/**
 * Only the first waiters entitled to the vacancies can block admission. Watch
 * their releases and any occupied slots that could add another vacancy.
 * @param {string} queueDir
 * @param {ReturnType<typeof leaseEntries>} held
 * @param {number} count
 * @param {v.InferInput<typeof Waiter>} me
 * @param {"live" | "snapshot"} mode
 */
function blockers(queueDir, held, count, me, mode) {
  const free = count - held.length;
  if (free <= 0) return held;
  const now = Date.now();
  const queue = readQueue(queueDir, now, mode);
  const rank = queue.findIndex((e) => e.id === me.id);
  const score = effectivePriority(me, now);
  // Before registration only strictly higher priorities go first.
  const ahead = rank >= 0 ? rank : queue.filter((e) => e.score < score).length;
  if (ahead < free) return undefined;
  // An unverified dead holder must not give a waiter the last vacancy.
  if (mode === "live" && ahead < count && liveEntries(held).length + ahead < count) return undefined;
  return held.concat(queue.slice(0, free).map(({ entry }) => entry));
}

/**
 * @param {string} [root]
 * @returns {boolean}
 */
export function hasQueuedWaiters(root = SLOTS_ROOT) {
  return readQueue(path.join(root, "queue"), Date.now()).length > 0;
}

/**
 * @param {string} [root]
 * @returns {number}
 */
export function countHeldSlots(root = SLOTS_ROOT) {
  return leaseEntries(root, isSlot).length;
}

/** @param {string} name */
const isSlot = (name) => /^slot-\d+$/.test(name);

/** @typedef {import("./tree.js").Keeper} Keeper */
/** @typedef {(() => void) & { adopt: (keeper: number | Keeper) => void }} SlotRelease */
/** @type {SlotRelease} */
const noSlot = Object.assign(() => {}, { adopt: () => {} });

/**
 * @param {string} root
 * @param {number} n
 * @param {ReturnType<typeof leaseEntries>} held
 */
function claimSlot(root, n, held) {
  // Start at a random slot so equal-priority waiters don't all race for slot 0.
  const offset = Math.floor(Math.random() * n);
  for (let i = 0; i < n; i++) {
    const slot = path.join(root, `slot-${(offset + i) % n}`);
    if (held.some(({ file }) => file === slot)) continue;
    const taken = acquire(slot);
    if (!taken.held) continue;
    // Another taker may have filled the cap since it was counted: then let go and wait.
    if (leaseEntries(root, isSlot, "live", n + 1).length > n) {
      taken.release();
      break;
    }
    return Object.assign(taken.release, { adopt: taken.adopt });
  }
  return undefined;
}

/**
 * @param {{ count?: number | (() => number), root?: string, priority?: number, ready?: () => boolean, onFull?: (() => SlotRelease | undefined) | undefined }} [options]
 * Every held slot counts against `count`, also one above a cap that has since shrunk.
 * @returns {Promise<SlotRelease>}
 */
export async function takeSlot({ count = defaultSlotCount(), root = SLOTS_ROOT, priority = DEFAULT_PRIORITY_MS, ready, onFull } = {}) {
  const countNow = typeof count === "function" ? count : () => count;
  if (countNow() === 0) return noSlot;
  mkdirSync(root, { recursive: true });
  const queueDir = path.join(root, "queue");
  const normalizedPriority = Number.isFinite(priority) && priority > 0 ? priority : DEFAULT_PRIORITY_MS;
  const enqueuedAt = Date.now();
  const id = `${process.pid}-${++waiterSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const data = { id, priority: normalizedPriority, enqueuedAt };
  const waiterFile = path.join(queueDir, `${id}.json`);
  /** @type {(() => void) | undefined} */
  let registered;
  /** @type {"live" | "snapshot"} */
  let mode = "live";

  const unregister = () => {
    registered?.();
    registered = undefined;
  };

  try {
    for (;;) {
      const n = countNow();
      const held = leaseEntries(root, isSlot, mode, n);
      // Only the first, live census can admit alternate work. Never
      // borrow against stale snapshots, a shrinking cap or queued priority.
      if (onFull && !registered && held.length === n && !ready) {
        const release = onFull();
        if (release) return release;
      }
      const waitingOn = blockers(queueDir, held, n, data, mode);
      if (!waitingOn && (!ready || ready())) {
        const release = claimSlot(root, n, held);
        if (release) return release;
      }

      if (!registered) {
        const waiter = acquire(waiterFile, data);
        registered = waiter.held ? waiter.release : () => {};
        process.once("exit", unregister);
      }

      // After a change, stale entries can only delay contention. Verify on
      // timeout and always confirm the live cap after acquiring a slot.
      const changes = waitingOn ? waitingOn.map(noncePath) : root;
      const changed = await waitForDirChange(changes, 40 + Math.random() * 40, () =>
        held.length >= countNow() && holdersPresent(held),
      );
      mode = changed ? "snapshot" : "live";
    }
  } finally {
    process.off("exit", unregister);
    unregister();
  }
}
