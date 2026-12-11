// Real macOS XNU memory pressure signals and dynamic worker/Go memory budgeting.
//
// Replaces the broken `kern.memorystatus_level` check (which stayed >=36% even
// under 8.5 GiB of compressor load and heavy swapping) with:
//   - `kern.memorystatus_vm_pressure_level` (1=normal, 2=warn, 4=critical)
//   - `vm_stat` compressor occupancy ratio and swapout/compression delta rates
//
// Plain JS (Node + Bun compatible); types live in pressure.d.ts.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import path from "node:path";

/** @type {import("./pressure.d.ts").parseVmStat} */
export function parseVmStat(text) {
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  /** @param {string} label */
  const read = (label) => {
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

/** @type {import("./pressure.d.ts").classifyPressure} */
export function classifyPressure({ level = 1, compressedRatio = 0, swapoutsPerSec = 0, compressionsPerSec = 0 }) {
  if (level >= 4 || compressedRatio >= 0.35 || swapoutsPerSec >= 500) return "critical";
  if (level >= 2 || compressedRatio >= 0.22 || swapoutsPerSec >= 100) return "warn";
  if (compressedRatio >= 0.14 || swapoutsPerSec >= 20 || compressionsPerSec >= 2000) return "elevated";
  return "normal";
}

/** @type {import("./pressure.d.ts").sampleMemoryPressure} */
export function sampleMemoryPressure({ home, platform = process.platform, nowMs = Date.now() } = {}) {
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
  let memFree;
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
      const stateFile = path.join(home, "vm_stat_prev.json");
      try {
        const prev = JSON.parse(readFileSync(stateFile, "utf8"));
        const dtSec = (nowMs - prev.at) / 1000;
        if (dtSec > 0.2 && dtSec <= 300) {
          if (vm.swapouts >= prev.swapouts) swapoutsPerSec = (vm.swapouts - prev.swapouts) / dtSec;
          if (vm.compressions >= prev.compressions) compressionsPerSec = (vm.compressions - prev.compressions) / dtSec;
        }
      } catch {
        // First sample or unreadable state file.
      }
      try {
        mkdirSync(home, { recursive: true });
        writeFileSync(
          stateFile,
          JSON.stringify({ at: nowMs, swapouts: vm.swapouts, compressions: vm.compressions }),
        );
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

/** @type {import("./pressure.d.ts").goMemLimitFor} */
export function goMemLimitFor(totalMemBytes, tier, env = process.env) {
  if (env.GOMEMLIMIT) return undefined;
  const totalGiB = Math.max(4, Math.floor(totalMemBytes / 1024 ** 3));
  let gib;
  if (tier === "critical") gib = totalGiB <= 16 ? 1 : 2;
  else if (tier === "warn") gib = Math.min(4, Math.max(1, Math.floor(totalGiB / 12)));
  else if (tier === "elevated") gib = Math.min(6, Math.max(2, Math.floor(totalGiB / 8)));
  else gib = Math.min(8, Math.max(2, Math.floor(totalGiB / 6)));
  return `${gib}GiB`;
}

/** @type {import("./pressure.d.ts").bunParallelFor} */
export function bunParallelFor({ cores, activeHeavy = 0, tier = "normal", totalMemBytes, env = process.env }) {
  if (env.PROCTOR_PARALLEL === "off" || env.PROCTOR_PARALLEL === "0") return undefined;
  if (env.PROCTOR_PARALLEL) {
    const fixed = Number(env.PROCTOR_PARALLEL);
    if (Number.isInteger(fixed) && fixed >= 1) return fixed;
  }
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
 * @type {import("./pressure.d.ts").pgliteSnapEnabled}
 */
export function pgliteSnapEnabled({ totalMemBytes = totalmem(), tier = "normal", env = process.env } = {}) {
  const mode = env.PROCTOR_PGLITE_SNAP ?? "auto";
  if (mode === "off" || mode === "0") return false;
  if (mode === "on" || mode === "1") return true;
  if (mode !== "auto") throw new Error(`PROCTOR_PGLITE_SNAP must be auto, on or off, not ${mode}`);
  return totalMemBytes >= PGLITE_SNAP_MIN_BYTES && tier !== "critical";
}

/** @type {import("./pressure.d.ts").groupUsage} */
export function groupUsage(psOut, pgid) {
  let rssKb = 0;
  let cores = 0;
  for (const line of psOut.split("\n")) {
    const [group, rss, pcpu] = line.trim().split(/\s+/).map(Number);
    if (group !== pgid) continue;
    rssKb += rss || 0;
    cores += (pcpu || 0) / 100;
  }
  return { rssKb, cores };
}

/** @type {import("./pressure.d.ts").watchUsage} */
export function watchUsage(pgid, { everyMs = 5_000 } = {}) {
  let peakRssKb = 0;
  let coresSum = 0;
  let samples = 0;
  const sample = () =>
    execFile("ps", ["-A", "-o", "pgid=,rss=,pcpu="], { timeout: 2_000 }, (error, stdout) => {
      if (error) return;
      const { rssKb, cores } = groupUsage(stdout, pgid);
      if (rssKb === 0) return;
      peakRssKb = Math.max(peakRssKb, rssKb);
      coresSum += cores;
      samples++;
    });
  // The first look comes early, so a job of a few seconds still gets one.
  const first = setTimeout(sample, Math.min(1_000, everyMs));
  const timer = setInterval(sample, everyMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    return samples === 0 ? {} : { peakRssMb: Math.round(peakRssKb / 1024), avgCores: Number((coresSum / samples).toFixed(1)) };
  };
}
