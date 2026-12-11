import type { GitPlace } from "./runs.d.ts";

export type CasMode = "on" | "off" | "shadow" | "force";
export type GateTier = "inner" | "gate";

export interface CasVerdict {
  v?: number;
  key?: string;
  cmd: string;
  repo: string | undefined;
  tier: GateTier;
  exit: number;
  ms: number;
  at?: string;
  stdout: Buffer;
  stderr: Buffer;
}

export function verdictsDir(env?: NodeJS.ProcessEnv): string;
export function casModeOf(env?: NodeJS.ProcessEnv): CasMode;
export function tierOf(argv: string[], env?: NodeJS.ProcessEnv): GateTier;
export function casEligible(argv: string[], env?: NodeJS.ProcessEnv): boolean;
export function computeCasKey(input: {
  argv: string[];
  cwd: string;
  place: GitPlace | undefined;
  tier?: GateTier;
  /** Defaults to process.env. Session-specific variables are left out of the key. */
  env?: NodeJS.ProcessEnv;
  /** For a remote run, the line its program printed for `--runtime`, keyed in place of this machine's runtime. */
  remote?: string;
}): Promise<string | undefined>;
/**
 * Copies a git index file and keeps its modification time. Git trusts a file's saved size and
 * time unless the file changed in or after the second its index was written, and reads that
 * second from the index file's own time. A copy stamped with the time of copying would let an
 * edit that kept the file's size, made in that second, pass as unchanged.
 */
export function copyIndex(from: string, to: string): void;
/** The environment as the key sees it: sorted `NAME=value` pairs without volatile variables. */
export function envForKey(env?: NodeJS.ProcessEnv): string;
/**
 * The gitignored paths a check can read but the working-tree hash leaves out, relative to
 * `worktree`: `files` (`.env` files, generated sources, build output) and `installs`
 * (each `node_modules/` folder). Hidden and report folders are left out.
 */
export function ignoredInputs(worktree: string): Promise<{ files: string[]; installs: string[] }>;
export function ignoredInputsHash(worktree: string): Promise<string>;
/**
 * Claims the right to run a missed key, so identical concurrent runs execute once.
 * A dead holder's claim is taken over. `holder` is the live leader's pid.
 */
export function claimRun(dir: string, key: string): { leader: boolean; holder?: number };
/** Releases this process's claim on a key, leaving another holder's claim alone. */
export function releaseRun(dir: string, key: string): void;
export function runIsLive(holder: number): boolean;
/**
 * Rerun one cache hit in every N instead of replaying it, and log whether the
 * real run agreed (`PROCTOR_CAS_VERIFY`, default 10; 0 never reruns).
 */
export function verifyEveryOf(env?: NodeJS.ProcessEnv): number;
/** Removes a saved verdict, after a rerun showed its key no longer means a pass. */
export function dropVerdict(dir: string, key: string): void;
export function readVerdict(dir: string, key: string): CasVerdict | undefined;
export function writeVerdict(dir: string, key: string, verdict: CasVerdict): boolean;
export function verdictStats(dir: string): { count: number; totalBytes: number; dir: string };
export function clearVerdicts(dir: string): number;
export function pruneLogs(logsDir: string, options?: { maxFiles?: number }): void;
