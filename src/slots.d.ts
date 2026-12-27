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
  ready?: () => boolean;
  /** Try a separate lease once, only if every slot is held on arrival. */
  onFull?: (() => SlotRelease | undefined) | undefined;
}): Promise<SlotRelease>;

/**
 * What keeps a slot held after the process that took it ends: a process group (`{ group }`, or
 * the group's number) or one process (`{ pid, start }`, start in epoch ms). The same type as
 * `Keeper` in tree.d.ts, written out because only this file ships as the package's types.
 */
export type SlotKeeper = number | { group: number } | { pid: number; start: number };

/** Lets go of a slot. `adopt(keeper)` keeps it held while the tree `keeper` names runs, after this process ends. */
export type SlotRelease = (() => void) & { adopt(keeper: SlotKeeper): void };
