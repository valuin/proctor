// Real macOS XNU memory pressure signals and dynamic worker/Go memory budgeting.
import { execFileSync } from "node:child_process";
import { totalmem } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { configOf } from "./config.ts";
import { readJson, writeAtomic } from "./store.ts";
import { BACKGROUND_PRI } from "./tree.js";

export type PressureTier = "normal" | "elevated" | "warn" | "critical";

const PressureCache = v.object({
  at: v.number(),
  swapouts: v.number(),
  compressions: v.number(),
  level: v.number(),
  tier: v.picklist(["normal", "elevated", "warn", "critical"]),
  totalMemBytes: v.number(),
  compressedRatio: v.number(),
  swapoutsPerSec: v.number(),
  compressionsPerSec: v.number(),
  memFree: v.optional(v.number()),
});
const PRESSURE_TTL_MS = 1_500;
const ELEVATED_COMPRESSIONS_PER_SEC = 2_000;
let lastPressure: { home: string; at: number; value: MemoryPressure } | undefined;

type MemoryPressure = Omit<v.InferOutput<typeof PressureCache>, "at" | "swapouts" | "compressions">;

export function parseVmStat(text: string) {
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const read = (label: string) => {
    const m = text.match(new RegExp(`^${label}:\\s+(\\d+)\\.?`, "m"));
    return m ? Number(m[1]) : 0;
  };
  return {
    pageSize: pageMatch ? Number(pageMatch[1]) : 16384,
    pagesFree: read("Pages free"),
    pagesCompressed: read("Pages occupied by compressor"),
    compressions: read("Compressions"),
    swapouts: read("Swapouts"),
  };
}

export function classifyPressure({ level = 1, compressedRatio = 0, swapoutsPerSec = 0, compressionsPerSec = 0 }: {
  level?: number; compressedRatio?: number; swapoutsPerSec?: number; compressionsPerSec?: number;
}): PressureTier {
  if (level >= 4 || compressedRatio >= 0.35 || swapoutsPerSec >= 500) return "critical";
  if (level >= 2 || compressedRatio >= 0.22 || swapoutsPerSec >= 100) return "warn";
  if (compressedRatio >= 0.14 || swapoutsPerSec >= 20 || compressionsPerSec >= ELEVATED_COMPRESSIONS_PER_SEC) return "elevated";
  return "normal";
}

/** Reserve the predicted working set twice in free memory. A run may
 * overlap stable compression, but must not push pressure into a worse tier. */
export function hasMemoryRoom(pressure: MemoryPressure, freeBytes: number, rssMb: number): boolean {
  const bytes = rssMb * 1024 ** 2;
  if (pressure.tier === "warn" || pressure.tier === "critical" || freeBytes < bytes * 2) return false;
  if (pressure.swapoutsPerSec || pressure.compressionsPerSec >= ELEVATED_COMPRESSIONS_PER_SEC) return false;
  return classifyPressure({ ...pressure, compressedRatio: pressure.compressedRatio + bytes / pressure.totalMemBytes }) === pressure.tier;
}

export function sampleMemoryPressure({ home }: { home: string }): MemoryPressure {
  const totalMemBytes = totalmem();
  if (process.platform !== "darwin") {
    return { level: 1, tier: "normal", totalMemBytes, compressedRatio: 0, swapoutsPerSec: 0, compressionsPerSec: 0 };
  }

  const nowMs = Date.now();
  if (lastPressure && lastPressure.home === home && nowMs >= lastPressure.at && nowMs - lastPressure.at < PRESSURE_TTL_MS) {
    return lastPressure.value;
  }

  const cachePath = path.join(home, "pressure-cache.json");
  let prev: v.InferOutput<typeof PressureCache> | undefined;
  try {
    prev = readJson(cachePath, PressureCache);
    if (prev && nowMs >= prev.at && nowMs - prev.at < PRESSURE_TTL_MS) {
      const { at: _, swapouts: __, compressions: ___, ...value } = prev;
      lastPressure = { home, at: prev.at, value };
      return value;
    }
  } catch { /* no previous sample */ }

  let level = 1, memFree: number | undefined, sysTotal = totalMemBytes;
  try {
    const [l, f, m] = execFileSync("sysctl", ["-n", "kern.memorystatus_vm_pressure_level", "kern.memorystatus_level", "hw.memsize"], { encoding: "utf8", timeout: 1_500 }).trim().split("\n").map(Number);
    if (Number.isFinite(l)) level = l!;
    if (Number.isFinite(f)) memFree = f;
    if (Number.isFinite(m) && m! > 0) sysTotal = m!;
  } catch { /* defaults */ }

  let compressedRatio = 0, swapoutsPerSec = 0, compressionsPerSec = 0, swapouts = 0, compressions = 0;
  try {
    const vm = parseVmStat(execFileSync("vm_stat", [], { encoding: "utf8", timeout: 1_500 }));
    swapouts = vm.swapouts;
    compressions = vm.compressions;
    compressedRatio = sysTotal > 0 ? (vm.pagesCompressed * vm.pageSize) / sysTotal : 0;
    if (prev) {
      const dtSec = (nowMs - prev.at) / 1000;
      if (dtSec > 0.2 && dtSec <= 300) {
        if (vm.swapouts >= prev.swapouts) swapoutsPerSec = (vm.swapouts - prev.swapouts) / dtSec;
        if (vm.compressions >= prev.compressions) compressionsPerSec = (vm.compressions - prev.compressions) / dtSec;
      }
    }
  } catch { /* fallback to sysctl level only */ }

  const value: MemoryPressure = {
    level,
    tier: classifyPressure({ level, compressedRatio, swapoutsPerSec, compressionsPerSec }),
    totalMemBytes: sysTotal,
    compressedRatio: Number(compressedRatio.toFixed(4)),
    swapoutsPerSec: Number(swapoutsPerSec.toFixed(1)),
    compressionsPerSec: Number(compressionsPerSec.toFixed(1)),
    memFree,
  };
  lastPressure = { home, at: nowMs, value };
  try { writeAtomic(cachePath, JSON.stringify({ at: nowMs, swapouts, compressions, ...value })); } catch { /* best effort */ }
  return value;
}

export function goMemLimitFor(totalMemBytes: number, tier: PressureTier, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.GOMEMLIMIT) return undefined;
  const totalGiB = Math.max(4, Math.floor(totalMemBytes / 1024 ** 3));
  const gib =
    tier === "critical" ? (totalGiB <= 16 ? 1 : 2)
    : tier === "warn" ? Math.min(4, Math.max(1, Math.floor(totalGiB / 12)))
    : tier === "elevated" ? Math.min(6, Math.max(2, Math.floor(totalGiB / 8)))
    : Math.min(8, Math.max(2, Math.floor(totalGiB / 6)));
  return `${gib}GiB`;
}

export function bunParallelFor({ cores, activeHeavy = 0, tier = "normal", totalMemBytes, env = process.env }: {
  cores: number; activeHeavy?: number; tier?: PressureTier; totalMemBytes?: number; env?: NodeJS.ProcessEnv;
}): number | undefined {
  const fixed = configOf(env).PROCTOR_PARALLEL;
  if (fixed === 0) return undefined;
  if (fixed !== "auto") return fixed;
  const memBudget = totalMemBytes ? Math.max(2, Math.floor(totalMemBytes / (5 * 1024 ** 3))) : 8;
  const baseBudget = Math.max(2, Math.min(8, Math.floor(cores / 2), memBudget));
  const [totalBudget, maxPerJob] =
    tier === "critical" ? [2, 1]
    : tier === "warn" ? [Math.min(4, baseBudget), 2]
    : tier === "elevated" ? [Math.min(6, baseBudget), 4]
    : [baseBudget, Math.min(6, baseBudget)];
  return Math.max(1, Math.min(maxPerJob, Math.floor(totalBudget / Math.max(1, activeHeavy + 1))));
}

export function pgliteSnapEnabled({ totalMemBytes = totalmem(), tier = "normal", env = process.env }: {
  totalMemBytes?: number; tier?: PressureTier; env?: NodeJS.ProcessEnv;
} = {}): boolean {
  const mode = configOf(env).PROCTOR_PGLITE_SNAP;
  return mode !== "auto" ? mode : totalMemBytes >= 32 * 1024 ** 3 && tier !== "critical";
}

const POWER_TTL_MS = 30_000;
let power: { at: number; battery: boolean } | undefined;

/** Whether this Mac runs on its battery, asked at most every 30 s. An unreadable answer counts as battery. */
function onBattery(): boolean {
  if (!power || Date.now() - power.at > POWER_TTL_MS) {
    let battery = true;
    try {
      battery = !execFileSync("pmset", ["-g", "ps"], { encoding: "utf8", timeout: 1_500 }).includes("'AC Power'");
    } catch { /* unreadable */ }
    power = { at: Date.now(), battery };
  }
  return power.battery;
}

/** What `spawnTree`'s `lift` asks under `PROCTOR_QOS`, or undefined when jobs keep the priority they are given. */
export function qosLift(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): (() => boolean) | undefined {
  const mode = configOf(env).PROCTOR_QOS;
  if (platform !== "darwin" || mode === "inherit") return undefined;
  return mode === "normal" ? () => true : () => !onBattery();
}

/** How many of `pids` macOS runs at background priority. */
export function backgroundCount(pids: number[]): number {
  if (process.platform !== "darwin" || pids.length === 0) return 0;
  try {
    const out = execFileSync("ps", ["-o", "pri=", "-p", pids.join(",")], { encoding: "utf8", timeout: 1_500 });
    return out.split("\n").filter((line) => line.trim() === String(BACKGROUND_PRI)).length;
  } catch {
    return 0;
  }
}
