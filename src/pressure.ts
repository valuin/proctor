// Real macOS XNU memory pressure signals and dynamic worker/Go memory budgeting.
//
// Replaces the broken `kern.memorystatus_level` check (which stayed >=36% even
// under 8.5 GiB of compressor load and heavy swapping) with:
//   - `kern.memorystatus_vm_pressure_level` (1=normal, 2=warn, 4=critical)
//   - `vm_stat` compressor occupancy ratio and swapout/compression delta rates
//
import { execFileSync } from "node:child_process";
import { totalmem } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { configOf } from "./config.ts";
import { updateJson } from "./store.ts";

const VmSample = v.object({ at: v.number(), swapouts: v.number(), compressions: v.number() });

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

export function parseVmStat(text: string): VmStatSample {
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  const read = (label: string) => {
    const re = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s+(\\d+)\\.?`, "m");
    const m = text.match(re);
    return m ? Number(m[1]) : 0;
  };
  return {
    pageSize,
    pagesFree: read("Pages free"),
    pagesInactive: read("Pages inactive"),
    pagesPurgeable: read("Pages purgeable"),
    pagesWired: read("Pages wired down"),
    pagesCompressed: read("Pages occupied by compressor"),
    compressions: read("Compressions"),
    decompressions: read("Decompressions"),
    swapins: read("Swapins"),
    swapouts: read("Swapouts"),
  };
}

export function classifyPressure({
  level = 1,
  compressedRatio = 0,
  swapoutsPerSec = 0,
  compressionsPerSec = 0,
}: {
  level?: number;
  compressedRatio?: number;
  swapoutsPerSec?: number;
  compressionsPerSec?: number;
}): PressureTier {
  if (level >= 4 || compressedRatio >= 0.35 || swapoutsPerSec >= 500) return "critical";
  if (level >= 2 || compressedRatio >= 0.22 || swapoutsPerSec >= 100) return "warn";
  if (compressedRatio >= 0.14 || swapoutsPerSec >= 20 || compressionsPerSec >= 2000) return "elevated";
  return "normal";
}

export function sampleMemoryPressure({
  home,
  platform = process.platform,
  nowMs = Date.now(),
}: { home?: string; platform?: NodeJS.Platform; nowMs?: number } = {}): MemoryPressure {
  const totalMemBytes = totalmem();
  if (platform !== "darwin") {
    return {
      level: 1,
      tier: "normal",
      totalMemBytes,
      compressedBytes: 0,
      compressedRatio: 0,
      availRatio: 1,
      swapoutsPerSec: 0,
      compressionsPerSec: 0,
      memFree: undefined,
    };
  }

  let level = 1;
  let memFree: number | undefined;
  let sysTotal = totalMemBytes;
  try {
    const out = execFileSync(
      "sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level", "hw.memsize"],
      { encoding: "utf8", timeout: 1_500 },
    )
      .trim()
      .split("\n");
    const parsedLevel = Number(out[0]);
    const parsedFree = Number(out[1]);
    const parsedMem = Number(out[2]);
    if (Number.isFinite(parsedLevel)) level = parsedLevel;
    if (Number.isFinite(parsedFree)) memFree = parsedFree;
    if (Number.isFinite(parsedMem) && parsedMem > 0) sysTotal = parsedMem;
  } catch {
    // Keep defaults when sysctl is unavailable.
  }

  let compressedBytes = 0;
  let compressedRatio = 0;
  let availRatio = 1;
  let swapoutsPerSec = 0;
  let compressionsPerSec = 0;

  try {
    const vmText = execFileSync("vm_stat", [], { encoding: "utf8", timeout: 1_500 });
    const vm = parseVmStat(vmText);
    compressedBytes = vm.pagesCompressed * vm.pageSize;
    compressedRatio = sysTotal > 0 ? compressedBytes / sysTotal : 0;
    const reclaimableBytes = (vm.pagesFree + vm.pagesInactive + vm.pagesPurgeable) * vm.pageSize;
    availRatio = sysTotal > 0 ? Math.min(1, reclaimableBytes / sysTotal) : 1;

    if (home) {
      try {
        // Rates are the change since the previous sample, by any process.
        updateJson(path.join(home, "vm_stat_prev.json"), VmSample, (prev) => {
          const dtSec = prev ? (nowMs - prev.at) / 1000 : 0;
          if (prev && dtSec > 0.2 && dtSec <= 300) {
            if (vm.swapouts >= prev.swapouts) swapoutsPerSec = (vm.swapouts - prev.swapouts) / dtSec;
            if (vm.compressions >= prev.compressions) compressionsPerSec = (vm.compressions - prev.compressions) / dtSec;
          }
          return { at: nowMs, swapouts: vm.swapouts, compressions: vm.compressions };
        });
      } catch {
        // Best-effort delta persistence.
      }
    }
  } catch {
    // Fallback to sysctl level only.
  }

  const tier = classifyPressure({ level, compressedRatio, swapoutsPerSec, compressionsPerSec });
  return {
    level,
    tier,
    totalMemBytes: sysTotal,
    compressedBytes,
    compressedRatio: Number(compressedRatio.toFixed(4)),
    availRatio: Number(availRatio.toFixed(4)),
    swapoutsPerSec: Number(swapoutsPerSec.toFixed(1)),
    compressionsPerSec: Number(compressionsPerSec.toFixed(1)),
    memFree,
  };
}

/** Returns a Go `GOMEMLIMIT` string (e.g. `"6GiB"`) unless `env.GOMEMLIMIT` is already set. */
export function goMemLimitFor(totalMemBytes: number, tier: PressureTier, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.GOMEMLIMIT) return undefined;
  const totalGiB = Math.max(4, Math.floor(totalMemBytes / 1024 ** 3));
  let gib: number;
  if (tier === "critical") gib = totalGiB <= 16 ? 1 : 2;
  else if (tier === "warn") gib = Math.min(4, Math.max(1, Math.floor(totalGiB / 12)));
  else if (tier === "elevated") gib = Math.min(6, Math.max(2, Math.floor(totalGiB / 8)));
  else gib = Math.min(8, Math.max(2, Math.floor(totalGiB / 6)));
  return `${gib}GiB`;
}

/** Computes dynamic `--parallel=W` worker budget across active heavy jobs, physical RAM, and memory pressure. */
export function bunParallelFor({
  cores,
  activeHeavy = 0,
  tier = "normal",
  totalMemBytes,
  env = process.env,
}: {
  cores: number;
  activeHeavy?: number;
  tier?: PressureTier;
  totalMemBytes?: number;
  env?: NodeJS.ProcessEnv;
}): number | undefined {
  const fixed = configOf(env).PROCTOR_PARALLEL;
  if (fixed === 0) return undefined;
  if (fixed !== "auto") return fixed;
  const memBudget =
    typeof totalMemBytes === "number" && Number.isFinite(totalMemBytes) && totalMemBytes > 0
      ? Math.max(2, Math.floor(totalMemBytes / (5 * 1024 ** 3)))
      : 8;
  const baseBudget = Math.max(2, Math.min(8, Math.floor(cores / 2), memBudget));
  let totalBudget = baseBudget;
  let maxPerJob = Math.min(6, baseBudget);
  if (tier === "critical") {
    totalBudget = 2;
    maxPerJob = 1;
  } else if (tier === "warn") {
    totalBudget = Math.min(4, baseBudget);
    maxPerJob = 2;
  } else if (tier === "elevated") {
    totalBudget = Math.min(6, baseBudget);
    maxPerJob = 4;
  }
  const concurrent = Math.max(1, activeHeavy + 1);
  return Math.max(1, Math.min(maxPerJob, Math.floor(totalBudget / concurrent)));
}

const PGLITE_SNAP_MIN_BYTES = 32 * 1024 ** 3;

/**
 * Decides whether the lazy PGlite empty-initdb snapshot preload should run.
 * Defaults to `auto`: enabled on >=32 GiB machines (unless memory pressure is
 * critical), opt-in via `PROCTOR_PGLITE_SNAP=on` on smaller laptops.
 */
export function pgliteSnapEnabled({
  totalMemBytes = totalmem(),
  tier = "normal",
  env = process.env,
}: { totalMemBytes?: number; tier?: PressureTier; env?: NodeJS.ProcessEnv } = {}): boolean {
  const mode = configOf(env).PROCTOR_PGLITE_SNAP;
  if (mode !== "auto") return mode;
  return totalMemBytes >= PGLITE_SNAP_MIN_BYTES && tier !== "critical";
}

/**
 * One `ps` call for both telemetry fields: the CPU% every process on the machine
 * uses before a job starts, and this process's scheduling priority as `ps`
 * shows it (31 normal, 20 utility, 4 background).
 */
export function processSnapshot(): { machineCpu?: number; pri?: number } {
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,pri=,pcpu="], { encoding: "utf8", timeout: 1_500 });
    let cpu = 0;
    let pri: number | undefined;
    for (const line of out.split("\n")) {
      const [pid, p, pcpu] = line.trim().split(/\s+/).map(Number);
      cpu += pcpu || 0;
      if (pid === process.pid) pri = p;
    }
    return { machineCpu: Math.round(cpu), pri };
  } catch {
    return {};
  }
}
