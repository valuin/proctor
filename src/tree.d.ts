/**
 * The process tree: a command and every process it starts. Stopping the tree stops all of them,
 * and the tree keeps running after the process that started it ends, so a job keeps its slot
 * when the scheduler is killed.
 */
import type { Readable } from "node:stream";

/** What keeps a lease alive while a tree runs. Pass it to a lease's `adopt`. */
export type Keeper = { group: number } | { pid: number; start: number };

/** `throttled` is the share of looks, 0 to 1, that found the tree at macOS background priority; absent when none did. */
export type TreeUsage = { peakRssMb?: number; avgCores?: number; throttled?: number };

export type TreeExit = { code: number | null; signal: NodeJS.Signals | null; usage: TreeUsage };

export type Tree = {
  /** Set when `spawnTree` returns, undefined when the command could not start. Adopt it before awaiting `exited`. */
  keeper: Keeper | undefined;
  /** The command's output when `stdio` is "pipe", else null. */
  stdout: Readable | null;
  stderr: Readable | null;
  /** Settles once the tree has exited and its output has closed. A start failure settles with code 127. */
  exited: Promise<TreeExit>;
  /**
   * Asks the tree to stop. POSIX sends `signal` to the group. Windows has no signals for a
   * detached tree: any signal asks the helper to stop the tree gracefully, then ends the job.
   */
  stop(signal?: NodeJS.Signals): void;
};

export type TreeOptions = {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** "inherit" passes this process's stdio through; "pipe" exposes stdout and stderr (stdin stays inherited); "ignore" connects all three to nothing. */
  stdio: "inherit" | "pipe" | "ignore";
  /** Report peak memory and mean cores in `exited`. */
  usage?: boolean;
  /** Asked while the tree runs: true puts its processes that macOS runs in the background back at normal priority. */
  lift?: (() => boolean) | undefined;
};

/** Starts `argv` as a tree. Resolves `.cmd`/`.bat` and PATHEXT on Windows; never needs `shell: true`. */
export function spawnTree(argv: string[], options: TreeOptions): Tree;

/** The scheduler priority `ps` shows for a process macOS runs in the background (darwin-background). */
export const BACKGROUND_PRI: number;

/** Whether the tree `keeper` names still runs. Synchronous and cheap enough for lease polling. */
export function keeperAlive(keeper: Keeper): boolean;

/** Populate the process start cache for a group of lease owners. */
export function checkStarts(owners: { pid: number; start: number }[]): void;

/** Sample priority while checking the identities needed for the run log. */
export function processSnapshotAsync(owners: { pid: number; start: number }[]): Promise<{ pri?: number }>;

/** When process `pid` started, in epoch ms, or 0 when it is gone or cannot be read. */
export function startOf(pid: number): number;
