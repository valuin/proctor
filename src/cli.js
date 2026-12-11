#!/usr/bin/env node
// proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--] <command...>
// proctor status
// proctor report [--since <date>]
// proctor sweep [--dry-run] [--max-age <minutes>] [--quiet]
// proctor cas <stats|clear>
// proctor warm [list|stop [<name>] [--force]]
// proctor last-fail
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, constants, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverTestFiles, expandBunTestCommand, expandBunWorkspaceTestCommand } from "./bun-test.js";
import {
  casEligible,
  casModeOf,
  claimRun,
  clearVerdicts,
  computeCasKey,
  dropVerdict,
  pruneLogs,
  readVerdict,
  releaseRun,
  runIsLive,
  tierOf,
  verdictsDir,
  verdictStats,
  verifyEveryOf,
  writeVerdict,
} from "./cas.js";
import { bunParallelFor, goMemLimitFor, pgliteSnapEnabled, sampleMemoryPressure, watchUsage } from "./pressure.js";
import {
  claimFileKey,
  computeBaseContextHash,
  computeTraceVerdictKey,
  dropFileVerdict,
  FileHasher,
  loadFileTimings,
  makeWholeTreeKeyFactory,
  parseJunitReport,
  readFileTrace,
  readFileVerdict,
  releaseFileKey,
  rtsModeOf,
  rtsStats,
  saveFileTimings,
  traceStableAcrossRun,
  writeFileTrace,
  writeFileVerdict,
} from "./rts.js";
import {
  armOf,
  commandFor,
  e2eSlotsOf,
  gitPlace,
  goThreadsFor,
  injectBunParallel,
  isE2eRun,
  laneOf,
  proctorHome,
  lastFailOf,
  repoConfigOf,
  roleOf,
  slotCountFor,
  slotPolicyForLane,
  typicalMsOf,
} from "./runs.js";
import { NOT_STARTED, remoteArgvOf, remoteReasonOf, remoteRuntime, runRemote } from "./remote.js";
import { countHeldSlots, hasQueuedWaiters, takeSlot } from "./slots.js";
import { maybeAutoSweep, sweepOrphanPostgres } from "./sweeper.js";
import { listWarm, reapWarm, stopWarm, useWarm } from "./warm.js";
import {
  buildVitestArgv,
  computeVitestPackageKey,
  computeVitestSelection,
  createVitestWorkspaceContext,
  expandVitestCommand,
  expandVitestWorkspaceCommand,
  saveVitestState,
  vitestCacheDir,
  vitestSnapshotStable,
  vitestVersionOf,
} from "./vitest.js";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const cliFile = fileURLToPath(import.meta.url);
const preloadFile = path.join(path.dirname(cliFile), "preload.js");
const home = proctorHome();
const activeDir = path.join(home, "active");
const logsDir = path.join(home, "logs");
const logFile = path.join(home, "runs.jsonl");

/** @param {number} pid */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return String(error).includes("EPERM");
  }
};

/** The jobs other proctor runs have open, with dead holders pruned. */
function activeJobs() {
  /** @type {{ pid: number, role: string, lane?: string, arm: string, cmd?: string, at?: string }[]} */
  const jobs = [];
  if (!existsDir(activeDir)) return jobs;
  for (const name of readdirSync(activeDir)) {
    const file = path.join(activeDir, name);
    try {
      const job = JSON.parse(readFileSync(file, "utf8"));
      if (alive(job.pid)) jobs.push(job);
      else rmSync(file, { force: true });
    } catch {
      // Being written or removed by its owner right now.
    }
  }
  return jobs;
}

/** @param {string} dir */
function existsDir(dir) {
  try {
    readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * One `ps` call for both telemetry fields: the CPU% every process on the machine
 * uses before this job starts, and this process's scheduling priority as `ps`
 * shows it (31 normal, 20 utility, 4 background).
 * @returns {{ machineCpu?: number, pri?: number }}
 */
function processSnapshot() {
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,pri=,pcpu="], { encoding: "utf8", timeout: 1_500 });
    let cpu = 0;
    let pri;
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
 * Waits for a slot in the job's lane (`fast` or `heavy`) when slots are enabled.
 * An end-to-end run first waits for one of the few slots such runs share.
 * Samples real XNU memory pressure and load at most every 2 s.
 * @param {import("./runs.d.ts").Lane} lane
 * @param {{ priority?: number, e2e?: boolean }} [opts]
 */
async function admit(lane, { priority, e2e = false } = {}) {
  const policy = slotPolicyForLane(lane);
  if (!policy) return { release: () => {}, slotCount: undefined };
  const leaveE2e = e2e ? await takeSlot({ count: e2eSlotsOf(), root: path.join(home, "slots", "e2e"), priority }) : () => {};
  let sampledAt = 0;
  let count = policy.min;
  const countNow = () => {
    if (Date.now() - sampledAt > 2_000) {
      sampledAt = Date.now();
      count = slotCountNow(policy);
    }
    return count;
  };
  const leaveLane = await takeSlot({ count: countNow, root: path.join(home, "slots", lane), priority });
  return {
    release: () => {
      leaveLane();
      leaveE2e();
    },
    slotCount: count,
  };
}

/** A lane's slot count under this machine's load and memory pressure right now. @param {import("./runs.d.ts").SlotPolicy} policy */
function slotCountNow(policy) {
  const pressure = sampleMemoryPressure({ home });
  return slotCountFor(policy, {
    cores: availableParallelism(),
    load1: loadavg()[0] ?? 0,
    memFree: pressure.memFree,
    pressureTier: pressure.tier,
  });
}

/** The heavy lane's slot count right now, or undefined when slots are off. */
function heavyCapNow() {
  const policy = slotPolicyForLane("heavy");
  return policy ? slotCountNow(policy) : undefined;
}

/**
 * A `bun test` that names one or two test files: seconds of work, which the per-file path
 * answers from its cache or runs in the fast lane.
 * @param {string[]} argv
 */
function namesFewTestFiles(argv) {
  if (path.basename(argv[0] ?? "") !== "bun" || argv[1] !== "test") return false;
  const named = argv.slice(2).filter((arg) => !arg.startsWith("-"));
  return named.length >= 1 && named.length <= 2 && named.every((arg) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(arg));
}

/** Rough SRPT priority hint (ms) for non-RTS commands. @param {string[]} argv @param {import("./runs.d.ts").Lane} lane */
function estimateCommandPriorityMs(argv, lane) {
  if (lane === "fast") return 5_000;
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const arg2 = argv[2] ?? "";
  if (bin === "playwright" || (bin === "bun" && sub === "run" && (arg2 === "e2e" || arg2.startsWith("e2e:")))) {
    return 120_000;
  }
  if (bin === "bun" && sub === "test" && argv.slice(2).some((a) => !a.startsWith("-"))) {
    return 3_000;
  }
  return 60_000;
}

/** @param {string[]} raw */
function parseRunArgs(raw) {
  /** @type {import("./runs.d.ts").Lane | undefined} */
  let lane;
  /** @type {import("./cas.d.ts").GateTier | undefined} */
  let tier;
  let noCas = false;
  let remote = false;
  let i = 0;
  while (i < raw.length) {
    const a = raw[i];
    if (a === "--") {
      i++;
      break;
    }
    if (a === "--lane" && (raw[i + 1] === "fast" || raw[i + 1] === "heavy")) {
      lane = /** @type {import("./runs.d.ts").Lane} */ (raw[i + 1]);
      i += 2;
      continue;
    }
    if (a === "--tier" && (raw[i + 1] === "inner" || raw[i + 1] === "gate")) {
      tier = /** @type {import("./cas.d.ts").GateTier} */ (raw[i + 1]);
      i += 2;
      continue;
    }
    if (a === "--no-cas") {
      noCas = true;
      i++;
      continue;
    }
    if (a === "--remote") {
      remote = true;
      i++;
      continue;
    }
    break;
  }
  return { lane, tier, noCas, remote, argv: raw.slice(i) };
}

/** @param {object} line */
function appendLog(line) {
  try {
    mkdirSync(home, { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(line)}\n`);
  } catch (error) {
    console.error(`proctor: could not write ${logFile}: ${error}`);
  }
}

/**
 * Replays a stored pass and exits, or waits for an identical run that holds the key. Otherwise the
 * caller runs the command, and the return value says whether that run checks a sampled hit, which
 * counts how often a replay would have been wrong.
 * @param {{ casKey: string, casMode: import("./cas.d.ts").CasMode, casDir: string, line: object }} args
 *   `line` holds the runs.jsonl fields a replay logs.
 */
async function replayOrClaim({ casKey, casMode, casDir, line }) {
  if (casMode !== "on" && casMode !== "force") return false;
  let verifying = false;
  const every = verifyEveryOf();
  const waitStart = Date.now();
  let joined = false;
  for (;;) {
    const hit = readVerdict(casDir, casKey);
    if (hit && !joined) verifying = every > 0 && Math.random() * every < 1;
    if (hit && !verifying) {
      const waitMs = Date.now() - waitStart;
      if (hit.stdout.length > 0) process.stdout.write(hit.stdout);
      if (hit.stderr.length > 0) process.stderr.write(hit.stderr);
      if (process.env.PROCTOR_CAS_QUIET !== "1") {
        process.stderr.write(
          joined
            ? `[proctor-cas] joined ${casKey.slice(0, 10)} (waited ${waitMs}ms for an identical ${hit.ms}ms pass)\n`
            : `[proctor-cas] hit ${casKey.slice(0, 10)} (replayed ${hit.ms}ms pass)\n`,
        );
      }
      appendLog({
        ...line,
        cas: joined ? "joined" : "hit",
        casKey,
        savedMs: Math.max(0, hit.ms - waitMs),
        arm: "none",
        clamped: false,
        waitMs,
        ms: 0,
        exit: 0,
        signal: null,
        cores: availableParallelism(),
      });
      process.exit(0);
    }
    // A verifying run checks the cache itself, so it never waits on or blocks anyone.
    if (verifying) break;
    const claim = claimRun(casDir, casKey);
    // The leader holds the key so identical concurrent runs wait for its verdict instead of repeating it.
    if (claim.leader) {
      // Every exit path (pass, fail, signal, spawn error) releases after finish() stores the verdict.
      process.on("exit", () => releaseRun(casDir, casKey));
      break;
    }
    const holder = claim.holder ?? 0;
    if (!runIsLive(holder)) break;
    if (!joined && process.env.PROCTOR_CAS_QUIET !== "1") {
      process.stderr.write(`[proctor-cas] waiting for identical run (pid ${holder}) ${casKey.slice(0, 10)}\n`);
    }
    joined = true;
    // Waits outside admission, so a follower never holds a slot. When the leader fails
    // or stores nothing, the loop claims the key and runs it here.
    while (runIsLive(holder)) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return verifying;
}

/**
 * Copies a child's output to the terminal and a log under `<home>/logs`, and keeps it for a verdict.
 * Undefined, so the child keeps the terminal, unless there is a key or PROCTOR_TEE=1.
 * @param {boolean} hasKey
 */
function startTee(hasKey) {
  if (!hasKey && process.env.PROCTOR_TEE !== "1") return undefined;
  let logPath;
  /** @type {import("node:fs").WriteStream | undefined} */
  let logStream;
  try {
    mkdirSync(logsDir, { recursive: true });
    pruneLogs(logsDir, { maxFiles: 100 });
    logPath = path.join(logsDir, `${Date.now()}-${process.pid}.log`);
    logStream = createWriteStream(logPath);
  } catch {
    logStream = undefined;
  }
  /** @type {Buffer[]} */
  const stdout = [];
  /** @type {Buffer[]} */
  const stderr = [];
  const bytes = { stdout: 0, stderr: 0 };
  let overflowed = false;
  /** @param {"stdout" | "stderr"} name @param {Buffer[]} chunks */
  const sink = (name, chunks) => (/** @type {Buffer} */ chunk) => {
    process[name].write(chunk);
    logStream?.write(chunk);
    if (bytes[name] + chunk.length <= MAX_CAPTURE_BYTES) {
      chunks.push(chunk);
      bytes[name] += chunk.length;
    } else {
      overflowed = true;
    }
  };
  return {
    logPath,
    /** @param {import("node:child_process").ChildProcess} child */
    attach(child) {
      child.stdout?.on("data", sink("stdout", stdout));
      child.stderr?.on("data", sink("stderr", stderr));
    },
    end() {
      logStream?.end();
      return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), overflowed };
    },
  };
}

/**
 * Stores a finished run's pass, drops a cached pass that a verifying run failed, and returns
 * the runs.jsonl `cas` and `casVerify` fields. `output` is what startTee captured.
 * @param {{
 *   casKey: string | undefined, casMode: import("./cas.d.ts").CasMode, casDir: string, verifying: boolean,
 *   code: number | null, output: { stdout: Buffer, stderr: Buffer, overflowed: boolean } | undefined,
 *   rekey: () => Promise<string | undefined>,
 *   verdict: { cmd: string, repo: string | undefined, tier: import("./cas.d.ts").GateTier, ms: number },
 * }} args
 */
async function settleVerdict({ casKey, casMode, casDir, verifying, code, output, rekey, verdict }) {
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

/** @param {string[]} raw */
async function run(raw) {
  const opts = parseRunArgs(raw);
  const argv = opts.argv;
  if (argv.length === 0) {
    console.error("usage: proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--] <command...>");
    process.exit(2);
  }

  mkdirSync(activeDir, { recursive: true });
  const queued = new Date();
  const place = gitPlace(process.cwd());
  const role = roleOf(place);
  const cmdLabel = [path.basename(argv[0] ?? ""), ...argv.slice(1)].join(" ");
  const repoConfig = repoConfigOf(process.cwd());
  const lane =
    opts.lane ??
    laneOf(argv, process.env, {
      lanes: repoConfig.lanes,
      typicalMs: place ? typicalMsOf(logFile, { repo: place.repo, cmd: cmdLabel }) : undefined,
    });
  const tier = opts.tier ?? tierOf(argv);
  const casMode = opts.noCas ? "off" : casModeOf();
  // Judged on the resolved tier, so `--tier gate` keeps a merge-gate run from replaying a pass.
  const eligible = !opts.noCas && casEligible(argv, { ...process.env, PROCTOR_TIER: tier });
  const casDir = verdictsDir();

  // Remote lane: a job asked for with --remote, or a heavy job that would wait here, runs on
  // PROCTOR_REMOTE instead, before any local warm service, RTS, CAS or slot is taken for it.
  if (place?.worktree) {
    const reason = remoteReasonOf({
      repo: place.repo,
      lane,
      asked: opts.remote,
      brief: namesFewTestFiles(argv),
      heavyRoot: path.join(home, "slots", "heavy"),
      cap: heavyCapNow,
    });
    if (reason) {
      const program = /** @type {string} */ (process.env.PROCTOR_REMOTE);
      const remoteArgv = injectBunParallel(remoteArgvOf(argv), Number(process.env.PROCTOR_REMOTE_CORES) || undefined);
      const line = {
        v: 1,
        at: queued.toISOString(),
        cmd: cmdLabel,
        argv: remoteArgv,
        cwd: process.cwd(),
        worktree: place.worktree,
        repo: place.repo,
        role,
        lane,
        tier,
        remote: reason,
      };
      // A remote pass is keyed on the machine and runtime the program reports, asked again on
      // every run, so it replays only for a remote run that reports the same, and never here.
      const remote = eligible
        ? await remoteRuntime({ program, worktree: place.worktree, bin: remoteArgv[0] ?? "" })
        : undefined;
      if (eligible && !remote && process.env.PROCTOR_CAS_QUIET !== "1") {
        process.stderr.write(`[proctor-cas] ${path.basename(program)} --runtime gave no answer, so this run is not cached\n`);
      }
      const rekey = () => computeCasKey({ argv, cwd: process.cwd(), place, tier, remote });
      const casKey = remote ? await rekey() : undefined;
      const verifying = casKey ? await replayOrClaim({ casKey, casMode, casDir, line }) : false;

      const why = reason === "asked" ? "--remote" : `heavy lane ${reason}`;
      process.stderr.write(`[proctor] ${why}: running on ${path.basename(program)}\n`);
      const tee = startTee(Boolean(casKey));
      const { child, done } = runRemote({
        program,
        worktree: place.worktree,
        cwd: process.cwd(),
        argv: remoteArgv,
        cacheDir: path.join(home, "remote"),
        piped: Boolean(tee),
      });
      tee?.attach(child);
      const result = await done;
      // A job proctor sent on its own that never started there runs here after all; --remote does not.
      const fallBack = result.exit === NOT_STARTED && !result.signal && reason !== "asked";
      const cas = fallBack
        ? { cas: "bypass" }
        : await settleVerdict({
            casKey,
            casMode,
            casDir,
            verifying,
            code: result.signal ? null : result.exit,
            output: tee?.end(),
            rekey,
            verdict: { cmd: cmdLabel, repo: place.repo, tier, ms: result.ms },
          });
      appendLog({
        ...line,
        ...cas,
        ...(casKey && { casKey }),
        ...(tee?.logPath && { logPath: tee.logPath }),
        waitMs: 0,
        ms: result.ms,
        exit: result.exit,
        signal: result.signal,
        cores: availableParallelism(),
        ...(fallBack && { fallback: "local" }),
      });
      if (!fallBack) process.exit(result.exit);
      tee?.end();
      if (casKey) releaseRun(casDir, casKey);
      process.stderr.write(`[proctor] ${path.basename(program)} could not start it, so it runs here\n`);
    }
  }
  // An explicit --remote never falls back to running here.
  if (opts.remote) {
    console.error(
      place?.worktree
        ? `proctor: --remote needs PROCTOR_REMOTE set, and ${place.repo} in PROCTOR_REMOTE_REPOS when that is set`
        : "proctor: --remote needs a git worktree",
    );
    process.exit(2);
  }

  if (place?.worktree) {
    const warm = useWarm({ home, cliFile, repo: place.repo, worktree: place.worktree, config: repoConfig.warm });
    Object.assign(process.env, warm.env);
    process.on("exit", warm.release);
  }

  // 0. Ekstazi per-file RTS for `bun test` and simple `bun run test*` scripts.
  if (eligible && place?.worktree && rtsModeOf() === "on") {
    const expanded = expandBunTestCommand({ argv, cwd: process.cwd() });
    if (expanded) {
      const res = await runRts({
        argv,
        expanded,
        place,
        role,
        lane,
        explicitLane: Boolean(opts.lane || process.env.PROCTOR_LANE),
        tier,
        cmdLabel,
        queued,
        casMode,
        casDir,
      });
      if (res?.handled) return;
    } else {
      const workspaceTargets = expandBunWorkspaceTestCommand({ argv, cwd: process.cwd() });
      if (workspaceTargets) {
        const handled = await runWorkspaceRts({
          argv,
          targets: workspaceTargets,
          place,
          role,
          lane,
          explicitLane: Boolean(opts.lane || process.env.PROCTOR_LANE),
          tier,
          cmdLabel,
          queued,
          casMode,
          casDir,
        });
        if (handled) return;
      }
    }
  }

  // 0b. Vitest adapter: native selection (`vitest related`), per-worktree fsModuleCache,
  // dynamic `--maxWorkers`, and workspace `--filter` expansion with proctor CAS + queueing on top.
  if (place?.worktree && rtsModeOf() === "on") {
    const expandedVitest = expandVitestCommand({ argv, cwd: process.cwd() });
    if (expandedVitest) {
      await runVitest({
        argv,
        expanded: expandedVitest,
        cwd: process.cwd(),
        place,
        role,
        lane,
        explicitLane: Boolean(opts.lane || process.env.PROCTOR_LANE),
        tier,
        cmdLabel,
        queued,
        casMode,
        casDir,
        eligible,
        exitOnDone: true,
      });
      return;
    }
    const vitestTargets = expandVitestWorkspaceCommand({ argv, cwd: process.cwd() });
    if (vitestTargets) {
      await runWorkspaceVitest({
        argv,
        targets: vitestTargets,
        place,
        role,
        lane,
        tier,
        cmdLabel,
        queued,
        casMode,
        casDir,
        eligible,
      });
      return;
    }
  }

  // 1. proctor-cas: 0 ms cross-worktree passing-verdict replay on identical unchanged runs.
  const casKey = eligible ? await computeCasKey({ argv, cwd: process.cwd(), place, tier }) : undefined;

  const verifying = casKey
    ? await replayOrClaim({
        casKey,
        casMode,
        casDir,
        line: {
          v: 1,
          at: queued.toISOString(),
          cmd: cmdLabel,
          argv,
          cwd: process.cwd(),
          worktree: place?.worktree,
          repo: place?.repo,
          role,
          lane,
          tier,
        },
      })
    : false;

  // 2. Lane-aware SRPT admission control with real XNU memory pressure.
  const { release, slotCount } = await admit(lane, { priority: estimateCommandPriorityMs(argv, lane), e2e: isE2eRun(argv) });
  const started = new Date();
  const cores = availableParallelism();
  const arm = armOf(started);
  const marker = path.join(activeDir, `${process.pid}.json`);
  writeFileSync(
    marker,
    JSON.stringify({ pid: process.pid, role, lane, tier, arm, cmd: cmdLabel, at: started.toISOString() }),
  );
  const pressure = sampleMemoryPressure({ home });
  const others = activeJobs().filter((job) => job.pid !== process.pid);
  const heldHeavy = countHeldSlots(path.join(home, "slots", "heavy"));
  const activeHeavy = Math.max(
    others.filter((job) => (job.lane ?? "heavy") === "heavy").length,
    Math.max(0, heldHeavy - (lane === "heavy" ? 1 : 0)),
  );
  const activeFast = others.filter((job) => job.lane === "fast").length;

  const goThreads = goThreadsFor(role, cores);
  const goMemLimit = goMemLimitFor(pressure.totalMemBytes, pressure.tier);
  const bunParallel =
    lane === "heavy"
      ? bunParallelFor({ cores, activeHeavy, tier: pressure.tier, totalMemBytes: pressure.totalMemBytes })
      : undefined;
  const effectiveArgv = injectBunParallel(argv, bunParallel);
  const command = commandFor(effectiveArgv, role, arm);

  const snapshot = processSnapshot();
  const before = {
    load1: loadavg()[0],
    load5: loadavg()[1],
    machineCpu: snapshot.machineCpu,
    activeBg: others.filter((job) => job.role === "bg").length,
    activeFg: others.filter((job) => job.role === "fg").length,
    activeHeavy,
    activeFast,
    pri: snapshot.pri,
    memFree: pressure.memFree,
    pressureLevel: pressure.level,
    pressureTier: pressure.tier,
    compressedPct: Number((pressure.compressedRatio * 100).toFixed(1)),
    swapoutsPerSec: pressure.swapoutsPerSec,
  };

  // Opportunistic background sweep of idle orphan test Postgres containers (at most every 30 min).
  if (lane === "heavy") maybeAutoSweep(home, cliFile);

  const tee = startTee(Boolean(casKey));

  // Its own process group, so stopping the run stops everything it started.
  const child = spawn(command[0] ?? "", command.slice(1), {
    stdio: tee ? ["inherit", "pipe", "pipe"] : "inherit",
    detached: true,
    env: {
      ...process.env,
      PROCTOR_JOB: "1",
      PROCTOR_LANE: lane,
      PROCTOR_TIER: tier,
      ...(goThreads && { GOMAXPROCS: String(goThreads) }),
      ...(goMemLimit && { GOMEMLIMIT: goMemLimit }),
      ...(bunParallel && { PROCTOR_WORKERS: String(bunParallel) }),
    },
  });

  tee?.attach(child);
  const usage = child.pid ? watchUsage(child.pid) : () => ({});

  /** @type {NodeJS.Signals[]} */
  const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of forwarded) {
    process.on(signal, () => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // The group has already exited.
      }
    });
  }

  let finished = false;
  /** @param {number | null} code @param {NodeJS.Signals | null} signal */
  const finish = async (code, signal) => {
    if (finished) return;
    finished = true;
    release();
    rmSync(marker, { force: true });
    const output = tee?.end();

    const ms = Date.now() - started.getTime();
    // The slot is already released, so the rehash in settleVerdict never holds one.
    const cas = await settleVerdict({
      casKey,
      casMode,
      casDir,
      verifying,
      code,
      output,
      rekey: () => computeCasKey({ argv, cwd: process.cwd(), place, tier }),
      verdict: { cmd: cmdLabel, repo: place?.repo, tier, ms },
    });

    const endPressure = sampleMemoryPressure({ home });
    const line = {
      v: 1,
      at: queued.toISOString(),
      cmd: cmdLabel,
      argv,
      cwd: process.cwd(),
      worktree: place?.worktree,
      repo: place?.repo,
      role,
      lane,
      tier,
      ...cas,
      ...(casKey && { casKey }),
      ...(tee?.logPath && { logPath: tee.logPath }),
      arm,
      clamped: command !== effectiveArgv,
      goThreads,
      goMemLimit,
      bunParallel,
      slots: lane === "fast" ? (process.env.PROCTOR_FAST_SLOTS ?? process.env.PROCTOR_SLOTS) : (process.env.PROCTOR_HEAVY_SLOTS ?? process.env.PROCTOR_SLOTS),
      slotCount,
      waitMs: started.getTime() - queued.getTime(),
      ms,
      exit: code,
      signal,
      cores,
      ...usage(),
      ...before,
      load1End: loadavg()[0],
      memFreeEnd: endPressure.memFree,
      pressureTierEnd: endPressure.tier,
      compressedPctEnd: Number((endPressure.compressedRatio * 100).toFixed(1)),
    };
    appendLog(line);
    process.exit(code ?? 128 + (signal ? constants.signals[signal] : 1));
  };

  child.on("error", (error) => {
    console.error(`proctor: ${error.message}`);
    void finish(127, null);
  });
  child.on(tee ? "close" : "exit", (code, signal) => void finish(code, signal));
}

/**
 * Loads optional repo-local `test-timings.json` (Bun's `--timings` file) as a fallback
 * duration hint when proctor's own `file-timings.json` has not seen a file yet.
 * @param {string} cwd
 * @param {string | undefined} timingsPath
 * @returns {Record<string, number>}
 */
function readRepoTimings(cwd, timingsPath) {
  if (!timingsPath) return {};
  try {
    const raw = JSON.parse(readFileSync(path.resolve(cwd, timingsPath), "utf8"));
    return raw?.files && typeof raw.files === "object" ? raw.files : {};
  } catch {
    return {};
  }
}

/**
 * Ekstazi-style per-file test selection + machine-wide file single-flight for
 * `bun test` / `bun run test*`. Returns true when handled.
 * @param {{
 *   argv: string[],
 *   expanded: import("./bun-test.d.ts").ExpandedBunTest,
 *   cwd?: string,
 *   preHasher?: FileHasher,
 *   exitOnDone?: boolean,
 *   place: import("./runs.d.ts").GitPlace,
 *   role: import("./runs.d.ts").Role,
 *   lane: import("./runs.d.ts").Lane,
 *   explicitLane?: boolean,
 *   tier: import("./cas.d.ts").GateTier,
 *   cmdLabel: string,
 *   queued: Date,
 *   casMode: import("./cas.d.ts").CasMode,
 *   casDir: string,
 * }} ctx
 */
async function runRts(ctx) {
  const {
    argv,
    expanded,
    place,
    role,
    lane,
    explicitLane = false,
    tier,
    cmdLabel,
    queued,
    casMode,
    casDir,
    exitOnDone = true,
  } = ctx;
  const cwd = ctx.cwd ?? process.cwd();
  const worktree = realpathSync(place.worktree);
  const realCwd = realpathSync(cwd);
  const files = discoverTestFiles({
    worktree,
    cwd: realCwd,
    positionals: expanded.positionals,
    ignorePatterns: expanded.ignorePatterns,
  });
  if (files.length === 0) return { handled: false };

  const repoId = place.repo || path.basename(worktree);
  const effectiveEnv = { ...process.env, ...expanded.scriptEnv };
  const preHasher = ctx.preHasher ?? new FileHasher(worktree);
  const baseContextHash = await computeBaseContextHash({
    worktree,
    cwd: realCwd,
    bunBin: expanded.bunBin,
    keyFlags: expanded.keyFlags,
    runner: expanded.runner,
    env: effectiveEnv,
    hasher: preHasher,
  });
  const wholeTreeKeyFor = makeWholeTreeKeyFactory({ argv, cwd: realCwd, place, tier, env: effectiveEnv });
  const timings = { ...readRepoTimings(realCwd, expanded.timingsPath), ...loadFileTimings(home, repoId) };

  /**
   * Evaluates one file against the current trace & verdict cache.
   * @param {string} file
   * @param {FileHasher} hasher
   */
  const evalFile = async (file, hasher) => {
    const trace = readFileTrace(casDir, repoId, file);
    /** @type {string | undefined} */
    let verdictKey;
    if (trace) {
      verdictKey = trace.untraceable
        ? await wholeTreeKeyFor(file)
        : computeTraceVerdictKey({ baseContextHash, trace, hasher });
    }
    const verdict =
      verdictKey && (casMode === "on" || casMode === "force") ? readFileVerdict(casDir, verdictKey) : undefined;
    return { file, trace, verdictKey, verdict };
  };

  /** @type {{ file: string, verdictKey: string, verdict: import("./rts.d.ts").FileVerdict }[]} */
  const hits = [];
  /** @type {{ file: string, verdictKey?: string, claimKey?: string }[]} */
  const misses = [];

  for (const file of files) {
    const res = await evalFile(file, preHasher);
    if (res.verdict && res.verdictKey) {
      hits.push({ file, verdictKey: res.verdictKey, verdict: res.verdict });
    } else {
      misses.push({ file, verdictKey: res.verdictKey });
    }
  }

  // Sampled verification: preserve PROCTOR_CAS_VERIFY invariant for per-file hits.
  /** @type {Map<string, { file: string, verdictKey: string, verdict: import("./rts.d.ts").FileVerdict }>} */
  const verifySet = new Map();
  if (hits.length > 0 && (casMode === "on" || casMode === "force")) {
    const every = verifyEveryOf();
    if (every === 1) {
      for (const h of hits) verifySet.set(h.file, h);
    } else if (every > 1 && Math.random() * every < 1) {
      const pick = hits[Math.floor(Math.random() * hits.length)];
      if (pick) verifySet.set(pick.file, pick);
    }
  }
  const keptHits = hits.filter((h) => !verifySet.has(h.file));
  const initialHitCount = keptHits.length;

  /**
   * Fast-exit replay when zero files executed locally (all cached or joined).
   * @param {{ joinedCount: number, waitMs: number }} info
   */
  const finishReplay = ({ joinedCount, waitMs }) => {
    const savedMs = keptHits.reduce((sum, h) => sum + (Number(h.verdict.ms) || 0), 0);
    const cachedTests = keptHits.reduce((sum, h) => sum + (Number(h.verdict.tests) || 0), 0);
    const allJoined = joinedCount > 0 && initialHitCount === 0;
    process.stdout.write(` ${cachedTests} pass\n 0 fail\nRan ${cachedTests} tests across ${files.length} files (cached).\n`);
    if (process.env.PROCTOR_CAS_QUIET !== "1") {
      const tag = allJoined
        ? `[proctor-cas] joined (rts: ${joinedCount}/${files.length} files, waited ${waitMs}ms, ${(savedMs / 1000).toFixed(2)}s saved)\n`
        : `[proctor-cas] hit (rts: ${keptHits.length}/${files.length} files cached, ${joinedCount > 0 ? `${joinedCount} joined, ` : ""}${(savedMs / 1000).toFixed(2)}s saved)\n`;
      process.stderr.write(tag);
    }
    const summary = {
      handled: true,
      cas: allJoined ? "joined" : "hit",
      rts: {
        total: files.length,
        hit: initialHitCount,
        ran: 0,
        joined: joinedCount,
        verified: 0,
        mismatches: 0,
      },
      savedMs: Math.max(0, savedMs - waitMs),
      waitMs,
      ms: 0,
      exit: 0,
      signal: null,
    };
    if (!exitOnDone) return summary;
    appendLog({
      v: 1,
      at: queued.toISOString(),
      cmd: cmdLabel,
      argv,
      cwd,
      worktree: place.worktree,
      repo: place.repo,
      role,
      lane,
      tier,
      cas: summary.cas,
      rts: summary.rts,
      savedMs: summary.savedMs,
      arm: "none",
      clamped: false,
      waitMs,
      ms: 0,
      exit: 0,
      signal: null,
      cores: availableParallelism(),
    });
    process.exit(0);
  };

  if (misses.length === 0 && verifySet.size === 0) {
    return finishReplay({ joinedCount: 0, waitMs: 0 });
  }

  // Sort misses slowest-first (LPT) so stragglers always start first.
  misses.sort((a, b) => (timings[b.file] ?? 2_000) - (timings[a.file] ?? 2_000));

  // Track active per-file claims so any exit path releases them cleanly.
  /** @type {Set<string>} */
  const heldClaims = new Set();
  const releaseClaims = (/** @type {string[]} */ keys) => {
    for (const k of keys) {
      if (heldClaims.delete(k)) releaseFileKey(casDir, k);
    }
  };
  const onProcessExit = () => {
    for (const k of heldClaims) releaseFileKey(casDir, k);
    heldClaims.clear();
  };
  process.on("exit", onProcessExit);

  // Pre-assign single-flight claim keys for every missed file (when CAS replay is active).
  const useSingleFlight = casMode === "on" || casMode === "force";
  if (useSingleFlight) {
    for (const m of misses) {
      m.claimKey = m.verdictKey ?? (await wholeTreeKeyFor(m.file));
    }
  }

  /** @type {{ file: string, verdictKey?: string, claimKey?: string }[]} */
  let pendingMisses = [...misses];
  /** @type {{ file: string, verdictKey: string, verdict: import("./rts.d.ts").FileVerdict }[]} */
  let pendingVerify = [...verifySet.values()];
  /** @type {{ file: string, verdictKey?: string, claimKey: string, holder: number }[]} */
  let waiting = [];

  let joinedCount = 0;
  let totalRanCount = 0;
  /** @type {string[]} */
  const failedFiles = [];
  let totalVerifiedCount = 0;
  let totalMismatches = 0;
  let totalStoredCount = 0;
  let totalChangedCount = 0;
  let totalWaitMs = 0;
  let totalExecMs = 0;
  /** @type {number | null} */
  let finalExit = 0;
  /** @type {NodeJS.Signals | null} */
  let finalSignal = null;
  /** @type {string | undefined} */
  let logPath;
  /** @type {import("node:fs").WriteStream | undefined} */
  let logStream;
  /** @type {any} */
  let firstBefore;
  /** @type {number | undefined} */
  let lastParallel;
  /** @type {number | undefined} */
  let lastSlotCount;
  let lastLane = lane;
  let lastArm = "none";
  let lastClamped = false;
  let lastGoThreads;
  let lastGoMemLimit;

  const ensureLogStream = () => {
    if (logStream) return;
    try {
      mkdirSync(logsDir, { recursive: true });
      pruneLogs(logsDir, { maxFiles: 100 });
      logPath = path.join(logsDir, `${Date.now()}-${process.pid}.log`);
      logStream = createWriteStream(logPath);
    } catch {
      logStream = undefined;
    }
  };

  const SHORT_TEST_MAX_FILES = 2;
  const SHORT_TEST_MAX_MS = 5_000;
  const TARGETED_SINGLE_MAX_MS = 30_000;
  const isTargetedSingle = expanded.positionals.length > 0 && files.length <= SHORT_TEST_MAX_FILES;

  /**
   * Executes one batch of files via `bun test`, tees output, and stores per-file verdicts.
   * Short 1–2 file checks (`<= 5 s` estimated) and explicitly targeted 1–2 file runs
   * (`<= 30 s` estimated) admit on the `fast` lane so they never wait 60–200 s behind
   * an already-running multi-file suite holding the heavy lane.
   * @param {{ file: string, verdictKey?: string, claimKey?: string }[]} batch
   * @param {number} remainingEstMs
   */
  const runBatch = async (batch, remainingEstMs) => {
    const batchLane =
      !explicitLane &&
      lane === "heavy" &&
      batch.length <= SHORT_TEST_MAX_FILES &&
      (remainingEstMs <= SHORT_TEST_MAX_MS || (isTargetedSingle && remainingEstMs <= TARGETED_SINGLE_MAX_MS))
        ? "fast"
        : lane;
    lastLane = batchLane;
    const admitStart = Date.now();
    const { release, slotCount } = await admit(batchLane, { priority: Math.max(100, remainingEstMs) });
    const started = new Date();
    totalWaitMs += started.getTime() - admitStart;
    lastSlotCount = slotCount;

    const cores = availableParallelism();
    const arm = armOf(started);
    lastArm = arm;
    const marker = path.join(activeDir, `${process.pid}.json`);
    writeFileSync(
      marker,
      JSON.stringify({ pid: process.pid, role, lane: batchLane, tier, arm, cmd: cmdLabel, at: started.toISOString() }),
    );
    const pressure = sampleMemoryPressure({ home });
    const others = activeJobs().filter((job) => job.pid !== process.pid);
    const heldHeavy = countHeldSlots(path.join(home, "slots", "heavy"));
    const activeHeavy = Math.max(
      others.filter((job) => (job.lane ?? "heavy") === "heavy").length,
      Math.max(0, heldHeavy - (batchLane === "heavy" ? 1 : 0)),
    );
    const activeFast = others.filter((job) => job.lane === "fast").length;

    const goThreads = goThreadsFor(role, cores);
    const goMemLimit = goMemLimitFor(pressure.totalMemBytes, pressure.tier);
    lastGoThreads = goThreads;
    lastGoMemLimit = goMemLimit;
    const rawParallel = bunParallelFor({
      cores,
      activeHeavy,
      tier: pressure.tier,
      totalMemBytes: pressure.totalMemBytes,
    });
    const cappedParallel = rawParallel
      ? Math.max(1, Math.min(rawParallel, expanded.requestedParallel ?? rawParallel, batch.length))
      : expanded.requestedParallel
        ? Math.max(1, Math.min(expanded.requestedParallel, batch.length))
        : undefined;
    lastParallel = cappedParallel;

    if (!firstBefore) {
      const snapshot = processSnapshot();
      firstBefore = {
        load1: loadavg()[0],
        load5: loadavg()[1],
        machineCpu: snapshot.machineCpu,
        activeBg: others.filter((job) => job.role === "bg").length,
        activeFg: others.filter((job) => job.role === "fg").length,
        activeHeavy,
        activeFast,
        pri: snapshot.pri,
        memFree: pressure.memFree,
        pressureLevel: pressure.level,
        pressureTier: pressure.tier,
        compressedPct: Number((pressure.compressedRatio * 100).toFixed(1)),
        swapoutsPerSec: pressure.swapoutsPerSec,
      };
    }

    if (lane === "heavy") maybeAutoSweep(home, cliFile);
    ensureLogStream();

    const scratchDir = mkdtempSync(path.join(tmpdir(), "proctor-rts-"));
    const traceDir = path.join(scratchDir, "traces");
    const junitPath = path.join(scratchDir, "junit.xml");
    mkdirSync(traceDir, { recursive: true });

    const cwdRelFiles = batch.map((item) => {
      const rel = path.relative(realCwd, path.join(worktree, item.file)).split(path.sep).join("/");
      return rel.startsWith(".") ? rel : `./${rel}`;
    });
    // Always pass `--parallel=<N>` (even `=1`) for multi-file batches so Bun isolates
    // each file's preload state and `require.cache` into its own worker VM.
    const effectiveParallel = batch.length > 1 ? (cappedParallel ?? 1) : undefined;
    const bunArgv = [
      ...(expanded.runner?.command ?? [expanded.bunBin, "test"]),
      ...(effectiveParallel ? [`--parallel=${effectiveParallel}`] : []),
      `--preload=${preloadFile}`,
      "--reporter=junit",
      `--reporter-outfile=${junitPath}`,
      ...expanded.passThroughFlags,
      ...cwdRelFiles,
    ];
    const command = commandFor(bunArgv, role, arm);
    lastClamped = command !== bunArgv;

    const { code, signal } = await new Promise((resolve) => {
      const child = spawn(command[0] ?? "", command.slice(1), {
        cwd: realCwd,
        stdio: ["inherit", "pipe", "pipe"],
        detached: true,
        env: {
          ...effectiveEnv,
          PROCTOR_JOB: "1",
          PROCTOR_LANE: batchLane,
          PROCTOR_TIER: tier,
          PROCTOR_HOME: home,
          PROCTOR_TRACE_DIR: traceDir,
          PROCTOR_WORKTREE: worktree,
          PROCTOR_PGLITE_SNAP: pgliteSnapEnabled({
            totalMemBytes: pressure.totalMemBytes,
            tier: pressure.tier,
            env: effectiveEnv,
          })
            ? "on"
            : "off",
          ...(goThreads && { GOMAXPROCS: String(goThreads) }),
          ...(goMemLimit && { GOMEMLIMIT: goMemLimit }),
          ...(cappedParallel && { PROCTOR_WORKERS: String(cappedParallel) }),
        },
      });
      child.stdout?.on("data", (/** @type {Buffer} */ chunk) => {
        process.stdout.write(chunk);
        logStream?.write(chunk);
      });
      child.stderr?.on("data", (/** @type {Buffer} */ chunk) => {
        process.stderr.write(chunk);
        logStream?.write(chunk);
      });
      /** @type {NodeJS.Signals[]} */
      const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"];
      /** @type {Map<NodeJS.Signals, () => void>} */
      const handlers = new Map();
      for (const sig of forwarded) {
        const fn = () => {
          try {
            if (child.pid) process.kill(-child.pid, sig);
          } catch {
            // Already exited.
          }
        };
        handlers.set(sig, fn);
        process.on(sig, fn);
      }
      let settled = false;
      const done = (/** @type {number | null} */ c, /** @type {NodeJS.Signals | null} */ s) => {
        if (settled) return;
        settled = true;
        for (const [sig, fn] of handlers) process.off(sig, fn);
        resolve({ code: c, signal: s });
      };
      child.on("error", (error) => {
        console.error(`proctor: ${error.message}`);
        done(127, null);
      });
      child.on("close", (c, s) => done(c, s));
    });

    release();
    rmSync(marker, { force: true });

    const ms = Date.now() - started.getTime();
    totalExecMs += ms;
    totalRanCount += batch.length;
    if (signal) finalSignal = signal;
    if (code !== 0 && finalExit === 0) finalExit = code;

    const junitMap = existsSync(junitPath) ? parseJunitReport(readFileSync(junitPath, "utf8")) : new Map();
    const postHasher = new FileHasher(worktree);
    const postWholeTreeKeyFor = makeWholeTreeKeyFactory({ argv, cwd: realCwd, place, tier, env: effectiveEnv });
    /** @type {Record<string, number>} */
    const timingUpdates = {};

    for (const item of batch) {
      const cwdRel = path.relative(realCwd, path.join(worktree, item.file)).split(path.sep).join("/");
      const j = junitMap.get(item.file) ?? junitMap.get(cwdRel) ?? junitMap.get(`./${cwdRel}`);
      const filePassed = Boolean(j ? j.passed : code === 0 && junitMap.size === 0);

      const verifiedHit = verifySet.get(item.file);
      if (verifiedHit && code !== null) {
        totalVerifiedCount++;
        if (!filePassed) {
          totalMismatches++;
          dropFileVerdict(casDir, verifiedHit.verdictKey);
        }
      }

      if (!filePassed) {
        failedFiles.push(item.file);
        continue;
      }
      if (j) timingUpdates[item.file] = j.ms;

      const traceKey = createHash("sha256").update(item.file).digest("hex").slice(0, 24);
      const emittedPath = path.join(traceDir, `${traceKey}.json`);
      if (!existsSync(emittedPath) || casMode === "off") continue;
      try {
        /** @type {import("./rts.d.ts").FileTrace} */
        const trace = JSON.parse(readFileSync(emittedPath, "utf8"));
        if (trace.file !== item.file) continue;
        let finalKey;
        let changed = false;
        if (trace.untraceable) {
          const postKey = await postWholeTreeKeyFor(item.file);
          const preKey = await wholeTreeKeyFor(item.file);
          if (postKey && preKey && postKey === preKey) finalKey = postKey;
          else changed = true;
        } else if (traceStableAcrossRun(trace, preHasher, postHasher, started.getTime())) {
          finalKey = computeTraceVerdictKey({ baseContextHash, trace, hasher: postHasher });
        } else {
          changed = true;
        }
        if (changed) {
          totalChangedCount++;
        } else if (finalKey) {
          writeFileTrace(casDir, repoId, trace);
          writeFileVerdict(casDir, finalKey, {
            file: item.file,
            repo: place.repo,
            exit: 0,
            ms: j?.ms ?? ms,
            tests: j?.tests ?? 0,
            assertions: j?.assertions ?? 0,
            skipped: j?.skipped ?? 0,
          });
          totalStoredCount++;
        }
      } catch {
        // Ignore malformed trace.
      }
    }

    saveFileTimings(home, repoId, timingUpdates);
    rmSync(scratchDir, { recursive: true, force: true });

    // Release batch claims AFTER verdicts are persisted so waiting peers read hits immediately.
    releaseClaims(batch.map((b) => b.claimKey).filter((k) => typeof k === "string"));
  };

  // Cooperative single-flight & wave execution loop:
  // - If running solo, claim and run all misses in a single `bun test` invocation (zero extra spawns).
  // - If other heavy jobs are active, claim a bounded wave so concurrent worktrees cooperatively shard
  //   shared files without duplicating executions across agents.
  const loopWaitStart = Date.now();
  while (pendingMisses.length > 0 || pendingVerify.length > 0 || waiting.length > 0) {
    /** @type {{ file: string, verdictKey?: string, claimKey?: string }[]} */
    const batch = [];

    if (pendingVerify.length > 0) {
      for (const v of pendingVerify) batch.push({ file: v.file, verdictKey: v.verdictKey });
      pendingVerify = [];
    }

    if (pendingMisses.length > 0) {
      const activeHeavyNow = Math.max(
        activeJobs().filter((job) => (job.lane ?? "heavy") === "heavy").length,
        countHeldSlots(path.join(home, "slots", "heavy")),
      );
      const queuedNow = hasQueuedWaiters(path.join(home, "slots", lane));
      const waveBudget =
        (activeHeavyNow > 0 || queuedNow) && pendingMisses.length > 4
          ? Math.max(2, Math.min(6, bunParallelFor({ cores: availableParallelism(), activeHeavy: activeHeavyNow }) ?? 4))
          : pendingMisses.length;
      /** @type {typeof pendingMisses} */
      const nextPending = [];
      for (const m of pendingMisses) {
        if (!useSingleFlight || !m.claimKey) {
          batch.push(m);
          continue;
        }
        // Re-check verdict in case a peer just finished this file.
        const fresh = await evalFile(m.file, preHasher);
        if (fresh.verdict && fresh.verdictKey) {
          keptHits.push({ file: m.file, verdictKey: fresh.verdictKey, verdict: fresh.verdict });
          joinedCount++;
          continue;
        }
        if (batch.length >= waveBudget) {
          nextPending.push(m);
          continue;
        }
        const claim = claimFileKey(casDir, m.claimKey);
        if (claim.leader) {
          heldClaims.add(m.claimKey);
          batch.push(m);
        } else if (claim.holder && runIsLive(claim.holder)) {
          waiting.push({ file: m.file, verdictKey: m.verdictKey, claimKey: m.claimKey, holder: claim.holder });
        } else {
          // Dead holder cleared on retry; try once more next pass or run directly.
          const retry = claimFileKey(casDir, m.claimKey);
          if (retry.leader) {
            heldClaims.add(m.claimKey);
            batch.push(m);
          } else {
            batch.push(m);
          }
        }
      }
      pendingMisses = nextPending;
    }

    if (batch.length > 0) {
      const remainingEstMs = [...batch, ...pendingMisses].reduce((s, item) => s + (timings[item.file] ?? 2_000), 0);
      await runBatch(batch, remainingEstMs);
      if (finalSignal) break;
      continue;
    }

    // Nothing claimed locally right now: wait outside admission for live leaders to finish their files.
    if (waiting.length > 0) {
      /** @type {typeof waiting} */
      const stillWaiting = [];
      const freshHasher = new FileHasher(worktree);
      for (const w of waiting) {
        const res = await evalFile(w.file, freshHasher);
        if (res.verdict && res.verdictKey) {
          keptHits.push({ file: w.file, verdictKey: res.verdictKey, verdict: res.verdict });
          joinedCount++;
          continue;
        }
        if (!runIsLive(w.holder)) {
          // Leader exited without storing a passing verdict (e.g. failed or killed); run it ourselves.
          pendingMisses.push({ file: w.file, verdictKey: w.verdictKey, claimKey: w.claimKey });
          continue;
        }
        stillWaiting.push(w);
      }
      waiting = stillWaiting;
      if (pendingMisses.length > 0) continue;
      if (waiting.length > 0) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  logStream?.end();
  process.off("exit", onProcessExit);

  // If every single file was either already cached or joined from live peers, replay cleanly.
  if (totalRanCount === 0) {
    return finishReplay({ joinedCount, waitMs: Date.now() - loopWaitStart });
  }

  const savedMs = keptHits.reduce((sum, h) => sum + (Number(h.verdict.ms) || 0), 0);
  const cachedTests = keptHits.reduce((sum, h) => sum + (Number(h.verdict.tests) || 0), 0);
  if (keptHits.length > 0 && process.env.PROCTOR_CAS_QUIET !== "1") {
    process.stderr.write(
      `[proctor-rts] ${keptHits.length}/${files.length} files cached${joinedCount > 0 ? ` (${joinedCount} joined)` : ""} (${totalRanCount} ran, ${cachedTests} cached tests, ${(savedMs / 1000).toFixed(2)}s saved)\n`,
    );
  }

  const endPressure = sampleMemoryPressure({ home });
  const casVerify = totalVerifiedCount > 0 ? (totalMismatches > 0 ? "mismatch" : "match") : undefined;
  const casStatus =
    totalVerifiedCount > 0 && misses.length === 0
      ? "verify"
      : totalChangedCount > 0 && totalStoredCount === 0 && keptHits.length === 0
        ? "changed"
        : keptHits.length > 0
          ? "partial"
          : casMode === "shadow"
            ? totalStoredCount > 0
              ? "shadow-stored"
              : "shadow"
            : "miss";
  const summary = {
    handled: true,
    cas: casStatus,
    casVerify,
    logPath,
    rts: {
      total: files.length,
      hit: initialHitCount,
      ran: totalRanCount,
      joined: joinedCount,
      verified: totalVerifiedCount,
      mismatches: totalMismatches,
      ...(failedFiles.length > 0 && { failed: failedFiles.sort() }),
    },
    savedMs,
    arm: lastArm,
    clamped: lastClamped,
    goThreads: lastGoThreads,
    goMemLimit: lastGoMemLimit,
    bunParallel: lastParallel,
    slotCount: lastSlotCount,
    waitMs: totalWaitMs,
    ms: totalExecMs,
    exit: finalExit,
    signal: finalSignal,
    firstBefore,
    endPressure,
  };
  if (!exitOnDone) return summary;
  appendLog({
    v: 1,
    at: queued.toISOString(),
    cmd: cmdLabel,
    argv,
    cwd,
    worktree: place.worktree,
    repo: place.repo,
    role,
    lane,
    ...(lastLane !== lane && { admittedLane: lastLane }),
    tier,
    cas: casStatus,
    ...(casVerify && { casVerify }),
    ...(logPath && { logPath }),
    rts: summary.rts,
    savedMs,
    arm: lastArm,
    clamped: lastClamped,
    goThreads: lastGoThreads,
    goMemLimit: lastGoMemLimit,
    bunParallel: lastParallel,
    slots: lastLane === "fast" ? (process.env.PROCTOR_FAST_SLOTS ?? process.env.PROCTOR_SLOTS) : (process.env.PROCTOR_HEAVY_SLOTS ?? process.env.PROCTOR_SLOTS),
    slotCount: lastSlotCount,
    waitMs: totalWaitMs,
    ms: totalExecMs,
    exit: finalExit,
    signal: finalSignal,
    cores: availableParallelism(),
    ...(firstBefore ?? {}),
    load1End: loadavg()[0],
    memFreeEnd: endPressure.memFree,
    pressureTierEnd: endPressure.tier,
    compressedPctEnd: Number((endPressure.compressedRatio * 100).toFixed(1)),
  });
  process.exit(finalExit ?? 128 + (finalSignal ? constants.signals[finalSignal] : 1));
}

/**
 * Runs a workspace `bun run --filter ... test` command by expanding each matched
 * workspace package through `runRts`, sharing per-file verdicts with package-local runs.
 * @param {{
 *   argv: string[],
 *   targets: import("./bun-test.d.ts").WorkspaceTestTarget[],
 *   place: import("./runs.d.ts").GitPlace,
 *   role: import("./runs.d.ts").Role,
 *   lane: import("./runs.d.ts").Lane,
 *   explicitLane?: boolean,
 *   tier: import("./cas.d.ts").GateTier,
 *   cmdLabel: string,
 *   queued: Date,
 *   casMode: import("./cas.d.ts").CasMode,
 *   casDir: string,
 * }} ctx
 */
async function runWorkspaceRts(ctx) {
  const { argv, targets, place, role, lane, explicitLane, tier, cmdLabel, queued, casMode, casDir } = ctx;
  const worktree = realpathSync(place.worktree);
  const sharedHasher = new FileHasher(worktree);
  const rts = { total: 0, hit: 0, ran: 0, joined: 0, verified: 0, mismatches: 0 };
  let savedMs = 0;
  let waitMs = 0;
  let execMs = 0;
  /** @type {number | null} */
  let finalExit = 0;
  /** @type {NodeJS.Signals | null} */
  let finalSignal = null;
  let anyHandled = false;
  let firstBefore;
  let lastParallel;
  let lastSlotCount;
  let lastLane = lane;
  let lastArm = "none";
  let lastClamped = false;

  for (const target of targets) {
    const pkgArgv = [target.expanded.bunBin, "run", target.expanded.expandedFromScript ?? "test"];
    const res = await runRts({
      argv: pkgArgv,
      expanded: target.expanded,
      cwd: target.cwd,
      preHasher: sharedHasher,
      exitOnDone: false,
      place,
      role,
      lane,
      explicitLane,
      tier,
      cmdLabel: `${cmdLabel} (${target.name})`,
      queued,
      casMode,
      casDir,
    });
    if (!res?.handled) continue;
    anyHandled = true;
    rts.total += res.rts.total;
    rts.hit += res.rts.hit;
    rts.ran += res.rts.ran;
    rts.joined += res.rts.joined;
    rts.verified += res.rts.verified;
    rts.mismatches += res.rts.mismatches;
    savedMs += res.savedMs ?? 0;
    waitMs += res.waitMs ?? 0;
    execMs += res.ms ?? 0;
    if (!firstBefore && res.firstBefore) firstBefore = res.firstBefore;
    if (res.bunParallel !== undefined) lastParallel = res.bunParallel;
    if (res.slotCount !== undefined) lastSlotCount = res.slotCount;
    if (res.arm && res.arm !== "none") lastArm = res.arm;
    if (res.clamped) lastClamped = true;
    if (res.signal && !finalSignal) finalSignal = res.signal;
    if (res.exit !== 0 && finalExit === 0) finalExit = res.exit;
    if (finalSignal) break;
  }

  if (!anyHandled) return false;
  const casStatus =
    rts.ran === 0
      ? rts.joined > 0 && rts.hit === 0
        ? "joined"
        : "hit"
      : rts.hit > 0 || rts.joined > 0
        ? "partial"
        : casMode === "shadow"
          ? "shadow"
          : "miss";
  const casVerify = rts.verified > 0 ? (rts.mismatches > 0 ? "mismatch" : "match") : undefined;
  const endPressure = sampleMemoryPressure({ home });
  appendLog({
    v: 1,
    at: queued.toISOString(),
    cmd: cmdLabel,
    argv,
    cwd: process.cwd(),
    worktree: place.worktree,
    repo: place.repo,
    role,
    lane,
    tier,
    cas: casStatus,
    ...(casVerify && { casVerify }),
    rts,
    savedMs,
    arm: lastArm,
    clamped: lastClamped,
    bunParallel: lastParallel,
    slots: lastLane === "fast" ? (process.env.PROCTOR_FAST_SLOTS ?? process.env.PROCTOR_SLOTS) : (process.env.PROCTOR_HEAVY_SLOTS ?? process.env.PROCTOR_SLOTS),
    slotCount: lastSlotCount,
    waitMs,
    ms: execMs,
    exit: finalExit,
    signal: finalSignal,
    cores: availableParallelism(),
    ...(firstBefore ?? {}),
    load1End: loadavg()[0],
    memFreeEnd: endPressure.memFree,
    pressureTierEnd: endPressure.tier,
    compressedPctEnd: Number((endPressure.compressedRatio * 100).toFixed(1)),
  });
  process.exit(finalExit ?? 128 + (finalSignal ? constants.signals[finalSignal] : 1));
}

/**
 * Runs a single Vitest package target with whole-command CAS + single-flight dedup,
 * Vitest native `related` selection since last passing baseline, per-worktree
 * `fsModuleCache`, and dynamic `--maxWorkers` under proctor's slot pool.
 * @param {{
 *   argv: string[],
 *   expanded: import("./vitest.d.ts").ExpandedVitest,
 *   cwd: string,
 *   place: import("./runs.d.ts").GitPlace,
 *   role: import("./runs.d.ts").Role,
 *   lane: import("./runs.d.ts").Lane,
 *   explicitLane?: boolean,
 *   tier: import("./cas.d.ts").GateTier,
 *   cmdLabel: string,
 *   queued: Date,
 *   casMode: import("./cas.d.ts").CasMode,
 *   casDir: string,
 *   eligible: boolean,
 *   workspaceCtx?: import("./vitest.d.ts").VitestWorkspaceContext,
 *   exitOnDone?: boolean,
 * }} ctx
 */
async function runVitest(ctx) {
  const {
    argv,
    expanded,
    cwd,
    place,
    role,
    lane,
    explicitLane = false,
    tier,
    cmdLabel,
    queued,
    casMode,
    casDir,
    eligible,
    workspaceCtx,
    exitOnDone = true,
  } = ctx;
  const worktree = realpathSync(place.worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = path.relative(worktree, realCwd).split(path.sep).join("/") || ".";
  const effectiveEnv = { ...process.env, ...expanded.scriptEnv };
  const vitestVer = await vitestVersionOf(expanded.binPrefix, realCwd);

  // 1. Cross-worktree content-keyed cache + single-flight dedup.
  // For workspace subdirectory packages, key on package + transitive workspace deps + root configs
  // so edits in unrelated packages or docs still hit in 0 ms across worktrees.
  let effectiveCasDir = casDir;
  let casKey;
  let isPkgScopedKey = false;
  if (eligible) {
    const pkgKey = await computeVitestPackageKey({
      worktree,
      cwd: realCwd,
      repo: place.repo,
      expanded,
      env: effectiveEnv,
      vitestVersion: vitestVer.raw,
      workspaceCtx,
    });
    if (pkgKey) {
      casKey = pkgKey;
      effectiveCasDir = path.join(casDir, "vitest-pkg");
      isPkgScopedKey = true;
    } else {
      casKey = await computeCasKey({ argv, cwd: realCwd, place, tier, env: effectiveEnv });
    }
  }

  let verifying = false;
  let claimedCasKey = false;
  const releaseCasClaim = () => {
    if (claimedCasKey && casKey) {
      claimedCasKey = false;
      releaseRun(effectiveCasDir, casKey);
    }
  };
  const onExitRelease = () => releaseCasClaim();

  if (casKey && (casMode === "on" || casMode === "force")) {
    const every = verifyEveryOf();
    const waitStart = Date.now();
    let joined = false;
    for (;;) {
      const hit = readVerdict(effectiveCasDir, casKey);
      if (hit && !joined) verifying = every > 0 && Math.random() * every < 1;
      if (hit && !verifying) {
        const waitMs = Date.now() - waitStart;
        if (hit.stdout.length > 0) process.stdout.write(hit.stdout);
        if (hit.stderr.length > 0) process.stderr.write(hit.stderr);
        if (process.env.PROCTOR_CAS_QUIET !== "1") {
          process.stderr.write(
            joined
              ? `[proctor-cas] joined ${casKey.slice(0, 10)} (waited ${waitMs}ms for an identical ${hit.ms}ms pass)\n`
              : `[proctor-cas] hit ${casKey.slice(0, 10)} (replayed ${hit.ms}ms pass)\n`,
          );
        }
        const summary = {
          cas: joined ? "joined" : "hit",
          savedMs: Math.max(0, hit.ms - waitMs),
          waitMs,
          ms: 0,
          exit: 0,
          signal: /** @type {NodeJS.Signals | null} */ (null),
          vitest: { mode: "cas-hit", reason: joined ? "joined" : isPkgScopedKey ? "pkg-hit" : "hit", changedFiles: 0 },
        };
        if (!exitOnDone) return summary;
        appendLog({
          v: 1,
          at: queued.toISOString(),
          cmd: cmdLabel,
          argv,
          cwd: realCwd,
          worktree: place.worktree,
          repo: place.repo,
          role,
          lane,
          tier,
          cas: summary.cas,
          casKey,
          vitest: summary.vitest,
          savedMs: summary.savedMs,
          arm: "none",
          clamped: false,
          waitMs,
          ms: 0,
          exit: 0,
          signal: null,
          cores: availableParallelism(),
        });
        process.exit(0);
      }
      if (verifying) break;
      const claim = claimRun(effectiveCasDir, casKey);
      if (claim.leader) {
        claimedCasKey = true;
        process.on("exit", onExitRelease);
        break;
      }
      const holder = claim.holder ?? 0;
      if (!runIsLive(holder)) break;
      if (!joined && process.env.PROCTOR_CAS_QUIET !== "1") {
        process.stderr.write(`[proctor-cas] waiting for identical run (pid ${holder}) ${casKey.slice(0, 10)}\n`);
      }
      joined = true;
      while (runIsLive(holder)) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // 2. Native Vitest selection (`vitest related`) since last passing baseline.
  let selection = await computeVitestSelection({
    home,
    worktree,
    cwd: realCwd,
    repo: place.repo,
    expanded,
    env: effectiveEnv,
    vitestVersion: vitestVer.raw,
    tier,
    workspaceCtx,
  });
  if (verifying && selection.mode === "related") {
    selection = { ...selection, mode: "full", reason: "cas-verify" };
  }

  // 3. Admit via 2-lane slot pool + sample XNU memory pressure + budget `--maxWorkers`.
  // Targeted 1–2 file runs route to the `fast` lane (matching `bun test` 853b042)
  // so quick single-file checks neither wait behind nor starve multi-package suites.
  const isTargetedShort = expanded.positionals.length > 0 && expanded.positionals.length <= 2;
  const effectiveLane = !explicitLane && lane === "heavy" && isTargetedShort ? "fast" : lane;
  const priorityHint = selection.mode === "related" || isTargetedShort ? 5_000 : 60_000;
  const admitStart = Date.now();
  const { release, slotCount } = await admit(effectiveLane, { priority: priorityHint });
  const started = new Date();
  const waitMs = started.getTime() - admitStart;
  const cores = availableParallelism();
  const arm = armOf(started);
  const marker = path.join(activeDir, `${process.pid}.json`);
  writeFileSync(
    marker,
    JSON.stringify({ pid: process.pid, role, lane: effectiveLane, tier, arm, cmd: cmdLabel, at: started.toISOString() }),
  );
  const pressure = sampleMemoryPressure({ home });
  const others = activeJobs().filter((job) => job.pid !== process.pid);
  const heldHeavy = countHeldSlots(path.join(home, "slots", "heavy"));
  const activeHeavy = Math.max(
    others.filter((job) => (job.lane ?? "heavy") === "heavy").length,
    Math.max(0, heldHeavy - (effectiveLane === "heavy" ? 1 : 0)),
  );
  const activeFast = others.filter((job) => job.lane === "fast").length;

  const goThreads = goThreadsFor(role, cores);
  const goMemLimit = goMemLimitFor(pressure.totalMemBytes, pressure.tier);
  const maxWorkers =
    lane === "heavy"
      ? bunParallelFor({ cores, activeHeavy, tier: pressure.tier, totalMemBytes: pressure.totalMemBytes })
      : undefined;
  const cacheDir = vitestCacheDir(home, worktree, relCwd);
  const vitestArgv = buildVitestArgv({
    expanded,
    selection,
    worktree,
    maxWorkers,
    cacheDir,
    vitestMajor: vitestVer.major,
  });
  const command = commandFor(vitestArgv, role, arm);

  const snapshot = processSnapshot();
  const before = {
    load1: loadavg()[0],
    load5: loadavg()[1],
    machineCpu: snapshot.machineCpu,
    activeBg: others.filter((job) => job.role === "bg").length,
    activeFg: others.filter((job) => job.role === "fg").length,
    activeHeavy,
    activeFast,
    pri: snapshot.pri,
    memFree: pressure.memFree,
    pressureLevel: pressure.level,
    pressureTier: pressure.tier,
    compressedPct: Number((pressure.compressedRatio * 100).toFixed(1)),
    swapoutsPerSec: pressure.swapoutsPerSec,
  };

  if (lane === "heavy") maybeAutoSweep(home, cliFile);

  const shouldTee = Boolean(casKey) || process.env.PROCTOR_TEE === "1";
  let logPath;
  /** @type {import("node:fs").WriteStream | undefined} */
  let logStream;
  /** @type {Buffer[]} */
  const stdoutChunks = [];
  /** @type {Buffer[]} */
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let overflowed = false;

  if (shouldTee) {
    try {
      mkdirSync(logsDir, { recursive: true });
      pruneLogs(logsDir, { maxFiles: 100 });
      logPath = path.join(logsDir, `${Date.now()}-${process.pid}.log`);
      logStream = createWriteStream(logPath);
    } catch {
      logStream = undefined;
    }
  }

  const { code, signal } = await new Promise((resolve) => {
    const child = spawn(command[0] ?? "", command.slice(1), {
      cwd: realCwd,
      stdio: shouldTee ? ["inherit", "pipe", "pipe"] : "inherit",
      detached: true,
      env: {
        ...effectiveEnv,
        PROCTOR_JOB: "1",
        PROCTOR_LANE: lane,
        PROCTOR_TIER: tier,
        ...(goThreads && { GOMAXPROCS: String(goThreads) }),
        ...(goMemLimit && { GOMEMLIMIT: goMemLimit }),
        ...(maxWorkers && { PROCTOR_WORKERS: String(maxWorkers) }),
      },
    });
    if (shouldTee && child.stdout && child.stderr) {
      child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
        process.stdout.write(chunk);
        logStream?.write(chunk);
        if (stdoutBytes + chunk.length <= MAX_CAPTURE_BYTES) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        } else {
          overflowed = true;
        }
      });
      child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
        process.stderr.write(chunk);
        logStream?.write(chunk);
        if (stderrBytes + chunk.length <= MAX_CAPTURE_BYTES) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        } else {
          overflowed = true;
        }
      });
    }
    /** @type {NodeJS.Signals[]} */
    const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"];
    /** @type {Map<NodeJS.Signals, () => void>} */
    const handlers = new Map();
    for (const sig of forwarded) {
      const fn = () => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          // Already exited.
        }
      };
      handlers.set(sig, fn);
      process.on(sig, fn);
    }
    let settled = false;
    const done = (/** @type {number | null} */ c, /** @type {NodeJS.Signals | null} */ s) => {
      if (settled) return;
      settled = true;
      for (const [sig, fn] of handlers) process.off(sig, fn);
      resolve({ code: c, signal: s });
    };
    child.on("error", (error) => {
      console.error(`proctor: ${error.message}`);
      done(127, null);
    });
    child.on(shouldTee ? "close" : "exit", (c, s) => done(c, s));
  });

  release();
  rmSync(marker, { force: true });
  logStream?.end();

  const ms = Date.now() - started.getTime();
  let casStatus = casKey ? (verifying ? "verify" : casMode === "shadow" ? "shadow" : "miss") : "bypass";
  const passed = code === 0;

  // Persist per-worktree Vitest passing baseline (and clean-HEAD repo baseline)
  // only for full/related suites (not targeted single-file runs) and only if the tree stayed stable.
  if (passed && expanded.canSelect && selection.snapshot && (await vitestSnapshotStable(worktree, selection.snapshot))) {
    saveVitestState(selection.statePath, selection.snapshot, selection.headStatePath);
  }

  const casPassed = casKey !== undefined && passed && !overflowed && casMode !== "off";
  const postCasKey = casPassed
    ? isPkgScopedKey
      ? await computeVitestPackageKey({
          worktree,
          cwd: realCwd,
          repo: place.repo,
          expanded,
          env: effectiveEnv,
          vitestVersion: vitestVer.raw,
        })
      : await computeCasKey({ argv, cwd: realCwd, place, tier, env: effectiveEnv })
    : undefined;
  const storable = casPassed && postCasKey === casKey;
  if (casPassed && !storable) casStatus = "changed";
  const casVerify = verifying && code !== null ? (code === 0 ? "match" : "mismatch") : undefined;
  if (casKey && casVerify === "mismatch") dropVerdict(effectiveCasDir, casKey);
  if (casKey && storable) {
    const stored = writeVerdict(effectiveCasDir, casKey, {
      cmd: cmdLabel,
      repo: place.repo,
      tier,
      exit: 0,
      ms,
      stdout: Buffer.concat(stdoutChunks),
      stderr: Buffer.concat(stderrChunks),
    });
    if (stored && casMode === "shadow") casStatus = "shadow-stored";
  }

  releaseCasClaim();
  process.off("exit", onExitRelease);

  const vitestMeta = {
    mode: selection.mode,
    reason: selection.reason,
    changedFiles: selection.changedFiles?.length ?? 0,
    ...(maxWorkers && { maxWorkers }),
    ...(vitestVer.major >= 4 && !expanded.hasCustomCache && { fsCache: true }),
  };

  if (selection.mode === "related" && process.env.PROCTOR_CAS_QUIET !== "1") {
    process.stderr.write(
      `[proctor-vitest] related (${selection.changedFiles?.length ?? 0} changed file(s), ${ms}ms)\n`,
    );
  }

  const endPressure = sampleMemoryPressure({ home });
  const summary = {
    cas: casStatus,
    casVerify,
    logPath,
    vitest: vitestMeta,
    savedMs: 0,
    arm,
    clamped: command !== vitestArgv,
    goThreads,
    goMemLimit,
    maxWorkers,
    slotCount,
    waitMs,
    ms,
    exit: code,
    signal,
    before,
    endPressure,
  };
  if (!exitOnDone) return summary;
  appendLog({
    v: 1,
    at: queued.toISOString(),
    cmd: cmdLabel,
    argv,
    cwd: realCwd,
    worktree: place.worktree,
    repo: place.repo,
    role,
    lane,
    ...(effectiveLane !== lane && { admittedLane: effectiveLane }),
    tier,
    cas: casStatus,
    ...(casKey && { casKey }),
    ...(casVerify && { casVerify }),
    ...(logPath && { logPath }),
    vitest: vitestMeta,
    arm,
    clamped: summary.clamped,
    goThreads,
    goMemLimit,
    slots: lane === "fast" ? (process.env.PROCTOR_FAST_SLOTS ?? process.env.PROCTOR_SLOTS) : (process.env.PROCTOR_HEAVY_SLOTS ?? process.env.PROCTOR_SLOTS),
    slotCount,
    waitMs,
    ms,
    exit: code,
    signal,
    cores,
    ...before,
    load1End: loadavg()[0],
    memFreeEnd: endPressure.memFree,
    pressureTierEnd: endPressure.tier,
    compressedPctEnd: Number((endPressure.compressedRatio * 100).toFixed(1)),
  });
  process.exit(code ?? 128 + (signal ? constants.signals[signal] : 1));
}

/**
 * Expands workspace `--filter ... test` commands containing Vitest packages into
 * per-package `runVitest` invocations (and passes through any non-Vitest packages).
 * @param {{
 *   argv: string[],
 *   targets: import("./vitest.d.ts").WorkspaceVitestTarget[],
 *   place: import("./runs.d.ts").GitPlace,
 *   role: import("./runs.d.ts").Role,
 *   lane: import("./runs.d.ts").Lane,
 *   explicitLane?: boolean,
 *   tier: import("./cas.d.ts").GateTier,
 *   cmdLabel: string,
 *   queued: Date,
 *   casMode: import("./cas.d.ts").CasMode,
 *   casDir: string,
 *   eligible: boolean,
 * }} ctx
 */
async function runWorkspaceVitest(ctx) {
  const { argv, targets, place, role, lane, tier, cmdLabel, queued, casMode, casDir, eligible } = ctx;

  // 1. Whole-workspace CAS fast path: if the entire tree matches an earlier passing run,
  // replay in 0 ms without expanding individual packages.
  const wsCasKey = eligible ? await computeCasKey({ argv, cwd: process.cwd(), place, tier }) : undefined;
  let claimedWsKey = false;
  const releaseWsClaim = () => {
    if (claimedWsKey && wsCasKey) {
      claimedWsKey = false;
      releaseRun(casDir, wsCasKey);
    }
  };
  const onWsExit = () => releaseWsClaim();
  if (wsCasKey && (casMode === "on" || casMode === "force")) {
    const every = verifyEveryOf();
    const waitStart = Date.now();
    let joined = false;
    let verifying = false;
    for (;;) {
      const hit = readVerdict(casDir, wsCasKey);
      if (hit && !joined) verifying = every > 0 && Math.random() * every < 1;
      if (hit && !verifying) {
        const waitMs = Date.now() - waitStart;
        if (hit.stdout.length > 0) process.stdout.write(hit.stdout);
        if (hit.stderr.length > 0) process.stderr.write(hit.stderr);
        if (process.env.PROCTOR_CAS_QUIET !== "1") {
          process.stderr.write(
            joined
              ? `[proctor-cas] joined ${wsCasKey.slice(0, 10)} (waited ${waitMs}ms for an identical ${hit.ms}ms pass)\n`
              : `[proctor-cas] hit ${wsCasKey.slice(0, 10)} (replayed ${hit.ms}ms pass)\n`,
          );
        }
        appendLog({
          v: 1,
          at: queued.toISOString(),
          cmd: cmdLabel,
          argv,
          cwd: process.cwd(),
          worktree: place.worktree,
          repo: place.repo,
          role,
          lane,
          tier,
          cas: joined ? "joined" : "hit",
          casKey: wsCasKey,
          vitest: { mode: "workspace", targets: targets.length, hit: targets.length, related: 0, full: 0 },
          savedMs: Math.max(0, hit.ms - waitMs),
          arm: "none",
          clamped: false,
          waitMs,
          ms: 0,
          exit: 0,
          signal: null,
          cores: availableParallelism(),
        });
        process.exit(0);
      }
      if (verifying) break;
      const claim = claimRun(casDir, wsCasKey);
      if (claim.leader) {
        claimedWsKey = true;
        process.on("exit", onWsExit);
        break;
      }
      const holder = claim.holder ?? 0;
      if (!runIsLive(holder)) break;
      joined = true;
      while (runIsLive(holder)) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // 2. Shared workspace git context + concurrent per-package execution (bounded by proctor slots).
  const workspaceCtx = createVitestWorkspaceContext(place.worktree);
  const wsStarted = Date.now();
  let savedMs = 0;
  let waitMs = 0;
  /** @type {number | null} */
  let finalExit = 0;
  /** @type {NodeJS.Signals | null} */
  let finalSignal = null;
  let firstBefore;
  let lastSlotCount;
  let lastArm = "none";
  let lastClamped = false;
  let hitCount = 0;
  let relatedCount = 0;
  let fullCount = 0;

  const results = await Promise.all(
    targets.map(async (target) => {
      if (target.kind === "vitest") {
        return {
          kind: /** @type {const} */ ("vitest"),
          res: await runVitest({
            argv: target.pkgArgv,
            expanded: target.expanded,
            cwd: target.cwd,
            place,
            role,
            lane,
            tier,
            cmdLabel: `${cmdLabel} (${target.name})`,
            queued,
            casMode,
            casDir,
            eligible,
            workspaceCtx,
            exitOnDone: false,
          }),
        };
      }
      // Non-Vitest package in a mixed workspace (e.g., `node --test`).
      const t0 = Date.now();
      const { code, signal } = await new Promise((resolve) => {
        const child = spawn(target.pkgArgv[0] ?? "", target.pkgArgv.slice(1), {
          cwd: target.cwd,
          stdio: "inherit",
          detached: true,
          env: { ...process.env, ...target.scriptEnv, PROCTOR_JOB: "1", PROCTOR_LANE: lane, PROCTOR_TIER: tier },
        });
        child.on("error", () => resolve({ code: 127, signal: null }));
        child.on("exit", (c, s) => resolve({ code: c, signal: s }));
      });
      return { kind: /** @type {const} */ ("passthrough"), exit: code, signal, ms: Date.now() - t0 };
    }),
  );

  for (const item of results) {
    if (item.kind === "vitest") {
      const { res } = item;
      savedMs += res.savedMs ?? 0;
      waitMs += res.waitMs ?? 0;
      if (!firstBefore && res.before) firstBefore = res.before;
      if (res.slotCount !== undefined) lastSlotCount = res.slotCount;
      if (res.arm && res.arm !== "none") lastArm = res.arm;
      if (res.clamped) lastClamped = true;
      if (res.vitest?.mode === "cas-hit") hitCount++;
      else if (res.vitest?.mode === "related") relatedCount++;
      else fullCount++;
      if (res.signal && !finalSignal) finalSignal = res.signal;
      if (res.exit !== 0 && finalExit === 0) finalExit = res.exit;
    } else {
      if (item.signal && !finalSignal) finalSignal = item.signal;
      if (item.exit !== 0 && finalExit === 0) finalExit = item.exit;
    }
  }

  const execMs = Date.now() - wsStarted;
  if (wsCasKey && finalExit === 0 && casMode !== "off") {
    const postKey = await computeCasKey({ argv, cwd: process.cwd(), place, tier });
    if (postKey === wsCasKey) {
      writeVerdict(casDir, wsCasKey, {
        cmd: cmdLabel,
        repo: place.repo,
        tier,
        exit: 0,
        ms: execMs,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
    }
  }
  releaseWsClaim();
  process.off("exit", onWsExit);

  const endPressure = sampleMemoryPressure({ home });
  const casStatus = hitCount === targets.length ? "hit" : hitCount > 0 ? "partial" : "miss";
  appendLog({
    v: 1,
    at: queued.toISOString(),
    cmd: cmdLabel,
    argv,
    cwd: process.cwd(),
    worktree: place.worktree,
    repo: place.repo,
    role,
    lane,
    tier,
    cas: casStatus,
    vitest: { mode: "workspace", targets: targets.length, hit: hitCount, related: relatedCount, full: fullCount },
    savedMs,
    arm: lastArm,
    clamped: lastClamped,
    slots: lane === "fast" ? (process.env.PROCTOR_FAST_SLOTS ?? process.env.PROCTOR_SLOTS) : (process.env.PROCTOR_HEAVY_SLOTS ?? process.env.PROCTOR_SLOTS),
    slotCount: lastSlotCount,
    waitMs,
    ms: execMs,
    exit: finalExit,
    signal: finalSignal,
    cores: availableParallelism(),
    ...(firstBefore ?? {}),
    load1End: loadavg()[0],
    memFreeEnd: endPressure.memFree,
    pressureTierEnd: endPressure.tier,
    compressedPctEnd: Number((endPressure.compressedRatio * 100).toFixed(1)),
  });
  process.exit(finalExit ?? 128 + (finalSignal ? constants.signals[finalSignal] : 1));
}

/** @param {number[]} values @param {number} q */
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
};

/** @param {string[]} argv */
function report(argv) {
  const sinceAt = argv.indexOf("--since");
  const since = sinceAt >= 0 ? new Date(argv[sinceAt + 1] ?? "") : new Date(0);
  /** @type {any[]} */
  let rows = [];
  try {
    rows = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    console.log(`No runs logged yet in ${logFile}.`);
    return;
  }
  rows = rows.filter((row) => new Date(row.at) >= since);
  const verified = rows.filter((r) => r.casVerify);
  const mismatches = verified.filter((r) => r.casVerify === "mismatch");
  rows = rows.filter((row) => row.exit === 0);

  // A joined run waited for an identical run and replayed its pass, so it counts as a hit.
  const casHits = rows.filter((r) => r.cas === "hit" || r.cas === "joined");
  const casPartial = rows.filter((r) => r.cas === "partial");
  const casJoined = casHits.filter((r) => r.cas === "joined").length;
  const casMisses = rows.filter((r) => r.cas === "miss" || r.cas === "shadow" || r.cas === "shadow-stored" || r.cas === "changed");
  const casChanged = casMisses.filter((r) => r.cas === "changed").length;
  const savedSec = rows.reduce((sum, r) => sum + (Number(r.savedMs) || 0), 0) / 1000;
  if (casHits.length + casPartial.length + casMisses.length > 0) {
    const denom = casHits.length + casPartial.length + casMisses.length;
    const rate = (((casHits.length + casPartial.length) / denom) * 100).toFixed(1);
    console.log(
      `CAS cache: ${casHits.length} hits / ${casPartial.length} partial / ${casMisses.length} misses (${rate}% hit+partial, ${savedSec.toFixed(1)}s saved)`,
    );
    if (casJoined + casChanged > 0) {
      console.log(`  ${casJoined} hits joined an identical run in flight; ${casChanged} passes not stored because files changed during the run`);
    }
  }
  if (verified.length > 0) {
    console.log(`CAS verify: ${verified.length} sampled hits rerun, ${mismatches.length} failed where the cache said pass`);
    for (const r of mismatches) console.log(`  - ${r.at} ${r.repo ?? "-"} ${r.cmd}`);
  }
  if (casHits.length + casMisses.length + verified.length > 0) console.log("");

  /** @type {Map<string, Record<string, number[]>>} */
  const groups = new Map();
  for (const row of rows) {
    if (row.role === "fg" && row.activeBg === 0 && !row.lane) continue;
    const lane = row.lane ?? "legacy";
    const key = `${row.repo ?? "-"}  ${lane}  ${row.role}  ${row.cmd}`;
    const arms = groups.get(key) ?? { none: [], clamp: [] };
    arms[row.arm ?? "none"]?.push(row.ms / 1000);
    groups.set(key, arms);
  }
  console.log("repo  lane  role  command | unclamped n p50 p90 | clamped n p50 p90");
  for (const [key, arms] of [...groups].sort()) {
    const cell = (/** @type {number[]} */ v) =>
      v.length ? `${v.length} ${quantile(v, 0.5).toFixed(1)}s ${quantile(v, 0.9).toFixed(1)}s` : "0 - -";
    console.log(`${key} | ${cell(arms.none ?? [])} | ${cell(arms.clamp ?? [])}`);
  }
}

function status() {
  const pressure = sampleMemoryPressure({ home });
  const jobs = activeJobs();
  const fastPolicy = slotPolicyForLane("fast");
  const heavyPolicy = slotPolicyForLane("heavy");
  const cores = availableParallelism();
  const load1 = loadavg()[0] ?? 0;
  const stats = verdictStats(verdictsDir());
  const rts = rtsStats(verdictsDir());

  console.log(`proctor status (${home})`);
  console.log(
    `  Memory pressure: ${pressure.tier} (xnu_level=${pressure.level}, compressed=${(pressure.compressedRatio * 100).toFixed(1)}%, swapouts/s=${pressure.swapoutsPerSec})`,
  );
  console.log(`  CPU load1:       ${load1.toFixed(2)} / ${cores} cores`);
  console.log(
    `  Fast lane cap:   ${fastPolicy ? slotCountFor(fastPolicy, { cores, load1, pressureTier: pressure.tier }) : "off"}`,
  );
  console.log(
    `  Heavy lane cap:  ${heavyPolicy ? slotCountFor(heavyPolicy, { cores, load1, pressureTier: pressure.tier }) : "off"}`,
  );
  console.log(`  E2E at once:     ${heavyPolicy ? e2eSlotsOf() || "no limit" : "off"}`);
  console.log(`  CAS verdicts:    ${stats.count} entries (${(stats.totalBytes / 1024 / 1024).toFixed(2)} MiB) in ${stats.dir}`);
  console.log(
    `  RTS per-file:    ${rts.verdictCount} verdicts, ${rts.traceCount} traces (${(rts.totalBytes / 1024 / 1024).toFixed(2)} MiB)`,
  );
  console.log(`  Active jobs:     ${jobs.length}`);
  for (const j of jobs) {
    console.log(`    - [${j.lane ?? "heavy"}/${j.role}] pid=${j.pid} ${j.cmd ?? ""}`);
  }
}

/** @param {string[]} argv */
function sweepCmd(argv) {
  const dryRun = argv.includes("--dry-run");
  const quiet = argv.includes("--quiet");
  const ageIdx = argv.indexOf("--max-age");
  const maxAgeMin =
    ageIdx >= 0
      ? Number(argv[ageIdx + 1])
      : Number(process.env.PROCTOR_SWEEP_MAX_AGE_MIN ?? 120);
  const res = sweepOrphanPostgres({ dryRun, maxAgeMin: Number.isFinite(maxAgeMin) ? maxAgeMin : 120 });
  if (quiet) return;
  console.log(
    `Scanned ${res.scanned} running containers: ${res.candidates.length} orphan test Postgres candidates, ${dryRun ? "0 reaped (dry-run)" : `${res.reaped.length} reaped`}, ${res.skippedActive.length} skipped (active).`,
  );
  for (const c of res.candidates) {
    const tag = dryRun ? "would-reap" : res.reaped.some((r) => r.id === c.id) ? "reaped" : "skipped";
    console.log(`  - [${tag}] ${c.name} (${c.image}, created ${c.createdAt})`);
  }
  for (const e of res.errors) {
    console.error(`  ! error removing ${e.name}: ${e.error}`);
  }
}

/** @param {string[]} argv */
function casCmd(argv) {
  const sub = argv[0] ?? "stats";
  const dir = verdictsDir();
  if (sub === "stats") {
    const s = verdictStats(dir);
    console.log(`CAS verdicts: ${s.count} entries (${(s.totalBytes / 1024 / 1024).toFixed(2)} MiB) in ${s.dir}`);
    return;
  }
  if (sub === "clear") {
    const removed = clearVerdicts(dir);
    console.log(`Cleared ${removed} CAS verdict entries from ${dir}`);
    return;
  }
  console.error("usage: proctor cas <stats|clear>");
  process.exit(2);
}

/** @param {string[]} argv */
async function warmCmd(argv) {
  const sub = argv[0] ?? "list";
  if (sub === "list") {
    const leases = listWarm(home);
    if (leases.length === 0) console.log("No warm services.");
    for (const lease of leases) {
      const state =
        lease.users.length > 0
          ? `in use by ${lease.users.join(", ")}`
          : `idle ${Math.round(lease.idleForMs / 1000)}s, stops in ${Math.max(0, Math.round((lease.idleMs - lease.idleForMs) / 1000))}s`;
      console.log(`${lease.repo}/${lease.name}: ${state} (stop: ${lease.stop} in ${lease.cwd})`);
    }
    return;
  }
  if (sub === "stop") {
    const name = argv.slice(1).find((arg) => !arg.startsWith("-"));
    const results = stopWarm(home, { name, force: argv.includes("--force") });
    if (results.length === 0) console.log("No warm services.");
    for (const r of results) console.log(`${r.repo}/${r.name}: ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
    return;
  }
  if (sub === "reap") {
    await reapWarm(home);
    return;
  }
  console.error("usage: proctor warm [list|stop [<name>] [--force]]");
  process.exit(2);
}

/** Lines that name a failure: a gate (`FAIL lint`), a test (`(fail)`, `✗`) or an error. */
const FAILURE_LINE = /\bFAIL\b|\(fail\)|✗|^\s*error:/;

/** Prints this worktree's newest failed run: what failed, where its log is, and how to run it again. */
function lastFailCmd() {
  const place = gitPlace(process.cwd());
  if (!place?.worktree) {
    console.error("proctor last-fail: not in a git worktree");
    process.exit(2);
  }
  const found = lastFailOf(logFile, { worktree: place.worktree });
  if (!found) {
    console.log(`No failed run in ${place.worktree}.`);
    return;
  }
  const { row, passedSince } = found;
  const how = row.signal ? `killed by ${row.signal}` : `exit ${row.exit}`;
  console.log(`${row.cmd}: ${how} after ${((row.ms ?? 0) / 1000).toFixed(1)}s, ${row.at}`);
  if (passedSince) console.log("It has passed since.");
  for (const file of row.rts?.failed ?? []) console.log(`  failed: ${file}`);
  if (row.logPath && existsSync(row.logPath)) {
    const lines = readFileSync(row.logPath, "utf8")
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .split("\n")
      .filter((line) => FAILURE_LINE.test(line))
      .map((line) => line.trim());
    for (const line of [...new Set(lines)].slice(0, 12)) console.log(`  ${line}`);
    console.log(`log: ${row.logPath}`);
  }
  // The job ran the real binary; the rerun goes through PATH so the shim sees it.
  const quote = (/** @type {string} */ word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
  const rerun = row.argv ? [path.basename(row.argv[0]), ...row.argv.slice(1)].map(quote).join(" ") : row.cmd;
  console.log(`rerun: cd ${quote(row.cwd)} && ${rerun}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "run") await run(rest);
else if (command === "status") status();
else if (command === "report") report(rest);
else if (command === "sweep") sweepCmd(rest);
else if (command === "cas") casCmd(rest);
else if (command === "warm") await warmCmd(rest);
else if (command === "last-fail") lastFailCmd();
else {
  console.error(
    "usage: proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--] <command...> | proctor status | proctor report | proctor sweep | proctor cas <stats|clear> | proctor warm [list|stop] | proctor last-fail",
  );
  process.exit(2);
}
