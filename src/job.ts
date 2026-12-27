// The order every run follows, written once: replay a stored pass or claim its key, wait for a
// slot, spawn with output teed and signals forwarded, settle the verdict, log one line, exit.
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { availableParallelism, constants, freemem, loadavg } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import * as v from "valibot";

import { dropVerdict, MAX_VERDICT_STREAM_BYTES, pruneLogs, readVerdict, runClaimFile, type VerdictKey, writeVerdict } from "./cas.ts";
import { type CasMode, configOf, GateTier, Lane, Role, proctorHome } from "./config.ts";
import { acquire, leaseEntries, liveEntries, type Lease, stillHeld, waitForDirChange } from "./lease.js";
import { goMemLimitFor, hasMemoryRoom, qosLift, sampleMemoryPressure } from "./pressure.ts";
import { proctorBuild, runId, Arm, armOf, type Demand, type GitPlace, hasCpuRoom, goThreadsFor, recordCmdDuration, slotCountFor, type SlotPolicy, slotPolicyForLane, type TimedSample } from "./runs.ts";
import { countHeldSlots, hasQueuedWaiters, takeSlot } from "./slots.js";
import { type Keeper, processSnapshotAsync, spawnTree, type TreeExit } from "./tree.js";

// The published package runs compiled .js; a clone runs the .ts source. Same extension as this file.
const here = fileURLToPath(import.meta.url);
export const cliFile = path.join(path.dirname(here), `cli${path.extname(here)}`);
export const home = proctorHome();
const activeDir = path.join(home, "active");
const logsDir = path.join(home, "logs");
export const logFile = path.join(home, "runs.jsonl");
/**
 * A lane's slots. proctor 0.1.0 kept slots of another shape in `<home>/slots/<lane>`; a separate
 * root keeps either version from clearing the other's live slots while both are installed.
 */
export const slotsRoot = (lane: Lane | "e2e") => path.join(home, "lane-slots", lane);
/** `PROCTOR_CAS_QUIET=1` silences notes on cache hits and waits, skipped or selected tests, the planner and unsplit runs. */
export const quiet = () => configOf().PROCTOR_CAS_QUIET;

/** What an admitted job's marker lease in `<home>/active` holds, beside its holder. */
const Admission = v.union([Lane, v.literal("backfill")]);
type Admission = v.InferOutput<typeof Admission>;
const ActiveJob = v.object({ role: Role, lane: Admission, tier: GateTier, arm: Arm, cmd: v.string(), at: v.string() });
type ActiveJob = v.InferOutput<typeof ActiveJob>;

const activeMarkers = () => leaseEntries(activeDir, (name) => name.endsWith(".json"), "snapshot");
/** The jobs proctor runs have open, with dead holders pruned. */
export const activeJobs = (markers = activeMarkers()): (Lease & ActiveJob)[] =>
  liveEntries(markers).map(({ lease }) => lease)
    .filter((lease) => v.is(ActiveJob, lease));
let markerSeq = 0;

/** A lane's slot count under this machine's load and memory pressure right now. */
export function slotCountNow(policy: SlotPolicy) {
  const pressure = sampleMemoryPressure({ home });
  return slotCountFor(policy, {
    cores: availableParallelism(),
    load1: loadavg()[0] ?? 0,
    pressureTier: pressure.tier,
  });
}

function concurrency(lane: Admission, markers: ReturnType<typeof activeMarkers>) {
  const others = activeJobs(markers).filter((job) => job.pid !== process.pid);
  const heldHeavy = countHeldSlots(slotsRoot("heavy"));
  const activeHeavy = Math.max(
    others.filter((job) => job.lane === "heavy").length,
    Math.max(0, heldHeavy - (lane === "heavy" ? 1 : 0)),
  );
  return {
    activeHeavy,
    activeBg: others.filter((job) => job.role === "bg").length,
    activeFg: others.filter((job) => job.role === "fg").length,
    activeFast: others.filter((job) => job.lane === "fast").length,
  };
}

export type Forecast = () => Demand | "timed" | undefined;

/** One extra job must leave room for the entire automatic fast pool. */
function tryBackfill(heavyCap: number, forecast: Forecast) {
  const fast = slotPolicyForLane("fast");
  if (!fast || fast.min === fast.max) return;
  const cores = availableParallelism();
  const load1 = loadavg()[0] ?? cores;
  const pressure = sampleMemoryPressure({ home });
  const fits = (cost: number) => {
    const projected = Math.max(heavyCap, load1) + cost;
    return projected + fast.max <= cores && hasCpuRoom(cores, projected);
  };
  // Don't read history when even the smallest forecast cannot fit.
  if (!fits(1) || pressure.tier === "warn" || pressure.tier === "critical") return;
  const demand = forecast();
  if (!demand) return;
  if (demand === "timed") {
    if (pressure.tier !== "normal") return;
  } else if (!fits(demand.cores) || !hasMemoryRoom(pressure, freemem(), demand.rssMb)) return;
  const root = slotsRoot("fast");
  if (countHeldSlots(root) || hasQueuedWaiters(root)) return;
  const extra = acquire(path.join(root, "backfill"));
  if (extra.held) return Object.assign(extra.release, { adopt: extra.adopt });
}

/**
 * Waits for a slot in `lane` (and first an end-to-end slot for an e2e run), then marks this
 * process active and samples the machine. Pressure and load are sampled at most every 2 s
 * while waiting. `release()` frees the slots and the marker.
 */
export async function enterSlot({
  lane,
  priority,
  backfill,
  e2e = false,
  e2eMaxLoad,
  role,
  tier,
  cmd,
}: {
  lane: Lane;
  priority?: number;
  backfill?: Forecast | undefined;
  e2e?: boolean;
  e2eMaxLoad?: number | undefined;
  role: Role;
  tier: GateTier;
  cmd: string;
}) {
  const admitStart = Date.now();
  const policy = slotPolicyForLane(lane);
  let admitted: Admission = lane;
  let leave = () => {};
  let adopt = (_keeper: Keeper) => {};
  let slotCount: number | undefined;
  if (policy) {
    let blockedAt: number | undefined;
    const ready = () => {
      if (!e2eMaxLoad || e2eMaxLoad < 0 || (loadavg()[1] ?? 0) <= e2eMaxLoad) return true;
      if (!blockedAt) {
        blockedAt = Date.now();
        process.stderr.write(`[proctor] waiting for five-minute load <= ${e2eMaxLoad} before browser admission\n`);
      } else if (Date.now() - blockedAt >= 900_000) {
        process.stderr.write("[proctor] load stayed high for 15 minutes, browser did not start\n");
        process.exit(75);
      }
      return false;
    };
    const leaveE2e = e2e ? await takeSlot({ count: configOf().PROCTOR_E2E_SLOTS, root: slotsRoot("e2e"), priority, ready }) : undefined;
    let sampledAt = 0;
    let count = policy.min;
    const countNow = () => {
      if (Date.now() - sampledAt > 2_000) {
        sampledAt = Date.now();
        count = slotCountNow(policy);
      }
      return count;
    };
    const leaveLane = await takeSlot({
      count: countNow, root: slotsRoot(lane), priority,
      onFull: backfill ? () => {
        const extra = tryBackfill(count, backfill);
        if (extra) {
          admitted = "backfill";
          slotCount = 1;
        }
        return extra;
      } : undefined,
    });
    slotCount ??= count;
    leave = () => {
      leaveLane();
      leaveE2e?.();
    };
    adopt = (keeper) => {
      leaveLane.adopt(keeper);
      leaveE2e?.adopt(keeper);
    };
  }
  const started = new Date();
  const arm = armOf(started);
  // One marker per admission: a per-file RTS run is admitted once for every batch.
  const marker = path.join(activeDir, `${process.pid}-${++markerSeq}.json`);
  const marked = acquire(marker, { role, lane: admitted, tier, arm, cmd, at: started.toISOString() } satisfies ActiveJob);
  const cores = availableParallelism();
  const pressure = sampleMemoryPressure({ home });
  // Parallelism decisions need the counts before launch. For telemetry alone,
  // collect them alongside the child, after the asynchronous priority sample.
  const markers = activeMarkers();
  let counts: ReturnType<typeof concurrency> | undefined;
  const load = () => (counts ??= concurrency(admitted, markers));
  if (admitted === "heavy" && configOf().PROCTOR_SWEEP) {
    const { maybeAutoSweep } = await import("./sweeper.ts");
    maybeAutoSweep(home, cliFile);
  }
  return {
    lane: admitted,
    slotCount,
    started,
    waitMs: started.getTime() - admitStart,
    arm,
    cores,
    pressure,
    get activeHeavy() { return load().activeHeavy; },
    goThreads: goThreadsFor(role, cores),
    goMemLimit: goMemLimitFor(pressure.totalMemBytes, pressure.tier),
    /** Sample load at admission and process telemetry alongside the child. */
    before(): Promise<Record<string, unknown>> {
      const base = {
        load1: loadavg()[0],
        load5: loadavg()[1],
        memFree: pressure.memFree,
        pressureLevel: pressure.level,
        pressureTier: pressure.tier,
        compressedPct: Number((pressure.compressedRatio * 100).toFixed(1)),
        swapoutsPerSec: pressure.swapoutsPerSec,
      };
      return processSnapshotAsync(counts ? [] : markers.map(({ lease }) => lease)).then((snapshot) => ({
        ...base,
        ...load(),
        pri: snapshot.pri,
      }));
    },
    /** Keeps the slots and the active marker held while the job's tree runs, should this process die first. */
    adopt(keeper: Keeper) {
      adopt(keeper);
      if (marked.held) marked.adopt(keeper);
    },
    release() {
      leave();
      if (marked.held) marked.release();
    },
  };
}

/**
 * Copies a child's output to the terminal and a log under `<home>/logs`, and keeps up to
 * 8 MiB of each stream for a verdict when `capture` is set.
 */
export function startTee({ capture }: { capture: boolean }) {
  let logPath: string | undefined;
  let logFd: number | undefined;
  try {
    mkdirSync(logsDir, { recursive: true });
    // A month of logs, so a failure can still be read weeks later: ~2,000 runs a day at ~50 KB
    // each is about 3 GB.
    pruneLogs(logsDir, { maxAgeMs: 30 * 24 * 3600_000, everyMs: 3600_000 });
    logPath = path.join(logsDir, `${Date.now()}-${process.pid}.log`);
    logFd = openSync(logPath, "w");
  } catch { /* no log file */ }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const bytes = { stdout: 0, stderr: 0 };
  let overflowed = false;
  const sink = (name: "stdout" | "stderr", chunks: Buffer[]) => (chunk: Buffer) => {
    process[name].write(chunk);
    if (logFd !== undefined) {
      try {
        writeSync(logFd, chunk);
      } catch {
        // Ignore transient log write failures so the child run still finishes cleanly.
      }
    }
    if (!capture) return;
    if (bytes[name] + chunk.length <= MAX_VERDICT_STREAM_BYTES) {
      chunks.push(chunk);
      bytes[name] += chunk.length;
    } else {
      overflowed = true;
    }
  };
  return {
    logPath,
    attach(source: { stdout: Readable | null; stderr: Readable | null }) {
      source.stdout?.on("data", sink("stdout", stdout));
      source.stderr?.on("data", sink("stderr", stderr));
    },
    end() {
      if (logFd !== undefined) {
        try {
          closeSync(logFd);
        } catch {
          // Best-effort close.
        }
        logFd = undefined;
      }
      return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), overflowed };
    },
  };
}

export type Tee = ReturnType<typeof startTee>;

/** Saves output gathered elsewhere where a tee's log would be; returns its path. */
export function saveLog(output: string): string | undefined {
  const logPath = path.join(logsDir, `${Date.now()}-${process.pid}.log`);
  try {
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(logPath, output);
    return logPath;
  } catch {
    return undefined;
  }
}

/**
 * Runs `command` as a process tree, so stopping the run stops everything it started, and
 * forwards SIGINT, SIGTERM and SIGHUP to the tree until it exits. `slot` adopts the tree, so
 * the job keeps its slot should this process be killed before the tree ends. `tee` gets the
 * output; without one it goes straight to this process's.
 */
export async function spawnJob(
  command: string[],
  {
    cwd,
    env,
    tee,
    usage = false,
    slot,
  }: { cwd?: string; env: NodeJS.ProcessEnv; tee?: Pick<Tee, "attach">; usage?: boolean; slot: { adopt(keeper: Keeper): void } },
): Promise<TreeExit> {
  const tree = spawnTree(command, { cwd, env, stdio: tee ? "pipe" : "inherit", usage, lift: qosLift() });
  try {
    if (tree.keeper) slot.adopt(tree.keeper);
  } catch (error) {
    // A tree its slot does not know about would run on after this process dies, unbudgeted.
    tree.stop("SIGKILL");
    await tree.exited;
    throw error;
  }
  tee?.attach(tree);
  const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal: NodeJS.Signals) => tree.stop(signal);
  for (const signal of forwarded) process.on(signal, forward);
  try {
    return await tree.exited;
  } finally {
    for (const signal of forwarded) process.off(signal, forward);
  }
}

export const exitCodeOf = (code: number | null, signal: NodeJS.Signals | null) => code ?? 128 + (signal ? constants.signals[signal] : 1);

const build = proctorBuild();
export function appendLog(line: Record<string, unknown>, timed?: TimedSample) {
  line = { runId, proctor: build, ...line, attemptId: line.attemptId ?? randomBytes(8).toString("hex") };
  try {
    mkdirSync(home, { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(line)}\n`);
    const receipt = configOf().PROCTOR_RECEIPT;
    if (receipt) {
      const { remote, waitMs, ms, exit, signal, fallback } = line;
      appendFileSync(receipt, JSON.stringify({ remote, waitMs, ms, exit, signal, fallback }) + "\n", { mode: 0o600 });
    }
    if (
      typeof line.repo === "string" &&
      typeof line.cmd === "string" &&
      typeof line.ms === "number" &&
      line.ms > 0 &&
      line.cas !== "hit" &&
      line.cas !== "joined"
    ) {
      recordCmdDuration(logFile, { repo: line.repo, cmd: line.cmd, ms: line.ms }, timed);
    }
  } catch (error) {
    console.error(`proctor: could not write ${logFile}: ${error}`);
  }
}

/**
 * The fields every runs.jsonl line opens with.
 */
export const runHead = ({
  queued,
  cmd,
  argv,
  cwd,
  place,
  role,
  lane,
  tier,
}: {
  queued: Date;
  cmd: string;
  argv: string[];
  cwd: string;
  place: GitPlace | undefined;
  role: Role;
  lane: Lane;
  tier: string;
}) => ({
  v: 1,
  at: queued.toISOString(),
  cmd,
  argv,
  cwd,
  worktree: place?.worktree,
  repo: place?.repo,
  role,
  lane,
  tier,
});

/** The fields a replayed or joined pass logs after its head and cache fields. */
export const replayTail = (waitMs: number) => ({
  arm: "none",
  clamped: false,
  waitMs,
  ms: 0,
  exit: 0,
  signal: null,
  cores: availableParallelism(),
});

/**
 * The fields a run that executed logs last: the slot setting for the lane it was admitted
 * to, the machine before it started (`before`) and after it ended.
 */
export async function runTail(lane: Admission, before: Promise<Record<string, unknown>> | undefined) {
  const config = configOf();
  const end = sampleMemoryPressure({ home });
  return {
    slots: lane === "backfill" ? 1 : (lane === "fast" ? config.PROCTOR_FAST_SLOTS : config.PROCTOR_HEAVY_SLOTS) ?? config.PROCTOR_SLOTS,
    cores: availableParallelism(),
    ...(await before),
    load1End: loadavg()[0],
    memFreeEnd: end.memFree,
    pressureTierEnd: end.tier,
    compressedPctEnd: Number((end.compressedRatio * 100).toFixed(1)),
  };
}

/**
 * Looks up a stored pass for `casKey`. A hit is written to the terminal and returned, and the
 * caller logs it and stops. Otherwise this process either holds the key, so identical concurrent
 * runs wait for its verdict, or runs a sampled hit again to check it (`verifying`); a run that
 * waited for a leader that stored nothing claims the key itself. `release` frees the key and is
 * also called on exit.
 */
export async function replayOrClaim({
  casKey,
  casMode,
  casDir,
}: {
  casKey: VerdictKey;
  casMode: CasMode;
  casDir: string;
}): Promise<
  { replay: { joined: boolean; waitMs: number; savedMs: number } } | { replay?: undefined; verifying: boolean; release: () => void }
> {
  const none = { verifying: false, release: () => {} };
  if (casMode !== "on" && casMode !== "force") return none;
  const every = configOf().PROCTOR_CAS_VERIFY;
  const waitStart = Date.now();
  let verifying = false;
  let joined = false;
  for (;;) {
    const hit = readVerdict(casDir, casKey);
    if (hit && !joined) verifying = every > 0 && Math.random() * every < 1;
    if (hit && !verifying) {
      const waitMs = Date.now() - waitStart;
      if (hit.stdout.length > 0) process.stdout.write(hit.stdout);
      if (hit.stderr.length > 0) process.stderr.write(hit.stderr);
      if (!quiet()) {
        process.stderr.write(
          joined
            ? `[proctor-cas] joined ${casKey.slice(0, 10)} (waited ${waitMs}ms for an identical ${hit.ms}ms pass)\n`
            : `[proctor-cas] hit ${casKey.slice(0, 10)} (replayed ${hit.ms}ms pass)\n`,
        );
      }
      return { replay: { joined, waitMs, savedMs: Math.max(0, hit.ms - waitMs) } };
    }
    // A verifying run checks the cache itself, so it never waits on or blocks anyone.
    if (verifying) return { verifying, release: () => {} };
    const claimFile = runClaimFile(casDir, casKey);
    const claim = acquire(claimFile);
    if (claim.held) {
      const releaseClaim = () => {
        process.off("exit", releaseClaim);
        claim.release();
      };
      process.on("exit", releaseClaim);
      return { verifying: false, release: releaseClaim };
    }
    const { holder } = claim;
    if (!holder) return none;
    if (!joined && !quiet()) {
      process.stderr.write(`[proctor-cas] waiting for identical run (pid ${holder.pid}) ${casKey.slice(0, 10)}\n`);
    }
    joined = true;
    // Waits outside admission, so a follower never holds a slot.
    while (stillHeld(claimFile, holder)) await waitForDirChange(casDir, 200);
  }
}

/**
 * Stores a finished run's pass, drops a cached pass that a verifying run failed, and returns
 * the runs.jsonl `cas` and `casVerify` fields. `output` is what the tee captured.
 */
export async function settleVerdict({
  casKey,
  casMode,
  casDir,
  verifying,
  code,
  output,
  rekey,
  verdict,
}: {
  casKey: VerdictKey | undefined;
  casMode: CasMode;
  casDir: string;
  verifying: boolean;
  code: number | null;
  output: { stdout: Buffer; stderr: Buffer; overflowed: boolean } | undefined;
  rekey: () => Promise<string | undefined>;
  verdict: { cmd: string; repo: string | undefined; tier: GateTier; ms: number };
}): Promise<{ cas: string; casVerify?: "match" | "mismatch" }> {
  if (!casKey) return { cas: "bypass" };
  let cas = verifying ? "verify" : casMode === "shadow" ? "shadow" : "miss";
  // A pass is stored only under the key its inputs still have, so a file edited while
  // the check ran can never earn a verdict for the tree the check did not see.
  const passed = code === 0 && output !== undefined && !output.overflowed;
  const storable = passed && (await rekey()) === casKey;
  if (passed && !storable) cas = "changed";
  // A killed run says nothing about the cached pass, so only an exit code counts.
  const casVerify = verifying && code !== null ? (code === 0 ? "match" : "mismatch") : undefined;
  if (casVerify === "mismatch") dropVerdict(casDir, casKey);
  if (storable && output) {
    const stored = writeVerdict(casDir, casKey, { ...verdict, exit: 0, stdout: output.stdout, stderr: output.stderr });
    if (stored && casMode === "shadow") cas = "shadow-stored";
  }
  return { cas, ...(casVerify && { casVerify }) };
}
