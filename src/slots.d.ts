/**
 * A machine-wide budget of running verification jobs, shared by every suite on
 * the machine. Waiters are admitted by aged Shortest Remaining Processing Time
 * (SRPT) so short single-file checks jump ahead of queued full suites without
 * starving long jobs.
 */

/** Where every suite's slots live, so suites from different repositories share one budget. */
export const SLOTS_ROOT: string;

/** A quarter of the cores, at most 4. */
export function defaultSlotCount(): number;

/** Aged SRPT priority score (lower runs first). */
export function effectivePriority(entry: { priority: number; enqueuedAt: number }, now: number): number;

/** Returns true if any live waiter is currently queued in `root`. */
export function hasQueuedWaiters(root?: string): boolean;

/** Counts currently held live slots (`slot-*`) in `root`. */
export function countHeldSlots(root?: string): number;

/**
 * Waits for one of `count` slots (default `defaultSlotCount()`; 0 turns the
 * budget off) and returns its release. Pass `priority` (estimated work in ms,
 * lower runs first) for SRPT ordering with anti-starvation aging.
 */
export function takeSlot(options?: {
  count?: number | (() => number);
  root?: string;
  priority?: number;
}): Promise<SlotRelease>;

/** Lets go of a slot. `adopt(group)` keeps it held while process group `group` runs, after this process ends. */
export type SlotRelease = (() => void) & { adopt(group: number): void };
