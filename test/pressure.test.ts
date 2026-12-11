import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  bunParallelFor,
  classifyPressure,
  goMemLimitFor,
  groupUsage,
  parseVmStat,
  pgliteSnapEnabled,
  sampleMemoryPressure,
  watchUsage,
} from "../src/pressure.js";
import { slotCountFor } from "../src/runs.js";

const SAMPLE_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     7645.
Pages active:                                1123061.
Pages inactive:                              1120859.
Pages speculative:                               664.
Pages wired down:                             342757.
Pages purgeable:                               11965.
Pages occupied by compressor:                 490236.
Decompressions:                          15945717180.
Compressions:                            20226474063.
Swapins:                                   158444805.
Swapouts:                                  174807436.
`;

test("parseVmStat parses page size, compressor occupancy, and swap counters", () => {
  const vm = parseVmStat(SAMPLE_VM_STAT);
  expect(vm.pageSize).toBe(16384);
  expect(vm.pagesFree).toBe(7645);
  expect(vm.pagesCompressed).toBe(490236);
  expect(vm.compressions).toBe(20226474063);
  expect(vm.swapouts).toBe(174807436);
});

test("classifyPressure maps real XNU level, compressor ratio, and swapout rate", () => {
  expect(classifyPressure({ level: 1, compressedRatio: 0.05, swapoutsPerSec: 0 })).toBe("normal");
  expect(classifyPressure({ level: 1, compressedRatio: 0.16, swapoutsPerSec: 0 })).toBe("elevated");
  expect(classifyPressure({ level: 1, compressedRatio: 0.25, swapoutsPerSec: 0 })).toBe("warn");
  expect(classifyPressure({ level: 2, compressedRatio: 0.05, swapoutsPerSec: 0 })).toBe("warn");
  expect(classifyPressure({ level: 1, compressedRatio: 0.05, swapoutsPerSec: 150 })).toBe("warn");
  expect(classifyPressure({ level: 4, compressedRatio: 0.05, swapoutsPerSec: 0 })).toBe("critical");
  expect(classifyPressure({ level: 1, compressedRatio: 0.36, swapoutsPerSec: 0 })).toBe("critical");
  expect(classifyPressure({ level: 1, compressedRatio: 0.05, swapoutsPerSec: 600 })).toBe("critical");
});

test("goMemLimitFor budgets Go heap based on physical RAM and pressure tier", () => {
  const ram48 = 48 * 1024 ** 3;
  expect(goMemLimitFor(ram48, "normal", {})).toBe("8GiB");
  expect(goMemLimitFor(ram48, "elevated", {})).toBe("6GiB");
  expect(goMemLimitFor(ram48, "warn", {})).toBe("4GiB");
  expect(goMemLimitFor(ram48, "critical", {})).toBe("2GiB");
  expect(goMemLimitFor(ram48, "normal", { GOMEMLIMIT: "3GiB" })).toBeUndefined();
});

test("bunParallelFor scales dynamic workers across active heavy jobs and pressure", () => {
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "normal", env: {} })).toBe(6);
  expect(bunParallelFor({ cores: 18, activeHeavy: 1, tier: "normal", env: {} })).toBe(4);
  expect(bunParallelFor({ cores: 18, activeHeavy: 2, tier: "normal", env: {} })).toBe(2);
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "elevated", env: {} })).toBe(4);
  expect(bunParallelFor({ cores: 18, activeHeavy: 1, tier: "elevated", env: {} })).toBe(3);
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "warn", env: {} })).toBe(2);
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "critical", env: {} })).toBe(1);
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "normal", env: { PROCTOR_PARALLEL: "off" } })).toBeUndefined();
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "critical", env: { PROCTOR_PARALLEL: "3" } })).toBe(3);
  // Physical RAM cap prevents oversubscription on 16 GiB laptops while preserving 48 GiB budget.
  expect(bunParallelFor({ cores: 16, activeHeavy: 0, tier: "normal", totalMemBytes: 16 * 1024 ** 3, env: {} })).toBe(3);
  expect(bunParallelFor({ cores: 18, activeHeavy: 0, tier: "normal", totalMemBytes: 48 * 1024 ** 3, env: {} })).toBe(6);
});

test("slotCountFor responds to real XNU pressureTier", () => {
  const auto = { min: 2, max: 6 };
  expect(slotCountFor(auto, { cores: 18, load1: 5, pressureTier: "normal" })).toBe(6);
  expect(slotCountFor(auto, { cores: 18, load1: 5, pressureTier: "elevated" })).toBe(4);
  expect(slotCountFor(auto, { cores: 18, load1: 5, pressureTier: "warn" })).toBe(2);
  expect(slotCountFor(auto, { cores: 18, load1: 5, pressureTier: "critical" })).toBe(1);
  expect(slotCountFor({ min: 2, max: 2 }, { cores: 18, load1: 5, pressureTier: "critical" })).toBe(2);
});

test("sampleMemoryPressure reads live host signals without throwing", () => {
  const home = mkdtempSync(path.join(tmpdir(), "proctor-pressure-"));
  try {
    const sample = sampleMemoryPressure({ home });
    expect(["normal", "elevated", "warn", "critical"]).toContain(sample.tier);
    expect(sample.totalMemBytes).toBeGreaterThan(0);
    if (process.platform === "darwin") {
      expect([1, 2, 4]).toContain(sample.level);
      expect(sample.compressedRatio).toBeGreaterThanOrEqual(0);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pgliteSnapEnabled auto-enables on >=32 GiB hosts and honors explicit on/off", () => {
  const gib = 1024 ** 3;
  expect(pgliteSnapEnabled({ totalMemBytes: 48 * gib, tier: "normal", env: {} })).toBe(true);
  expect(pgliteSnapEnabled({ totalMemBytes: 32 * gib, tier: "warn", env: {} })).toBe(true);
  expect(pgliteSnapEnabled({ totalMemBytes: 48 * gib, tier: "critical", env: {} })).toBe(false);
  expect(pgliteSnapEnabled({ totalMemBytes: 24 * gib, tier: "normal", env: {} })).toBe(false);
  expect(pgliteSnapEnabled({ totalMemBytes: 16 * gib, tier: "normal", env: { PROCTOR_PGLITE_SNAP: "on" } })).toBe(true);
  expect(pgliteSnapEnabled({ totalMemBytes: 48 * gib, tier: "normal", env: { PROCTOR_PGLITE_SNAP: "off" } })).toBe(false);
  expect(() => pgliteSnapEnabled({ env: { PROCTOR_PGLITE_SNAP: "maybe" } })).toThrow();
});

test("groupUsage adds up one process group's memory and CPU", () => {
  const ps = "  100  2048  50.0\n  100  1024 150.0\n  200  9999 300.0\n";
  expect(groupUsage(ps, 100)).toEqual({ rssKb: 3072, cores: 2 });
  expect(groupUsage(ps, 300)).toEqual({ rssKb: 0, cores: 0 });
});

test("watchUsage reports a running job's peak memory and mean cores, and nothing for one it never saw", async () => {
  const child = spawn("sh", ["-c", "sleep 2"], { detached: true, stdio: "ignore" });
  const stop = watchUsage(child.pid ?? 0, { everyMs: 200 });
  await Bun.sleep(900);
  const seen = stop();
  child.kill();
  expect(seen.peakRssMb).toBeGreaterThanOrEqual(0);
  expect(seen.avgCores).toBeGreaterThanOrEqual(0);
  expect(watchUsage(999_999_999, { everyMs: 50 })()).toEqual({});
});
