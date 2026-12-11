export type PressureTier = "normal" | "elevated" | "warn" | "critical";

export interface VmStatSample {
  pageSize: number;
  pagesFree: number;
  pagesInactive: number;
  pagesPurgeable: number;
  pagesWired: number;
  pagesCompressed: number;
  compressions: number;
  decompressions: number;
  swapins: number;
  swapouts: number;
}

export interface MemoryPressure {
  /** macOS XNU `kern.memorystatus_vm_pressure_level`: 1=normal, 2=warn, 4=critical. */
  level: number;
  tier: PressureTier;
  totalMemBytes: number;
  compressedBytes: number;
  compressedRatio: number;
  availRatio: number;
  swapoutsPerSec: number;
  compressionsPerSec: number;
  /** Legacy `kern.memorystatus_level` percentage, retained for telemetry continuity. */
  memFree: number | undefined;
}

export function parseVmStat(text: string): VmStatSample;

export function classifyPressure(input: {
  level?: number;
  compressedRatio?: number;
  swapoutsPerSec?: number;
  compressionsPerSec?: number;
}): PressureTier;

export function sampleMemoryPressure(options?: {
  home?: string;
  platform?: NodeJS.Platform;
  nowMs?: number;
}): MemoryPressure;

/** Returns a Go `GOMEMLIMIT` string (e.g. `"6GiB"`) unless `env.GOMEMLIMIT` is already set. */
export function goMemLimitFor(
  totalMemBytes: number,
  tier: PressureTier,
  env?: NodeJS.ProcessEnv,
): string | undefined;

/** Computes dynamic `--parallel=W` worker budget across active heavy jobs, physical RAM, and memory pressure. */
export function bunParallelFor(input: {
  cores: number;
  activeHeavy?: number;
  tier?: PressureTier;
  totalMemBytes?: number;
  env?: NodeJS.ProcessEnv;
}): number | undefined;

/** Auto-enables PGlite empty-initdb snapshots on >=32 GiB hosts unless memory pressure is critical. */
export function pgliteSnapEnabled(input?: {
  totalMemBytes?: number;
  tier?: PressureTier;
  env?: NodeJS.ProcessEnv;
}): boolean;

/**
 * From `ps -A -o pgid=,rss=,pcpu=` output, what the processes of one process group use right
 * now: resident memory in KB and CPU in cores (ps's recent-use average, 1.0 per busy core).
 */
export function groupUsage(psOut: string, pgid: number): { rssKb: number; cores: number };

/**
 * Samples a job's process group while it runs (after a second, then every `everyMs`, default
 * 5 s). The returned function stops sampling and gives the job's peak resident memory and its
 * mean CPU use in cores, or `{}` for a job that ended before the first sample. Processes the
 * job starts outside its group (a Docker container, a daemon) are not counted.
 */
export function watchUsage(pgid: number, options?: { everyMs?: number }): () => { peakRssMb?: number; avgCores?: number };
