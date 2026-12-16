// The order every run follows, written once: replay a stored pass or claim its key, wait for a
// slot, spawn with output teed and signals forwarded, settle the verdict, log one line, exit.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { availableParallelism, constants, loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as v from "valibot";

import { dropVerdict, pruneLogs, readVerdict, runClaimFile, type VerdictKey, writeVerdict } from "./cas.ts";
import { type CasMode, configOf, GateTier, Lane, Role } from "./config.ts";
import { acquire, liveLeases, type Lease, stillHeld } from "./lease.js";
import { goMemLimitFor, sampleMemoryPressure, watchUsage } from "./pressure.ts";
import { Arm, armOf, type GitPlace, goThreadsFor, proctorHome, slotCountFor, type SlotPolicy, slotPolicyForLane } from "./runs.ts";
import { countHeldSlots, takeSlot } from "./slots.js";
import { maybeAutoSweep } from "./sweeper.ts";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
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
/** `PROCTOR_CAS_QUIET=1` silences the cache's notes on stderr. */
export const quiet = () => configOf().PROCTOR_CAS_QUIET;

/** What an admitted job's marker lease in `<home>/active` holds, beside its holder. */
const ActiveJob = v.object({ role: Role, lane: Lane, tier: GateTier, arm: Arm, cmd: v.string(), at: v.string() });
type ActiveJob = v.InferOutput<typeof ActiveJob>;

/** The jobs proctor runs have open, with dead holders pruned. */
export const activeJobs = (): (Lease & ActiveJob)[] =>
  liveLeases(activeDir, (name) => name.endsWith(".json"))
    .map(({ lease }) => lease)
    .filter((lease) => v.is(ActiveJob, lease));
let markerSeq = 0;

/** A lane's slot count under this machine's load and memory pressure right now. */
export function slotCountNow(policy: SlotPolicy) {
  const pressure = sampleMemoryPressure({ home });
  return slotCountFor(policy, {
    cores: availableParallelism(),
    load1: loadavg()[0] ?? 0,
    memFree: pressure.memFree,
    pressureTier: pressure.tier,
  });
}

/**
 * One `ps` call for both telemetry fields: the CPU% every process on the machine
 * uses before this job starts, and this process's scheduling priority as `ps`
 * shows it (31 normal, 20 utility, 4 background).
 */
function processSnapshot(): { machineCpu?: number; pri?: number } {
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

/**
 * Waits for a slot in `lane` (and first an end-to-end slot for an e2e run), then marks this
 * process active and samples the machine. Pressure and load are sampled at most every 2 s
 * while waiting. `release()` frees the slots and the marker.
 */
export async function enterSlot({
  lane,
  priority,
  e2e = false,
  role,
  tier,
  cmd,
}: {
  lane: Lane;
  priority?: number;
  e2e?: boolean;
  role: Role;
  tier: GateTier;
  cmd: string;
}) {
  const admitStart = Date.now();
  const policy = slotPolicyForLane(lane);
  let leave = () => {};
  let adopt = (_group: number) => {};
  let slotCount: number | undefined;
  if (policy) {
    const leaveE2e = e2e ? await takeSlot({ count: configOf().PROCTOR_E2E_SLOTS, root: slotsRoot("e2e"), priority }) : undefined;
    let sampledAt = 0;
    let count = policy.min;
    const countNow = () => {
      if (Date.now() - sampledAt > 2_000) {
        sampledAt = Date.now();
        count = slotCountNow(policy);
      }
      return count;
    };
    const leaveLane = await takeSlot({ count: countNow, root: slotsRoot(lane), priority });
    slotCount = count;
    leave = () => {
      leaveLane();
      leaveE2e?.();
    };
    adopt = (group) => {
      leaveLane.adopt(group);
      leaveE2e?.adopt(group);
    };
  }
  const started = new Date();
  const arm = armOf(started);
  // One marker per admission: a per-file RTS run is admitted once for every batch.
  const marker = path.join(activeDir, `${process.pid}-${++markerSeq}.json`);
  const marked = acquire(marker, { role, lane, tier, arm, cmd, at: started.toISOString() } satisfies ActiveJob);
  const cores = availableParallelism();
  const pressure = sampleMemoryPressure({ home });
  const others = activeJobs().filter((job) => job.pid !== process.pid);
  const heldHeavy = countHeldSlots(slotsRoot("heavy"));
  const activeHeavy = Math.max(
    others.filter((job) => (job.lane ?? "heavy") === "heavy").length,
    Math.max(0, heldHeavy - (lane === "heavy" ? 1 : 0)),
  );
  if (lane === "heavy") maybeAutoSweep(home, cliFile);
  return {
    lane,
    slotCount,
    started,
    waitMs: started.getTime() - admitStart,
    arm,
    cores,
    pressure,
    activeHeavy,
    goThreads: goThreadsFor(role, cores),
    goMemLimit: goMemLimitFor(pressure.totalMemBytes, pressure.tier),
    /** The machine as this job found it, for the run log. Costs one `ps` call. */
    before() {
      const snapshot = processSnapshot();
      return {
        load1: loadavg()[0],
        load5: loadavg()[1],
        machineCpu: snapshot.machineCpu,
        activeBg: others.filter((job) => job.role === "bg").length,
        activeFg: others.filter((job) => job.role === "fg").length,
        activeHeavy,
        activeFast: others.filter((job) => job.lane === "fast").length,
        pri: snapshot.pri,
        memFree: pressure.memFree,
        pressureLevel: pressure.level,
        pressureTier: pressure.tier,
        compressedPct: Number((pressure.compressedRatio * 100).toFixed(1)),
        swapoutsPerSec: pressure.swapoutsPerSec,
      };
    },
    /** Keeps the slots and the active marker held while the job's process group runs, should this process die first. */
    adopt(group: number) {
      adopt(group);
      if (marked.held) marked.adopt(group);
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
  } catch {
    logFd = undefined;
  }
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
    if (bytes[name] + chunk.length <= MAX_CAPTURE_BYTES) {
      chunks.push(chunk);
      bytes[name] += chunk.length;
    } else {
      overflowed = true;
    }
  };
  return {
    logPath,
    attach(child: ChildProcess) {
      child.stdout?.on("data", sink("stdout", stdout));
      child.stderr?.on("data", sink("stderr", stderr));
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

/**
 * Runs `command` in its own process group, so stopping the run stops everything it started,
 * and forwards SIGINT, SIGTERM and SIGHUP to that group until it exits. `slot` adopts the group,
 * so the job keeps its slot should this process be killed before the group ends.
 */
export function spawnJob(
  command: string[],
  {
    cwd,
    env,
    tee,
    usage = false,
    slot,
  }: { cwd?: string; env: NodeJS.ProcessEnv; tee?: Tee; usage?: boolean; slot: { adopt(group: number): void } },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; usage: { peakRssMb?: number; avgCores?: number } }> {
  return new Promise((resolve) => {
    const child = spawn(command[0] ?? "", command.slice(1), {
      cwd,
      stdio: tee ? ["inherit", "pipe", "pipe"] : "inherit",
      detached: true,
      env,
    });
    if (child.pid) slot.adopt(child.pid);
    tee?.attach(child);
    const measure = usage && child.pid ? watchUsage(child.pid) : () => ({});
    const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const forward = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // The group has already exited.
      }
    };
    for (const signal of forwarded) process.on(signal, forward);
    let settled = false;
    const done = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      for (const s of forwarded) process.off(s, forward);
      resolve({ code, signal, usage: measure() });
    };
    child.on("error", (error) => {
      console.error(`proctor: ${error.message}`);
      done(127, null);
    });
    child.on(tee ? "close" : "exit", done);
  });
}

export const exitCodeOf = (code: number | null, signal: NodeJS.Signals | null) => code ?? 128 + (signal ? constants.signals[signal] : 1);

export function appendLog(line: Record<string, unknown>) {
  try {
    mkdirSync(home, { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(line)}\n`);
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
export function runTail(lane: Lane, before: Record<string, unknown> | undefined) {
  const config = configOf();
  const end = sampleMemoryPressure({ home });
  return {
    slots: (lane === "fast" ? config.PROCTOR_FAST_SLOTS : config.PROCTOR_HEAVY_SLOTS) ?? config.PROCTOR_SLOTS,
    cores: availableParallelism(),
    ...before,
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
    while (stillHeld(claimFile, holder)) await new Promise((resolve) => setTimeout(resolve, 200));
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
  const passed = code === 0 && output !== undefined && !output.overflowed && casMode !== "off";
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
