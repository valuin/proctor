#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import type { ExpandedBunTest, WorkspaceTestTarget } from "./bun-test.ts";
import { casEligible, casKeyFromSnapshot, clearVerdicts, computeCasKey, readVerdict, tierOf, type VerdictKey, verdictsDir, verdictStats } from "./cas.ts";
import type { CompoundPlan } from "./compound.ts";
import { plain, readPackage, type SplitScript } from "./command.ts";
import { type CasMode, configOf, GateTier, Lane, type Role } from "./config.ts";
import { runtimeVersionOf, worktreeSnapshot } from "./hash.ts";
import { type Invocation, invocationOf, isDiffScoped } from "./invocation.ts";
import type { Forecast, Tee } from "./job.ts";
import {
  activeJobs,
  appendLog,
  cliFile,
  enterSlot,
  exitCodeOf,
  home,
  logFile,
  quiet,
  replayOrClaim,
  replayTail,
  runHead,
  runTail,
  saveLog,
  settleVerdict,
  slotCountNow,
  slotsRoot,
  spawnJob,
  startTee,
} from "./job.ts";
import { acquire, type Lease, stillHeld, waitForDirChange } from "./lease.js";
import type { Plan } from "./plan.ts";
import { backgroundCount, bunParallelFor, pgliteSnapEnabled, sampleMemoryPressure } from "./pressure.ts";
import type { CooldownScope, remoteCooldown, RemoteReason } from "./remote.ts";
import type { ShardRun } from "./split.ts";
import type { FileHasher, FileVerdict, JunitFileResult } from "./rts.ts";
import type { Arm, GitPlace, Routing } from "./runs.ts";
import {
  admissionLaneOf,
  commandFor,
  formatDemand,
  gitPlace,
  injectBunParallel,
  laneOf,
  lastFailOf,
  lightTimedRun,
  repoConfigOf,
  roleOf,
  runRows,
  scriptDemand,
  scriptHistory,
  shortTimedTest,
  slotCountFor,
  slotPolicyForLane,
  timedTestHistory,
  commandTimes,
} from "./runs.ts";
import { countHeldSlots, hasQueuedWaiters } from "./slots.js";
import { readJson } from "./store.ts";
import type { ExpandedVitest, VitestSelection, VitestWorkspaceContext, WorkspaceVitestTarget } from "./vitest.ts";

const preloadFile = path.join(path.dirname(cliFile), `preload${path.extname(cliFile)}`);

type Job = {
  queued: Date; cmd: string; inv: Invocation; cwd: string; place: GitPlace | undefined;
  role: Role; lane: Lane; explicitLane: boolean; tier: GateTier;
  timedKey: ReturnType<typeof timedTestHistory>;
  cooldownScope?: CooldownScope;
  localOnly?: true;
  remoteFallback?: true;
  timings: (overflow?: boolean) => ReturnType<typeof commandTimes>;
  routing?: Routing;
  casMode: CasMode; casDir: string; eligible: boolean; followUpArgv?: string[];
};
type WorktreeJob = Job & { place: GitPlace };

const headOf = (job: Job, argv = job.inv.argv) => ({
  ...runHead({ ...job, argv }),
  remoteCooldown: job.cooldownScope ? true : undefined,
  localOnly: job.localOnly,
  cooldownScope: job.cooldownScope,
  remoteFallback: job.remoteFallback,
  routing: job.routing,
});
type Slot = Awaited<ReturnType<typeof enterSlot>>;
type Before = ReturnType<Slot["before"]>;

type RtsCounts = { total: number; hit: number; ran: number; joined: number; verified: number; mismatches: number; failed?: string[] };
type RtsReplaySummary = { outcome: "replayed"; cas: string; rts: RtsCounts; savedMs: number; waitMs: number; ms: number; exit: number; signal: null };
type RtsRunSummary = {
  outcome: "ran"; cas: string; casVerify: "match" | "mismatch" | undefined; logPath: string | undefined;
  rts: RtsCounts; savedMs: number; arm: Slot["arm"]; clamped: boolean;
  goThreads: number | undefined; goMemLimit: string | undefined; bunParallel: number | undefined;
  slotCount: number | undefined; waitMs: number; ms: number; exit: number | null; signal: NodeJS.Signals | null; firstBefore: Before | undefined;
};
type RtsResult = { outcome: "no-files" } | RtsReplaySummary | RtsRunSummary;

type VitestReplaySummary = {
  outcome: "replayed"; cas: string; savedMs: number; waitMs: number; ms: number; exit: number; signal: NodeJS.Signals | null;
  vitest: { mode: "cas-hit"; reason: string; changedFiles: number };
};
type VitestRunSummary = {
  outcome: "ran"; cas: string; vitest: { mode: VitestSelection["mode"]; reason: string; changedFiles: number; maxWorkers?: number; fsCache?: boolean };
  savedMs: number; arm: Slot["arm"]; clamped: boolean; slotCount: number | undefined;
  waitMs: number; ms: number; exit: number | null; signal: NodeJS.Signals | null; before: Before;
};
type VitestResult = VitestReplaySummary | VitestRunSummary | { outcome: "passthrough"; exit: number | null; signal: NodeJS.Signals | null };

/**
 * The environment every job's child gets on top of its own.
 */
const jobEnv = ({ lane, tier, goThreads, goMemLimit, workers }: { lane: string; tier: string; goThreads?: number; goMemLimit?: string | undefined; workers?: number | undefined }) => ({
  PROCTOR_JOB: "1",
  PROCTOR_LANE: lane,
  PROCTOR_TIER: tier,
  ...(goThreads && { GOMAXPROCS: String(goThreads) }),
  ...(goMemLimit && { GOMEMLIMIT: goMemLimit }),
  ...(workers && { PROCTOR_WORKERS: String(workers) }),
});

/** A tee that captures output for a verdict, or undefined so the child keeps the terminal. */
const teeFor = (hasKey: boolean) => (hasKey || configOf().PROCTOR_TEE ? startTee({ capture: true }) : undefined);

/**
 * A `bun test` that names one or two test files: seconds of work, which the per-file path
 * answers from its cache or runs in the fast lane.
 */
function namesFewTestFiles({ argv, tool, sub }: Invocation) {
  if (tool !== "bun" || sub !== "test") return false;
  const named = argv.slice(2).filter((arg) => !arg.startsWith("-"));
  return named.length >= 1 && named.length <= 2 && named.every((arg) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(arg));
}

/**
 * The key a merge-gate run's inputs would have, for its log line only: a gate never replays a
 * pass, and equal keys in `runs.jsonl` say how often one ran again on the same files.
 */
const gateInputKey = ({ inv, cwd, place, tier, eligible, casMode }: Job) =>
  tier === "gate" && !eligible && casMode !== "off" ? computeCasKey({ inv, cwd, place, tier }) : undefined;

/** Rough SRPT priority hint (ms) for non-RTS commands. */
function estimateCommandPriorityMs({ argv, tool, sub, e2e }: Invocation, lane: Lane) {
  if (lane === "fast") return 5_000;
  if (e2e) return 120_000;
  if (tool === "bun" && sub === "test" && argv.slice(2).some((a) => !a.startsWith("-"))) {
    return 3_000;
  }
  return 60_000;
}

function parseRunArgs(raw: string[]) {
  let lane: Lane | undefined, tier: GateTier | undefined, noCas = false, remote = false, hybrid = false, i = 0;
  for (; i < raw.length; i++) {
    const a = raw[i], next = raw[i + 1];
    if (a === "--") { i++; break; }
    if (a === "--lane" && v.is(Lane, next)) (lane = next), i++;
    else if (a === "--tier" && v.is(GateTier, next)) (tier = next), i++;
    else if (a === "--no-cas") noCas = true;
    else if (a === "--remote") remote = true;
    else if (a === "--hybrid") hybrid = true;
    else if (a?.startsWith("-")) return { lane, tier, noCas, remote, hybrid, argv: [] };
    else break;
  }
  return { lane, tier, noCas, remote, hybrid, argv: raw.slice(i) };
}

async function run(raw: string[]) {
  const opts = parseRunArgs(raw);
  if (opts.argv.length === 0) {
    console.error("usage: proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--hybrid] [--] <command...>");
    process.exit(2);
  }

  const cwd = process.cwd();
  const queued = new Date();
  const place = gitPlace(cwd);
  let inv = invocationOf(opts.argv);
  const cmd = [inv.tool, ...inv.argv.slice(1)].join(" ");
  const repoConfig = repoConfigOf(cwd);
  const tier = opts.tier ?? tierOf(inv);
  const explicitGate = opts.tier === "gate" || configOf().PROCTOR_TIER === "gate";

  const runPlaywrightPre = async () => {
    if (!place?.worktree || !inv.e2e) return { pwMod: undefined, expandedPw: undefined, followUpArgv: undefined, unsplit: inv };
    const pwMod = await import("./playwright.ts");
    const expandedPw = pwMod.expandPlaywrightCommand({ inv, cwd });
    if (!expandedPw) return { pwMod, expandedPw: undefined, followUpArgv: undefined, unsplit: inv };
    const cfg = configOf();
    let selectedSpecs: string[] | undefined;
    if (!explicitGate && cfg.PROCTOR_RTS && cfg.PROCTOR_E2E_RTS && !expandedPw.explicitSpecs.length && !expandedPw.hasGrep && !expandedPw.hasShard && !expandedPw.isInteractiveOrList) {
      const manifest = pwMod.loadE2eManifest(home, place.worktree, place.repo);
      if (manifest) {
        const decision = pwMod.selectE2eSpecs({ changed: pwMod.changedFilesInWorktree(place.worktree), manifest });
        if (decision.kind === "skip") {
          if (!quiet()) process.stderr.write(`[proctor-e2e] skipped (${decision.reason})\n`);
          appendLog({ ...runHead({ queued, cmd, argv: inv.argv, cwd, place, role: roleOf(place), lane: opts.lane ?? "heavy", tier }), cas: "skip", e2eRts: "skip", waitMs: 0, ms: 0, exit: 0, signal: null });
          process.exit(0);
        }
        if (decision.kind === "subset") {
          selectedSpecs = decision.specs;
          if (!quiet()) process.stderr.write(`[proctor-e2e] rts selected ${decision.specs.length}/${decision.totalSpecs} specs (${decision.skipped} skipped)\n`);
        }
      }
    }
    const failFast = pwMod.applyE2eFailFast({ expanded: expandedPw, explicitGate, logFile, worktree: place.worktree });
    const base = inv;
    const unsplit = invocationOf(pwMod.appendPlaywrightArgs(base, [...failFast.extraArgs, ...(selectedSpecs ?? [])]));
    let followUpArgv: string[] | undefined;
    if (selectedSpecs) inv = unsplit;
    else if (failFast.prioritized.length && failFast.remainingSpecs.length) {
      inv = invocationOf(pwMod.appendPlaywrightArgs(base, [...failFast.extraArgs, ...failFast.prioritized]));
      followUpArgv = pwMod.appendPlaywrightArgs(base, [...failFast.extraArgs, ...failFast.remainingSpecs]);
    } else if (failFast.extraArgs.length) inv = invocationOf(pwMod.appendPlaywrightArgs(base, failFast.extraArgs));
    if (!quiet() && (failFast.injectedMaxFailures || failFast.prioritized.length)) {
      const parts = [...(failFast.injectedMaxFailures ? [`--max-failures=${failFast.injectedMaxFailures}`] : []), ...(failFast.prioritized.length ? [`fail-first=${failFast.prioritized.join(",")}`] : [])];
      process.stderr.write(`[proctor-e2e] ${parts.join(", ")}\n`);
    }
    return { pwMod, expandedPw, followUpArgv, unsplit };
  };
  const { pwMod, expandedPw, followUpArgv, unsplit } = await runPlaywrightPre();

  const explicitLane = Boolean(opts.lane ?? configOf().PROCTOR_LANE ?? (inv.script && repoConfig.lanes?.[inv.script.name]));
  const history = place && { repo: place.repo, dir: path.relative(place.worktree, cwd), cmd, tier };
  let samples: ReturnType<typeof commandTimes> | undefined;
  const timings = (overflow = false) => {
    if (!history) return {};
    if (!samples || overflow) samples = commandTimes(logFile, history, overflow);
    return samples;
  };
  const job: Job = {
    queued,
    cmd,
    inv,
    cwd,
    place,
    role: roleOf(place),
    lane:
      opts.lane ??
      laneOf(inv, process.env, {
        lanes: repoConfig.lanes,
        typicalMs: () => timings().local,
      }),
    timings,
    explicitLane,
    timedKey: inv.tool === "time" && place && tier === "inner" && !explicitLane
      ? timedTestHistory(inv.argv, path.relative(place.worktree, cwd), repoConfig.lanes)
      : undefined,
    tier,
    casMode: opts.noCas ? "off" : configOf().PROCTOR_CAS,
    casDir: verdictsDir(),
    // Judged on the resolved tier, so `--tier gate` keeps a merge-gate run from replaying a pass.
    eligible: !opts.noCas && casEligible(inv, { ...process.env, PROCTOR_TIER: tier }),
    ...(followUpArgv && { followUpArgv }),
  };

  let plan: Plan | undefined;
  if (repoConfig.plan && configOf().PROCTOR_PLAN) {
    const { planOf } = await import("./plan.ts");
    plan = planOf(inv, repoConfig.plan, cwd);
    if (plan?.run === false) {
      if (!quiet()) process.stderr.write(`[proctor] nothing to run: ${plan.reason ?? "its planner selected nothing"}\n`);
      appendLog({ ...headOf(job), cas: "skip", plan: "nothing", waitMs: 0, ms: 0, exit: 0, signal: null });
      process.exit(0);
    }
  }

  const { PROCTOR_REMOTE: program, PROCTOR_REMOTE_HOST: host, PROCTOR_REMOTE_LOCAL } = configOf();
  if (place && program && PROCTOR_REMOTE_LOCAL && !opts.remote && !opts.hybrid) {
    const { localOnly } = await import("./remote.ts");
    if (localOnly(inv, PROCTOR_REMOTE_LOCAL)) job.localOnly = true;
  }
  if (
    place?.worktree &&
    !opts.remote &&
    !job.localOnly &&
    pwMod &&
    expandedPw &&
    !expandedPw.hasShard &&
    !expandedPw.isInteractiveOrList &&
    pwMod.hybridEnabled({ asked: opts.hybrid, repo: place.repo })
  ) {
    await runOnHybrid({ ...job, inv: unsplit, place });
  }
  if (opts.hybrid) {
    console.error(
      place?.worktree
        ? "proctor: --hybrid needs a Playwright e2e command and PROCTOR_REMOTE set"
        : "proctor: --hybrid needs a git worktree",
    );
    process.exit(2);
  }

  if (place?.worktree && program && !job.localOnly) {
    const { remoteIsIdle, remoteReasonOf, remoteCooldown } = await import("./remote.ts");
    // Remote lane (remote.ts): a job it picks runs on PROCTOR_REMOTE, before any local warm
    // service, RTS, CAS or slot is taken for it.
    const cooldown = remoteCooldown(home, program, host, cwd, opts.argv);
    if (!opts.remote) job.cooldownScope = cooldown.active();
    const reason = job.cooldownScope ? undefined : remoteReasonOf({
      repo: place.repo,
      lane: job.lane,
      asked: opts.remote,
      brief: namesFewTestFiles(inv),
      e2e: inv.e2e,
      heavyRoot: slotsRoot("heavy"),
      e2eRoot: slotsRoot("e2e"),
      cap: () => {
        const policy = slotPolicyForLane("heavy");
        return policy ? slotCountNow(policy) : undefined;
      },
      idle: () => remoteIsIdle(configOf().PROCTOR_REMOTE_IDLE),
    });
    if (reason) {
      await runOnHosts({ ...job, place }, reason, repoConfig.split, plan);
      if (reason === "full" || reason === "queued") {
        const prediction = predictOverflow(job);
        if (prediction && !await expandedRun({ ...job, place })) job.routing = prediction;
      }
      if (job.routing?.mode !== "on" || job.routing.pick === "remote") {
        job.remoteFallback = await runOnRemote({ ...job, inv: unsplit, place }, reason, cooldown);
      }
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
  if (!place?.worktree) return runWhole(job);

  if (repoConfig.warm && configOf().PROCTOR_WARM) {
    const { useWarm } = await import("./warm.ts");
    const warm = useWarm({ home, cliFile, repo: place.repo, worktree: place.worktree, config: repoConfig.warm });
    Object.assign(process.env, warm.env);
    process.on("exit", warm.release);
  }

  const expanded = job.routing ? undefined : await expandedRun({ ...job, place });
  return expanded ? expanded() : runWhole(job);
}

/** Only a whole command has one predictable admission. Leave per-file, compound
 * and workspace selection to their own schedulers, even when an older run went whole. */
async function expandedRun(wt: WorktreeJob): Promise<(() => Promise<void>) | undefined> {
  const { inv, cwd } = wt;
  const cfg = configOf();
  if (cfg.PROCTOR_COMPOUND && inv.exe === "bun" && inv.sub === "run" && inv.argv.length === 3) {
    const { expandCompoundCheck } = await import("./compound.ts");
    const compoundPlan = expandCompoundCheck({ inv, cwd });
    if (compoundPlan) return () => runCompound(wt, compoundPlan);
  }
  if (!cfg.PROCTOR_RTS || cfg.PROCTOR_CAS === "off") return;
  // A Bun invocation that discovers no files can still launch Vitest.
  const vitest = async () => {
    if (inv.launches?.exe !== "vitest" && !inv.script && inv.sub !== "test") return;
    const { expandVitestCommand, expandVitestWorkspaceCommand } = await import("./vitest.ts");
    const expanded = expandVitestCommand({ inv, cwd });
    if (expanded) return async () => { await runVitest(wt, expanded); };
    const targets = expandVitestWorkspaceCommand({ inv, cwd });
    if (targets) return () => runWorkspaceVitest(wt, targets);
  };
  if (wt.eligible && inv.exe === "bun" && (inv.sub === "test" || inv.script !== undefined)) {
    const { expandBunTestCommand, expandBunWorkspaceTestCommand } = await import("./bun-test.ts");
    const expanded = expandBunTestCommand({ inv, cwd });
    const targets = !expanded && expandBunWorkspaceTestCommand({ inv, cwd });
    if (expanded || targets) return async () => {
      if (expanded && (await runRts(wt, expanded)).outcome !== "no-files") return;
      if (targets && await runWorkspaceRts(wt, targets)) return;
      const next = await vitest();
      return next ? next() : runWhole(wt);
    };
  }
  return vitest();
}

/** What proctor prints for why a job left. */
const WHY_REMOTE: Record<RemoteReason, string> = {
  asked: "--remote",
  e2e: "e2e run",
  forced: "heavy lane forced",
  queued: "heavy lane queued",
  full: "heavy lane full",
  idle: "host is idle",
};

/**
 * Runs the job on PROCTOR_REMOTE and exits, unless proctor sent it there on its own and it
 * never started, in which case it returns so the job runs here.
 */
async function runOnRemote(job: WorktreeJob, reason: RemoteReason, cooldown: ReturnType<typeof remoteCooldown>) {
  const [{ NOT_STARTED, remoteArgvOf, remoteRuntime, runRemote }, { bunTestOfScript }] = await Promise.all([
    import("./remote.ts"),
    import("./bun-test.ts"),
  ]);
  const { place, casMode, casDir, tier } = job;
  const config = configOf();
  // remoteReasonOf sent the job here only with PROCTOR_REMOTE set.
  const program = config.PROCTOR_REMOTE!;
  const argv = injectBunParallel(invocationOf(remoteArgvOf(bunTestOfScript(job.inv, job.cwd))), config.PROCTOR_REMOTE_CORES);
  const prepare = performance.now();
  // Overlap the remote `--runtime` round trip with local working-tree hashing so network RTT hides behind git/stat.
  const [remote, preSnap] = job.eligible
    ? await Promise.all([
        remoteRuntime({ program, worktree: place.worktree, bin: argv[0] ?? "" }),
        worktreeSnapshot(place.worktree, process.env, place).catch(() => undefined),
      ])
    : [undefined, undefined];
  // Reuse the snapshot the remote lookup already paid for. A local verdict is
  // only a routing hint: runWhole rechecks it and owns sampling and replay.
  if (job.routing && preSnap && (casMode === "on" || casMode === "force")) {
    const local = await computeCasKey({ inv: job.inv, cwd: job.cwd, place, tier, snapshot: preSnap });
    if (local && readVerdict(casDir, local)) {
      job.routing.pick = "cache";
      if (job.routing.mode === "on") return;
    }
  }
  if (job.eligible && !remote && !quiet()) {
    process.stderr.write(`[proctor-cas] ${path.basename(program)} --runtime gave no answer, so this run is not cached\n`);
  }
  const rekey = () => computeCasKey({ inv: job.inv, cwd: job.cwd, place, tier, remote });
  const casKey =
    remote && preSnap
      ? casKeyFromSnapshot({ inv: job.inv, cwd: job.cwd, place, tier, runtime: `remote ${remote}`, snapshot: preSnap })
      : remote
        ? await rekey()
        : undefined;
  const claim = casKey ? await replayOrClaim({ casKey, casMode, casDir }) : undefined;
  const head = { ...headOf(job, argv), remote: reason, prepareMs: Math.round(performance.now() - prepare) };
  if (claim?.replay) exitReplayed({ ...head, cas: claim.replay.joined ? "joined" : "hit", casKey }, claim.replay);

  const why = WHY_REMOTE[reason];
  process.stderr.write(`[proctor] ${why}: running on ${path.basename(program)}\n`);
  const tee = teeFor(Boolean(casKey) || job.inv.e2e);
  const onHost = job.inv.e2e ? browserJobOnHost(argv, config.PROCTOR_REMOTE_CORES) : argv;
  const inputKey = await gateInputKey(job);
  const { child, done } = runRemote({
    program, worktree: place.worktree, cwd: job.cwd, argv: onHost, cacheDir: path.join(home, "remote"), piped: Boolean(tee),
  });
  tee?.attach(child);
  const result = await done;
  // A job proctor sent on its own that never started there runs here after all; --remote does not.
  cooldown.record(result);
  const fallBack = result.exit === NOT_STARTED && !result.signal && reason !== "asked";
  const output = tee?.end();
  const cas = fallBack
    ? { cas: "bypass" }
    : await settleVerdict({
        casKey,
        casMode,
        casDir,
        verifying: claim?.verifying ?? false,
        code: result.signal ? null : result.exit,
        output,
        rekey,
        verdict: { cmd: job.cmd, repo: place.repo, tier, ms: result.ms },
      });
  appendLog({
    ...head,
    ...cas,
    ...(casKey && { casKey }),
    ...(inputKey && { inputKey }),
    ...(tee?.logPath && { logPath: tee.logPath }),
    waitMs: 0,
    ...result,
    cores: availableParallelism(),
    ...(fallBack && { fallback: "local" }),
  });
  if (!fallBack) process.exit(exitCodeOf(result.signal ? null : result.exit, result.signal));
  claim?.release();
  process.stderr.write(`[proctor] ${path.basename(program)} could not start it, so it runs here\n`);
  return true as const;
}

/** A browser suite sizes itself, so it is told it has a host to itself and how many workers that host takes. */
const browserJobOnHost = (argv: string[], cores: number | undefined) =>
  ["env", "PROCTOR_REMOTE_JOB=1", ...(cores ? [`PROCTOR_WORKERS=${cores}`] : []), ...argv];

/**
 * Runs a script its repo lets proctor split on up to PROCTOR_REMOTE_SPLIT hosts at once: a
 * Playwright script by its tests, or only those its planner picked, and a `bun test` script by its
 * files. Returns when the job has to go whole instead.
 */
async function runOnHosts(job: WorktreeJob, reason: RemoteReason, scripts: Record<string, SplitScript | undefined> | undefined, plan: Plan | undefined) {
  const { PROCTOR_REMOTE: program, PROCTOR_REMOTE_SPLIT: hosts, PROCTOR_REMOTE_CORES: cores, PROCTOR_REMOTE_BATCHES } = configOf();
  if (!scripts || !program || hosts < 1) return;
  const { runRemote, remoteArgvOf } = await import("./remote.ts");
  const split = await import("./split.ts");
  const { cwd, place } = job;
  const inv = plan?.script && plan.tests ? invocationOf(["bun", "run", plan.script]) : job.inv;
  const asked = split.splitArgs(inv, scripts);
  if (!asked) return;
  // The repo asked for a split, so say why this run doesn't get one.
  const goWhole = (why: string) => {
    if (hosts > 1 && !quiet()) process.stderr.write(`[proctor] ${inv.script!.name} is not split over ${hosts} hosts: ${why}\n`);
  };
  if (asked.whole) return goWhole(asked.whole);
  const batches = PROCTOR_REMOTE_BATCHES !== "auto" ? Number(PROCTOR_REMOTE_BATCHES)
    : plan?.tests || asked.args.length ? 1
    : split.batchesFor(logFile, place.repo, path.relative(place.worktree, cwd), job.cmd, hosts);
  const inputKey = await gateInputKey(job);

  const start = (count: string, on: number) =>
    process.stderr.write(`[proctor] ${WHY_REMOTE[reason]}: ${count} on ${on} ${on === 1 ? "host" : "hosts"} through ${path.basename(program)}\n`);
  const send = (argv: string[], testCount?: number) =>
    runRemote({ program, worktree: place.worktree, cwd, argv, testCount, cacheDir: path.join(home, "remote"), piped: true });
  const runHere = async (argv: string[]) => {
    const slot = await enterSlot({ lane: job.lane, priority: estimateCommandPriorityMs(inv, job.lane), e2e: inv.e2e, role: job.role, tier: job.tier, cmd: job.cmd });
    const output = startTee({ capture: true });
    const { code } = await spawnJob(argv, { cwd, env: { ...process.env, PROCTOR_JOB: "1" }, tee: output, slot });
    slot.release();
    const { stdout, stderr } = output.end();
    return { exit: code ?? 1, output: `${stdout}\n${stderr}` };
  };
  const finish = ({ exit, ms, shards, output }: { exit: number; ms: number; shards: ShardRun[]; output: string }, tests: number, pieces: number): never => {
    const logPath = exit === 0 ? undefined : saveLog(output);
    appendLog({
      ...headOf(job),
      cas: "bypass",
      remote: reason,
      split: { tests, hosts: Math.min(hosts, pieces), pieces, shards },
      ...(plan?.tests && { plan: "tests" }),
      ...(inputKey && { inputKey }),
      ...(logPath && { logPath }),
      waitMs: 0,
      ms,
      exit,
      signal: null,
      cores: availableParallelism(),
    });
    process.exit(exit);
  };

  if (!inv.e2e) {
    if (hosts < 2) return;
    const own = asked.config.shard?.trim().split(/\s+/);
    // A script that sets its own number of workers knows best.
    const sized = !cores || /--parallel\b/.test([...inv.argv, readPackage(cwd)?.scripts?.[inv.script!.name]].join(" "));
    const argvOf = (shard: string, size: string[] = []) =>
      own ? [...own.map((word) => word.replace("{shard}", shard)), ...asked.args] : [...inv.argv, ...size, `--shard=${shard}`];
    start("its test files", hosts);
    const result = await split.runShards({
      hosts,
      batches,
      send: (shard) => send(remoteArgvOf({ ...inv, argv: argvOf(shard, sized ? [] : [`--parallel=${cores}`]) })),
      runHere: (shard) => runHere(argvOf(shard)),
    });
    process.stderr.write(`[proctor] ${result.files} test files on ${hosts} hosts in ${Math.round(result.ms / 1000)} s: ${result.problem ?? (result.exit === 0 ? "all passed" : "failed")}\n`);
    return finish(result, result.files, hosts * batches);
  }

  const tests = plan?.tests ?? split.listTests(cwd, asked.args);
  if (typeof tests === "string") return goWhole(tests);
  if (!tests.length) return goWhole("Playwright lists no tests for it");
  // A test that its result line couldn't be matched to would never count as run.
  const unread = tests.find((test) => !split.testKey(test));
  if (unread) return goWhole(`its planner named a test proctor can't read: ${unread}`);
  if (new Set(tests.map(split.testKey)).size !== tests.length) return goWhole("some tests have indistinguishable result lines");
  const { together, reports } = asked.config;
  const packs = split.packTests(tests, split.durationsOf(home, place.repo), { hosts: hosts * batches, together });
  const concurrency = Math.min(hosts, packs.length);
  const argv = [...inv.argv.slice(0, inv.script!.at + 1), ...asked.args, ...(reports ? ["--reporter=list,blob"] : [])];
  const reportEnv = (shard: string) => (reports ? split.reportEnv(reports, shard) : {});
  if (reports) split.clearReports(cwd, reports);
  start(`${tests.length} tests`, concurrency);
  const result = await split.runSplit({
    packs,
    hosts,
    home,
    repo: place.repo,
    send: ({ tests: list, name }) => send(split.withTestList(browserJobOnHost(remoteArgvOf({ ...inv, argv }), cores), list, reportEnv(name)), list.length),
    runHere: ({ tests: list, name }) => runHere(split.withTestList(argv, list, reportEnv(name))),
  });
  if (reports && !split.mergeReports(cwd, reports)) process.stderr.write(`[proctor] the hosts' reports could not be joined; the parts are in ${reports}\n`);
  for (const test of result.failed) process.stderr.write(`[proctor] failed: ${test}\n`);
  for (const test of result.missing) process.stderr.write(`[proctor] never reported: ${test}\n`);
  process.stderr.write(`[proctor] ${tests.length} tests on ${concurrency} ${concurrency === 1 ? "host" : "hosts"} in ${Math.round(result.ms / 1000)} s: ${result.exit === 0 ? "all passed" : `${result.failed.length} failed, ${result.missing.length} without a result`}\n`);
  return finish(result, tests.length, packs.length);
}

/**
 * Splits a Playwright e2e job across local slots and PROCTOR_REMOTE concurrently.
 */
async function runOnHybrid(job: WorktreeJob): Promise<never> {
  const { planHybridShards, runHybridPlaywright } = await import("./playwright.ts");
  const config = configOf();
  const program = config.PROCTOR_REMOTE!;
  const plan = planHybridShards({
    localCores: availableParallelism(),
    remoteCores: config.PROCTOR_REMOTE_CORES ?? 4,
  });
  const slot = await enterSlot({
    lane: job.lane,
    priority: estimateCommandPriorityMs(job.inv, job.lane),
    e2e: true,
    role: job.role,
    tier: job.tier,
    cmd: job.cmd,
  });
  process.stderr.write(
    `[proctor] hybrid e2e: ${plan.localShards.length} local + ${plan.remoteShards.length} remote shards on ${path.basename(program)}\n`,
  );
  const result = await runHybridPlaywright({
    inv: job.inv,
    cwd: job.cwd,
    place: job.place,
    program,
    cacheDir: path.join(home, "remote"),
    plan,
    slot,
  });
  slot.release();
  appendLog({
    ...headOf(job),
    cas: "bypass",
    remote: "hybrid",
    hybrid: {
      totalShards: plan.totalShards,
      localMs: result.localMs,
      remoteMs: result.remoteMs,
      fallbacks: result.fallbacks,
      attempts: result.attempts,
      shards: result.shards,
    },
    waitMs: slot.started.getTime() - job.queued.getTime(),
    ms: result.ms,
    exit: result.exit,
    signal: null,
    cores: availableParallelism(),
  });
  process.exit(result.exit);
}

function exitReplayed(head: Record<string, unknown>, { waitMs, savedMs }: { waitMs: number; savedMs: number }): never {
  appendLog({ ...head, savedMs, ...replayTail(waitMs) });
  process.exit(0);
}

/** Without a queue, only enough known releases to fit the current cap are
 * needed. Unknown and overdue holders never count as a release. */
function expectedWait(lane: Lane) {
  const policy = slotPolicyForLane(lane);
  const root = slotsRoot(lane);
  if (!policy || hasQueuedWaiters(root)) return;
  const held = countHeldSlots(root);
  const cap = slotCountNow(policy);
  if (held < cap) return 0;
  const jobs = activeJobs().filter((job) => job.lane === lane);
  if (jobs.length !== held) return;
  const now = Date.now();
  const remaining = jobs.map((job) => Date.parse(job.at) + (job.expectedMs ?? 0) - now).filter((ms) => ms > 0);
  return remaining.sort((a, b) => a - b)[held - cap];
}

function predictOverflow({ explicitLane, tier, inv, lane, timings }: Job): Job["routing"] {
  const mode = configOf().PROCTOR_ROUTING;
  if (mode === "off" || explicitLane || tier !== "inner" || inv.e2e || isDiffScoped(inv)) return;
  const { local: localMs, remote: remoteMs } = timings(true);
  if (localMs === undefined) return;
  const localLane = admissionLaneOf(inv, lane, () => localMs);
  const localWaitMs = expectedWait(localLane);
  // A proven short job can already run here. Don't pay for a remote start
  // just to learn a missing median, or manufacture a duration for the report.
  if (remoteMs === undefined) {
    if (localLane !== "fast" || localWaitMs !== 0) return;
    return { mode, localMs, localLane, localWaitMs, pick: "fast" };
  }
  const pick = localWaitMs !== undefined && localWaitMs + localMs < remoteMs ? localLane : "remote";
  return { mode, localMs, remoteMs, localLane, localWaitMs, pick };
}

function wholeAdmission({ place, explicitLane, lane, inv, timings, timedKey, cwd, tier, role }: Job): {
  lane: Lane; priority: number; backfill?: Forecast; scriptKey?: () => string | undefined;
} {
  const requested = place && !explicitLane ? admissionLaneOf(inv, lane, () => timings().local) : lane;
  const admission = { lane: requested, priority: estimateCommandPriorityMs(inv, requested) };
  if (requested !== "heavy" || explicitLane || tier !== "inner" || inv.e2e) return admission;
  // With per-file selection off, a direct test file would otherwise wait
  // behind a whole suite. Keep filters, option values and known slow runs out.
  if (place && inv.exe === "bun" && namesFewTestFiles(inv) && timings().local === undefined) {
    try {
      const files = inv.argv.slice(2);
      if (files.every((f) => !f.startsWith("-") && statSync(path.resolve(cwd, f)).isFile())) return { ...admission, lane: "fast" };
    } catch { /* A missing or inaccessible file might be a filter for a larger suite. */ }
  }
  if (place && timedKey) {
    return { ...admission, backfill: () => shortTimedTest(logFile, place.repo, timedKey()) ? "timed" : undefined };
  }
  const formatter = inv.argv[0] === "bunx" && inv.argv[1] === "oxfmt";
  const scriptKey = role === "fg" ? scriptHistory(inv.argv, cwd) : undefined;
  if (!formatter && !scriptKey) return admission;
  const config = configOf();
  if (!config.PROCTOR_BACKFILL || (config.PROCTOR_HEAVY_SLOTS ?? config.PROCTOR_SLOTS) !== "auto" ||
      (config.PROCTOR_FAST_SLOTS ?? "auto") !== "auto") return admission;
  if (!scriptKey) return { ...admission, backfill: () => formatDemand(inv.argv, cwd) };
  return {
    ...admission, scriptKey,
    backfill: () => {
      const key = scriptKey();
      return key ? scriptDemand(logFile, key) : undefined;
    },
  };
}

/**
 * Any command as one unit: whole-tree pass cache, then a slot, then the command.
 */
async function runWhole(job: Job) {
  const { inv, cwd, place, role, lane, tier, casMode, casDir } = job;
  const rekey = () => computeCasKey({ inv, cwd, place, tier });
  const casKey = job.eligible ? await rekey() : undefined;
  const claim = casKey ? await replayOrClaim({ casKey, casMode, casDir }) : undefined;
  if (claim?.replay) exitReplayed({ ...headOf(job), cas: claim.replay.joined ? "joined" : "hit", casKey }, claim.replay);

  const ceiling = inv.e2e && !inv.argv.includes("--list") ? repoConfigOf(place?.worktree ?? cwd).e2eMaxLoadPerCore : undefined;
  const e2eMaxLoad = ceiling ? Number(process.env.E2E_MAX_LOAD ?? Math.round(availableParallelism() * ceiling)) : undefined;
  const admission = wholeAdmission(job);
  const slot = await enterSlot({ ...admission, expectedMs: configOf().PROCTOR_REMOTE ? job.timings().local : undefined, e2e: inv.e2e, e2eMaxLoad, role, tier, cmd: job.cmd });
  const admittedLane = slot.lane;
  const { pressure, goThreads, goMemLimit } = slot;
  const bunParallel =
    lane === "heavy"
      ? bunParallelFor({ cores: slot.cores, activeHeavy: slot.activeHeavy, tier: pressure.tier, totalMemBytes: pressure.totalMemBytes })
      : undefined;
  const effectiveArgv = injectBunParallel(inv, bunParallel);
  const command = commandFor(effectiveArgv, role, slot.arm);
  const tee = teeFor(Boolean(casKey) || inv.e2e);
  const inputKey = await gateInputKey(job);
  const spawnEnv = {
    ...process.env,
    ...jobEnv({ lane, tier, goThreads, goMemLimit, workers: bunParallel }),
    ...(ceiling && slot.slotCount && configOf().PROCTOR_E2E_SLOTS ? { PROCTOR_E2E_ADMITTED: "1" } : {}),
  };
  const running = spawnJob(command, { slot, env: spawnEnv, tee, usage: true });
  // spawnJob adopts the tree and forwards signals before its first await.
  // Start the priority probe and fingerprint while the command runs.
  const before = slot.before();
  const timedKey = job.timedKey?.();
  const scriptKey = admission.scriptKey?.();
  let { code, signal, usage } = await running;
  if (code === 0 && !signal && job.followUpArgv) {
    const phase2Command = commandFor(job.followUpArgv, role, slot.arm);
    const phase2 = await spawnJob(phase2Command, {
      slot,
      env: spawnEnv,
      tee,
      usage: true,
    });
    code = phase2.code;
    signal = phase2.signal;
    usage = {
      peakRssMb: Math.max(usage.peakRssMb ?? 0, phase2.usage.peakRssMb ?? 0) || undefined,
      avgCores: phase2.usage.avgCores ?? usage.avgCores,
      throttled: Math.max(usage.throttled ?? 0, phase2.usage.throttled ?? 0) || undefined,
    };
  }
  slot.release();
  const ms = Date.now() - slot.started.getTime();
  // The slot is already released, so the rehash in settleVerdict never holds one.
  const cas = await settleVerdict({
    casKey,
    casMode,
    casDir,
    verifying: claim?.verifying ?? false,
    code,
    output: tee?.end(),
    rekey,
    verdict: { cmd: job.cmd, repo: place?.repo, tier, ms },
  });
  claim?.release();
  appendLog({
    ...headOf(job),
    ...(admittedLane !== lane && { admittedLane }),
    ...cas,
    ...(casKey && { casKey }),
    ...(inputKey && { inputKey }),
    ...(tee?.logPath && { logPath: tee.logPath }),
    arm: slot.arm,
    clamped: command !== effectiveArgv,
    goThreads,
    goMemLimit,
    bunParallel,
    slotCount: slot.slotCount,
    queueMs: slot.waitMs,
    waitMs: slot.started.getTime() - job.queued.getTime(),
    ms,
    exit: code,
    signal,
    ...usage,
    ...(await runTail(admittedLane, before)),
    scriptKey,
  }, timedKey ? {
    key: timedKey,
    light: code === 0 && !signal && lightTimedRun(path.resolve(cwd, inv.argv[3]!), slot.started.getTime(), usage),
  } : undefined);
  process.exit(exitCodeOf(code, signal));
}

/**
 * Executes a decomposed compound `&&` check script (`oxlint && oxfmt --check && tsrs --noEmit`)
 * with whole-command CAS, per-step CAS, and concurrent execution of pure read-only stages.
 */
async function runCompound(job: WorktreeJob, plan: CompoundPlan) {
  const { executeCompoundPlan } = await import("./compound.ts");
  const { inv, cwd, place, role, lane, tier, casMode, casDir } = job;
  const worktree = realpathSync(place.worktree);
  const [preSnap, runtime] = job.eligible
    ? await Promise.all([
        worktreeSnapshot(worktree, process.env, place).catch(() => undefined),
        runtimeVersionOf(inv.argv[0] ?? "", { exe: inv.exe }),
      ])
    : [undefined, undefined];
  const casKey =
    preSnap && runtime !== undefined ? casKeyFromSnapshot({ inv, cwd, place, tier, runtime, snapshot: preSnap }) : undefined;
  const claim = casKey ? await replayOrClaim({ casKey, casMode, casDir }) : undefined;
  if (claim?.replay) exitReplayed({ ...headOf(job), cas: claim.replay.joined ? "joined" : "hit", casKey }, claim.replay);

  const slot = await enterSlot({ lane, priority: estimateCommandPriorityMs(inv, lane), e2e: false, role, tier, cmd: job.cmd });
  const { goThreads, goMemLimit } = slot;
  const before = slot.before();
  const spawnEnv = { ...process.env, ...jobEnv({ lane, tier, goThreads, goMemLimit }) };
  const result = await executeCompoundPlan({
    plan,
    cwd,
    place,
    role,
    arm: slot.arm,
    tier,
    casMode,
    casDir,
    verifying: claim?.verifying ?? false,
    baseEnv: spawnEnv,
    initialSnapshot: preSnap,
  });
  slot.release();
  const ms = Date.now() - slot.started.getTime();
  const rekey = async () => {
    if (result.postSnapshot && runtime !== undefined) {
      return casKeyFromSnapshot({ inv, cwd, place, tier, runtime, snapshot: result.postSnapshot });
    }
    return computeCasKey({ inv, cwd, place, tier });
  };
  const cas = await settleVerdict({
    casKey,
    casMode,
    casDir,
    verifying: claim?.verifying ?? false,
    code: result.code,
    output: { stdout: result.stdout, stderr: result.stderr, overflowed: false },
    rekey,
    verdict: { cmd: job.cmd, repo: place.repo, tier, ms },
  });
  claim?.release();
  appendLog({
    ...headOf(job),
    ...cas,
    ...(casKey && { casKey }),
    compound: { steps: plan.totalSteps, hit: result.hitSteps, ran: result.ranSteps },
    arm: slot.arm,
    clamped: false,
    goThreads,
    goMemLimit,
    slotCount: slot.slotCount,
    waitMs: slot.started.getTime() - job.queued.getTime(),
    ms,
    exit: result.code,
    signal: result.signal,
    ...(await runTail(lane, before)),
  });
  process.exit(exitCodeOf(result.code, result.signal));
}

/**
 * Loads optional repo-local `test-timings.json` (Bun's `--timings` file) as a fallback
 * duration hint when proctor's own `file-timings.json` has not seen a file yet.
 */
const RepoTimings = v.object({ files: v.record(v.string(), v.number()) });
function readRepoTimings(cwd: string, timingsPath: string | undefined): Record<string, number> {
  if (!timingsPath) return {};
  return readJson(path.resolve(cwd, timingsPath), RepoTimings)?.files ?? {};
}

/** The `casVerify` field for a run that reran `verified` sampled hits. */
const casVerifyOf = (verified: number, mismatches: number): "match" | "mismatch" | undefined => (verified > 0 ? (mismatches > 0 ? "mismatch" : "match") : undefined);

/**
 * Ekstazi-style per-file test selection + machine-wide file single-flight for
 * `bun test` / `bun run test*`. Logs and exits, or with `exitOnDone: false` returns a
 * summary for a workspace run to add up.
 */
async function runRts(
  job: WorktreeJob,
  expanded: ExpandedBunTest,
  { preHasher: sharedHasher, exitOnDone = true }: { preHasher?: FileHasher; exitOnDone?: boolean } = {},
): Promise<RtsResult> {
  const [
    { canShardTestFile, discoverTestFiles },
    {
      computeBaseContextHash,
      computeTraceVerdictKey,
      dropFileVerdict,
      FileHasher: FileHasherCtor,
      FileTrace,
      fileClaimFile,
      loadFileTimings,
      loadLastFailed,
      makeWholeTreeKeyFactory,
      mergeFileTraces,
      parseJunitReport,
      readFileTrace,
      readFileVerdict,
      saveFileTimings,
      saveLastFailed,
      shortHash,
      traceStableAcrossRun,
      writeFileTrace,
      writeFileVerdict,
    },
  ] = await Promise.all([import("./bun-test.ts"), import("./rts.ts")]);
  const { inv, place, role, lane, explicitLane, tier, cmd, casMode, casDir } = job;
  const worktree = realpathSync(place.worktree);
  const realCwd = realpathSync(job.cwd);
  const files = discoverTestFiles({
    worktree,
    cwd: realCwd,
    positionals: expanded.positionals,
    ignorePatterns: expanded.ignorePatterns,
  });
  if (files.length === 0) return { outcome: "no-files" };

  const replaying = casMode === "on" || casMode === "force";
  const repoId = place.repo;
  const effectiveEnv = { ...process.env, ...expanded.scriptEnv };
  const preHasher = sharedHasher ?? new FileHasherCtor(worktree);
  const baseContextHash = await computeBaseContextHash({
    worktree,
    cwd: realCwd,
    bunBin: expanded.bunBin,
    keyFlags: expanded.keyFlags,
    runner: expanded.runner,
    env: effectiveEnv,
    hasher: preHasher,
  });
  const wholeTreeKeyFor = makeWholeTreeKeyFactory({ inv, cwd: realCwd, place, tier, env: effectiveEnv });
  const timings = { ...readRepoTimings(realCwd, expanded.timingsPath), ...loadFileTimings(home, repoId) };

  type Hit = { file: string; verdictKey: VerdictKey; verdict: FileVerdict };
  type Miss = { file: string; verdictKey?: VerdictKey | undefined; claimKey?: VerdictKey | undefined };

  const useSemantic = tier !== "gate" && configOf().PROCTOR_SEMANTIC_RTS;
  const traceScope = expanded.namePattern ? `t:${expanded.namePattern}` : undefined;

  /** One file against the current trace and verdict cache. */
  const evalFile = async (file: string, hasher: FileHasher) => {
    const trace = readFileTrace(casDir, repoId, file, traceScope);
    let verdictKey: VerdictKey | undefined;
    if (trace) {
      verdictKey = trace.untraceable
        ? await wholeTreeKeyFor(file)
        : computeTraceVerdictKey({ baseContextHash, trace, hasher, semantic: useSemantic });
    }
    const verdict = verdictKey && replaying ? readFileVerdict(casDir, verdictKey) : undefined;
    return { file, verdictKey, verdict };
  };
  /** The file's verdict as a hit, if a stored one matches now. */
  const hitOf = async (file: string, hasher: FileHasher): Promise<Hit | undefined> => {
    const res = await evalFile(file, hasher);
    return res.verdict && res.verdictKey ? { file, verdictKey: res.verdictKey, verdict: res.verdict } : undefined;
  };

  const hits: Hit[] = [];
  const misses: Miss[] = [];
  for (const file of files) {
    const res = await evalFile(file, preHasher);
    if (res.verdict && res.verdictKey) hits.push({ file, verdictKey: res.verdictKey, verdict: res.verdict });
    else misses.push({ file, verdictKey: res.verdictKey });
  }

  // Sampled verification: one hit in PROCTOR_CAS_VERIFY reruns instead of replaying.
  const verifySet = new Map<string, Hit>();
  if (hits.length > 0 && replaying) {
    const every = configOf().PROCTOR_CAS_VERIFY;
    if (every === 1) {
      for (const h of hits) verifySet.set(h.file, h);
    } else if (every > 1 && Math.random() * every < 1) {
      const pick = hits[Math.floor(Math.random() * hits.length)];
      if (pick) verifySet.set(pick.file, pick);
    }
  }
  const keptHits = hits.filter((h) => !verifySet.has(h.file));
  const initialHitCount = keptHits.length;
  const sumOf = (field: "ms" | "tests") => keptHits.reduce((sum, h) => sum + h.verdict[field], 0);

  /** Every file was cached or joined from a live peer: print a summary and replay. */
  const finishReplay = (joined: number, waitMs: number): RtsReplaySummary => {
    const savedMs = sumOf("ms");
    const cachedTests = sumOf("tests");
    const allJoined = joined > 0 && initialHitCount === 0;
    process.stdout.write(` ${cachedTests} pass\n 0 fail\nRan ${cachedTests} tests across ${files.length} files (cached).\n`);
    if (!quiet()) {
      process.stderr.write(
        allJoined
          ? `[proctor-cas] joined (rts: ${joined}/${files.length} files, waited ${waitMs}ms, ${(savedMs / 1000).toFixed(2)}s saved)\n`
          : `[proctor-cas] hit (rts: ${keptHits.length}/${files.length} files cached, ${joined > 0 ? `${joined} joined, ` : ""}${(savedMs / 1000).toFixed(2)}s saved)\n`,
      );
    }
    const summary: RtsReplaySummary = {
      outcome: "replayed",
      cas: allJoined ? "joined" : "hit",
      rts: { total: files.length, hit: initialHitCount, ran: 0, joined, verified: 0, mismatches: 0 },
      savedMs: Math.max(0, savedMs - waitMs),
      waitMs,
      ms: 0,
      exit: 0,
      signal: null,
    };
    if (!exitOnDone) return summary;
    exitReplayed({ ...headOf(job), cas: summary.cas, rts: summary.rts }, summary);
  };

  if (misses.length === 0 && verifySet.size === 0) {
    preHasher.save();
    saveLastFailed(home, repoId, { passed: keptHits.map((h) => h.file), failed: [] });
    return finishReplay(0, 0);
  }

  // Last-Failed-First (fastest failed file first for quick feedback), then slowest-first (LPT) for remaining misses.
  const lastFailed = new Set(loadLastFailed(home, repoId));
  const prevFailed = misses.filter((m) => lastFailed.has(m.file));
  const otherMisses = misses.filter((m) => !lastFailed.has(m.file));
  prevFailed.sort((a, b) => (timings[a.file] ?? 2_000) - (timings[b.file] ?? 2_000));
  otherMisses.sort((a, b) => (timings[b.file] ?? 2_000) - (timings[a.file] ?? 2_000));
  const orderedMisses = [...prevFailed, ...otherMisses];
  const failFastActive = tier !== "gate" && configOf().PROCTOR_FAIL_FAST && prevFailed.length > 0 && otherMisses.length > 0;

  // Per-file claims this run holds; every exit path releases them.
  const heldClaims = new Map<VerdictKey, () => void>();
  const releaseClaims = (keys: Iterable<VerdictKey | undefined>) => {
    for (const k of keys) {
      if (k === undefined) continue;
      heldClaims.get(k)?.();
      heldClaims.delete(k);
    }
  };
  const onProcessExit = () => releaseClaims([...heldClaims.keys()]);
  process.on("exit", onProcessExit);

  if (replaying) for (const m of orderedMisses) m.claimKey = m.verdictKey ?? (await wholeTreeKeyFor(m.file));

  let pendingMisses: Miss[] = failFastActive ? [...otherMisses] : [...orderedMisses];
  let pendingVerify: Hit[] = [...verifySet.values()];
  let waiting: (Miss & { claimKey: VerdictKey; holder: Lease })[] = [];

  const totals = { ran: 0, joined: 0, verified: 0, mismatches: 0, stored: 0, changed: 0, waitMs: 0, execMs: 0 };
  const passedFiles: string[] = [];
  const failedFiles: string[] = [];
  let finalExit: number | null = 0;
  let finalSignal: NodeJS.Signals | null = null;
  let tee: Tee | undefined;
  let firstBefore: Before | undefined;
  let last: { slot: Slot; parallel: number | undefined; clamped: boolean } | undefined;

  const SHORT_TEST_MAX_FILES = 2;
  const SHORT_TEST_MAX_MS = 5_000;
  const TARGETED_SINGLE_MAX_MS = 30_000;
  const isTargetedSingle = expanded.positionals.length > 0 && files.length <= SHORT_TEST_MAX_FILES;

  /**
   * Runs one batch of files with `bun test` and stores a verdict and trace for each file that passed.
   * Short 1–2 file checks (estimated `<= 5 s`) and explicitly targeted 1–2 file runs (`<= 30 s`)
   * admit on the fast lane, so they never wait behind a multi-file suite holding the heavy lane.
   */
  const runBatch = async (batch: Miss[], remainingEstMs: number) => {
    const batchLane =
      !explicitLane &&
      lane === "heavy" &&
      batch.length <= SHORT_TEST_MAX_FILES &&
      (remainingEstMs <= SHORT_TEST_MAX_MS || (isTargetedSingle && remainingEstMs <= TARGETED_SINGLE_MAX_MS))
        ? "fast"
        : lane;
    const slot = await enterSlot({ lane: batchLane, priority: Math.max(100, remainingEstMs), role, tier, cmd });
    totals.waitMs += slot.waitMs;
    const { pressure, goThreads, goMemLimit } = slot;
    const rawParallel = bunParallelFor({ cores: slot.cores, activeHeavy: slot.activeHeavy, tier: pressure.tier, totalMemBytes: pressure.totalMemBytes });
    const wanted = rawParallel ?? expanded.requestedParallel;
    const shardMinMs = configOf().PROCTOR_SHARD_MIN_MS;
    const singleFile = batch.length === 1 ? batch[0]! : undefined;
    const singleEstMs = singleFile ? (timings[singleFile.file] ?? 0) : 0;
    const shardBudget = wanted ? Math.min(wanted, expanded.requestedParallel ?? wanted) : Math.max(2, Math.floor(availableParallelism() / 2));
    const shardCount =
      tier !== "gate" &&
      singleFile &&
      !expanded.runner &&
      !expanded.namePattern &&
      shardMinMs > 0 &&
      singleEstMs >= shardMinMs &&
      shardBudget >= 2 &&
      canShardTestFile(path.join(worktree, singleFile.file))
        ? Math.min(shardBudget, 6, Math.max(2, Math.floor(singleEstMs / 400)))
        : 1;
    const parallel = wanted ? Math.max(1, Math.min(wanted, expanded.requestedParallel ?? wanted, batch.length)) : undefined;
    firstBefore ??= slot.before();
    tee ??= startTee({ capture: false });

    const scratchDir = mkdtempSync(path.join(tmpdir(), "proctor-rts-"));
    const traceDir = path.join(scratchDir, "traces");
    const junitPath = path.join(scratchDir, "junit.xml");
    mkdirSync(traceDir, { recursive: true });
    const cwdRelOf = (file: string) => path.relative(realCwd, path.join(worktree, file)).split(path.sep).join("/");
    const argOf = (file: string) => {
      const rel = cwdRelOf(file);
      return rel.startsWith(".") ? rel : `./${rel}`;
    };
    const baseSpawnEnv = {
      ...effectiveEnv,
      ...jobEnv({ lane: batchLane, tier, goThreads, goMemLimit, workers: shardCount > 1 ? shardCount : parallel }),
      PROCTOR_HOME: home,
      PROCTOR_TRACE_DIR: traceDir,
      PROCTOR_WORKTREE: worktree,
      PROCTOR_PGLITE_SNAP: pgliteSnapEnabled({ totalMemBytes: pressure.totalMemBytes, tier: pressure.tier, env: effectiveEnv }) ? "on" : "off",
    };

    let code: number | null = 0;
    let signal: NodeJS.Signals | null = null;
    let shardedResult: { passed: boolean; tests: number; assertions: number; skipped: number; ms: number; trace?: import("./rts.ts").FileTrace } | undefined;

    if (shardCount > 1 && singleFile) {
      const rel = cwdRelOf(singleFile.file);
      const argRel = argOf(singleFile.file);
      const shardRuns = await Promise.all(
        Array.from({ length: shardCount }, async (_, sIdx) => {
          const sTrace = path.join(scratchDir, `traces-${sIdx}`);
          const sJunit = path.join(scratchDir, `junit-${sIdx}.xml`);
          mkdirSync(sTrace, { recursive: true });
          const bunArgv = [
            expanded.bunBin,
            "test",
            `--preload=${preloadFile}`,
            "--reporter=junit",
            `--reporter-outfile=${sJunit}`,
            ...expanded.passThroughFlags,
            argRel,
          ];
          const command = commandFor(bunArgv, role, slot.arm);
          if (sIdx === 0) last = { slot, parallel: shardCount, clamped: command !== bunArgv };
          const res = await spawnJob(command, {
            slot,
            cwd: realCwd,
            tee,
            env: { ...baseSpawnEnv, PROCTOR_TRACE_DIR: sTrace, PROCTOR_FILE_SHARD: `${sIdx}/${shardCount}` },
          });
          return { sTrace, sJunit, ...res };
        }),
      );
      let tests = 0, assertions = 0, skipped = 0, serialMs = 0, allPassed = true;
      const shardTraces: import("./rts.ts").FileTrace[] = [];
      const traceKey = shortHash(singleFile.file);
      for (const sr of shardRuns) {
        if (sr.signal) signal ??= sr.signal;
        if (sr.code !== 0 && code === 0) code = sr.code;
        const jMap = existsSync(sr.sJunit) ? parseJunitReport(readFileSync(sr.sJunit, "utf8")) : new Map<string, JunitFileResult>();
        const j = jMap.get(singleFile.file) ?? jMap.get(rel) ?? jMap.get(argRel);
        if (j) {
          tests += j.tests;
          assertions += j.assertions;
          skipped += j.skipped;
          serialMs += j.ms;
          if (!j.passed) allPassed = false;
        }
        if (sr.code !== 0 || sr.signal) allPassed = false;
        const t = readJson(path.join(sr.sTrace, `${traceKey}.json`), FileTrace);
        if (t?.file === singleFile.file) shardTraces.push(t);
      }
      shardedResult = {
        passed: allPassed,
        tests,
        assertions,
        skipped,
        ms: Math.max(serialMs, singleEstMs),
        trace: shardTraces.length === shardCount ? mergeFileTraces(singleFile.file, shardTraces) : undefined,
      };
    } else {
      // Always pass `--parallel=<N>` (even `=1`) for multi-file batches so Bun isolates
      // each file's preload state and `require.cache` into its own worker VM.
      const bunArgv = [
        ...(expanded.runner?.command ?? [expanded.bunBin, "test"]),
        ...(batch.length > 1 ? [`--parallel=${parallel ?? 1}`] : []),
        `--preload=${preloadFile}`,
        "--reporter=junit",
        `--reporter-outfile=${junitPath}`,
        ...expanded.passThroughFlags,
        ...batch.map((item) => argOf(item.file)),
      ];
      const command = commandFor(bunArgv, role, slot.arm);
      last = { slot, parallel, clamped: command !== bunArgv };

      const spawned = await spawnJob(command, {
        slot,
        cwd: realCwd,
        tee,
        env: baseSpawnEnv,
      });
      code = spawned.code;
      signal = spawned.signal;
    }
    slot.release();

    const ms = Date.now() - slot.started.getTime();
    totals.execMs += ms;
    totals.ran += batch.length;
    if (signal) finalSignal = signal;
    if (code !== 0 && finalExit === 0) finalExit = code;

    const junitMap = !shardedResult && existsSync(junitPath) ? parseJunitReport(readFileSync(junitPath, "utf8")) : new Map<string, JunitFileResult>();
    const postHasher = new FileHasherCtor(worktree);
    const postWholeTreeKeyFor = makeWholeTreeKeyFactory({ inv, cwd: realCwd, place, tier, env: effectiveEnv });
    const timingUpdates: Record<string, number> = {};

    for (const item of batch) {
      const cwdRel = cwdRelOf(item.file);
      const j = junitMap.get(item.file) ?? junitMap.get(cwdRel) ?? junitMap.get(`./${cwdRel}`);
      const r = shardedResult ?? j;
      const filePassed = Boolean(r ? r.passed : code === 0 && junitMap.size === 0);

      const verifiedHit = verifySet.get(item.file);
      if (verifiedHit && code !== null) {
        totals.verified++;
        if (!filePassed) {
          totals.mismatches++;
          dropFileVerdict(casDir, verifiedHit.verdictKey);
        }
      }
      if (!filePassed) {
        failedFiles.push(item.file);
        continue;
      }
      passedFiles.push(item.file);
      if (r) timingUpdates[item.file] = r.ms;

      const traceKey = shortHash(item.file);
      const emittedPath = path.join(traceDir, `${traceKey}.json`);
      const trace = shardedResult ? shardedResult.trace : readJson(emittedPath, FileTrace);
      if (trace?.file !== item.file) continue;
      try {
        let finalKey: VerdictKey | undefined;
        if (trace.untraceable) {
          const postKey = await postWholeTreeKeyFor(item.file);
          if (postKey && postKey === (await wholeTreeKeyFor(item.file))) finalKey = postKey;
        } else if (traceStableAcrossRun(trace, preHasher, postHasher, slot.started.getTime())) {
          finalKey = computeTraceVerdictKey({ baseContextHash, trace, hasher: postHasher, semantic: useSemantic });
        }
        if (!finalKey) {
          totals.changed++;
          continue;
        }
        writeFileTrace(casDir, repoId, trace, traceScope);
        writeFileVerdict(casDir, finalKey, {
          file: item.file,
          repo: place.repo,
          exit: 0,
          ms: r?.ms ?? ms,
          tests: r?.tests ?? 0,
          assertions: r?.assertions ?? 0,
          skipped: r?.skipped ?? 0,
        });
        totals.stored++;
      } catch {
        // A key that cannot be computed, or a failed write, leaves the file uncached.
      }
    }

    postHasher.save();
    saveFileTimings(home, repoId, timingUpdates);
    rmSync(scratchDir, { recursive: true, force: true });
    // Released after the verdicts are written, so waiting peers read hits at once.
    releaseClaims(batch.map((b) => b.claimKey));
  };

  // Inner-loop fail-fast pre-wave: re-run previously failing files first; if any still fail,
  // skip the remaining misses instead of burning minutes on passing suites.
  const loopWaitStart = Date.now();
  if (failFastActive) {
    const estMs = prevFailed.reduce((s, item) => s + (timings[item.file] ?? 2_000), 0);
    await runBatch(prevFailed, estMs);
    if (failedFiles.length > 0 || finalSignal) {
      const failFastSkipped = pendingMisses.length;
      pendingMisses = [];
      pendingVerify = [];
      if (!quiet() && failFastSkipped > 0) {
        process.stderr.write(
          `[proctor-rts] fail-fast: ${failedFiles.length} previously-failed file(s) still failed; skipped ${failFastSkipped} other file(s)\n`,
        );
      }
    }
  }

  // Cooperative single-flight wave loop: running solo, one `bun test` takes every miss; with
  // other heavy jobs active, a bounded wave is claimed so worktrees shard shared files.
  while (pendingMisses.length > 0 || pendingVerify.length > 0 || waiting.length > 0) {
    const batch: Miss[] = pendingVerify.map((v) => ({ file: v.file, verdictKey: v.verdictKey }));
    pendingVerify = [];

    if (pendingMisses.length > 0) {
      const activeHeavyNow = Math.max(
        activeJobs().filter((j) => j.lane === "heavy").length,
        countHeldSlots(slotsRoot("heavy")),
      );
      const queuedNow = hasQueuedWaiters(slotsRoot(lane));
      const waveBudget =
        (activeHeavyNow > 0 || queuedNow) && pendingMisses.length > 4
          ? Math.max(2, Math.min(6, bunParallelFor({ cores: availableParallelism(), activeHeavy: activeHeavyNow }) ?? 4))
          : pendingMisses.length;
      const nextPending: Miss[] = [];
      for (const m of pendingMisses) {
        if (!replaying || !m.claimKey) {
          batch.push(m);
          continue;
        }
        // A peer may have just finished this file.
        const fresh = await hitOf(m.file, preHasher);
        if (fresh) {
          keptHits.push(fresh);
          totals.joined++;
          continue;
        }
        if (batch.length >= waveBudget) {
          nextPending.push(m);
          continue;
        }
        const claim = acquire(fileClaimFile(casDir, m.claimKey));
        if (!claim.held && claim.holder) {
          waiting.push({ ...m, claimKey: m.claimKey, holder: claim.holder });
          continue;
        }
        // A claim that could not be read runs the file here without one.
        if (claim.held) heldClaims.set(m.claimKey, claim.release);
        batch.push(m);
      }
      pendingMisses = nextPending;
    }

    if (batch.length > 0) {
      const remainingEstMs = [...batch, ...pendingMisses].reduce((s, item) => s + (timings[item.file] ?? 2_000), 0);
      await runBatch(batch, remainingEstMs);
      if (finalSignal) break;
      continue;
    }

    // Nothing to run here now: wait outside admission for live leaders to finish their files.
    const stillWaiting: typeof waiting = [];
    const freshHasher = new FileHasherCtor(worktree);
    for (const w of waiting) {
      const fresh = await hitOf(w.file, freshHasher);
      if (fresh) {
        keptHits.push(fresh);
        totals.joined++;
      } else if (!stillHeld(fileClaimFile(casDir, w.claimKey), w.holder)) {
        // The leader let go without storing a pass (failed or killed), so run it here.
        pendingMisses.push({ file: w.file, verdictKey: w.verdictKey, claimKey: w.claimKey });
      } else {
        stillWaiting.push(w);
      }
    }
    freshHasher.save();
    waiting = stillWaiting;
    if (pendingMisses.length === 0 && waiting.length > 0) await waitForDirChange(path.join(casDir, "rts-claims"), 150);
  }
  preHasher.save();
  saveLastFailed(home, repoId, { passed: [...keptHits.map((h) => h.file), ...passedFiles], failed: failedFiles });

  const logPath = tee?.end() && tee.logPath;
  process.off("exit", onProcessExit);

  if (totals.ran === 0) return finishReplay(totals.joined, Date.now() - loopWaitStart);

  const savedMs = sumOf("ms");
  if (keptHits.length > 0 && !quiet()) {
    process.stderr.write(
      `[proctor-rts] ${keptHits.length}/${files.length} files cached${totals.joined > 0 ? ` (${totals.joined} joined)` : ""} (${totals.ran} ran, ${sumOf("tests")} cached tests, ${(savedMs / 1000).toFixed(2)}s saved)\n`,
    );
  }

  const casVerify = casVerifyOf(totals.verified, totals.mismatches);
  const cas =
    totals.verified > 0 && misses.length === 0
      ? "verify"
      : totals.changed > 0 && totals.stored === 0 && keptHits.length === 0
        ? "changed"
        : keptHits.length > 0
          ? "partial"
          : casMode === "shadow"
            ? totals.stored > 0
              ? "shadow-stored"
              : "shadow"
            : "miss";
  const admitted = last?.slot.lane ?? lane;
  const summary: RtsRunSummary = {
    outcome: "ran",
    cas,
    casVerify,
    logPath,
    rts: {
      total: files.length,
      hit: initialHitCount,
      ran: totals.ran,
      joined: totals.joined,
      verified: totals.verified,
      mismatches: totals.mismatches,
      ...(failedFiles.length > 0 && { failed: failedFiles.sort() }),
    },
    savedMs,
    arm: last?.slot.arm ?? "none",
    clamped: last?.clamped ?? false,
    goThreads: last?.slot.goThreads,
    goMemLimit: last?.slot.goMemLimit,
    bunParallel: last?.parallel,
    slotCount: last?.slot.slotCount,
    waitMs: totals.waitMs,
    ms: totals.execMs,
    exit: finalExit,
    signal: finalSignal,
    firstBefore,
  };
  if (!exitOnDone) return summary;
  const { outcome: _, firstBefore: __, casVerify: ___, logPath: ____, ...fields } = summary;
  appendLog({
    ...headOf(job),
    ...(admitted !== lane && { admittedLane: admitted }),
    ...fields,
    ...(casVerify && { casVerify }),
    ...(logPath && { logPath }),
    ...(await runTail(admitted, firstBefore)),
  });
  process.exit(exitCodeOf(finalExit, finalSignal));
}

/**
 * The cas field for a workspace run from what its packages did.
 */
const workspaceCasOf = ({ ran, hit, joined }: { ran: number; hit: number; joined: number }, casMode: CasMode) =>
  ran === 0 ? (joined > 0 && hit === 0 ? "joined" : "hit") : hit > 0 || joined > 0 ? "partial" : casMode === "shadow" ? "shadow" : "miss";

/**
 * Runs a workspace `bun run --filter ... test` command by expanding each matched
 * workspace package through `runRts`, sharing per-file verdicts with package-local runs.
 * Returns false when no package had test files.
 */
async function runWorkspaceRts(job: WorktreeJob, targets: WorkspaceTestTarget[]) {
  const { FileHasher: FileHasherCtor } = await import("./rts.ts");
  const preHasher = new FileHasherCtor(realpathSync(job.place.worktree));
  const rts = { total: 0, hit: 0, ran: 0, joined: 0, verified: 0, mismatches: 0 };
  const sum = { savedMs: 0, waitMs: 0, ms: 0 };
  let exit: number | null = 0;
  let signal: NodeJS.Signals | null = null;
  let anyHandled = false;
  let lastFields: Record<string, unknown> = {};
  let firstBefore: Before | undefined;

  for (const target of targets) {
    const res = await runRts(
      {
        ...job,
        inv: invocationOf([target.expanded.bunBin, "run", target.expanded.expandedFromScript ?? "test"]),
        cwd: target.cwd,
        cmd: `${job.cmd} (${target.name})`,
      },
      target.expanded,
      { preHasher, exitOnDone: false },
    );
    if (res.outcome === "no-files") continue;
    anyHandled = true;
    for (const k of Object.keys(rts) as (keyof typeof rts)[]) rts[k] += res.rts[k];
    sum.savedMs += res.savedMs;
    sum.waitMs += res.waitMs;
    sum.ms += res.ms;
    if (res.outcome === "ran") {
      firstBefore ??= res.firstBefore;
      lastFields = { arm: res.arm, clamped: res.clamped, bunParallel: res.bunParallel, slotCount: res.slotCount };
    }
    signal ??= res.signal;
    if (res.exit !== 0 && exit === 0) exit = res.exit;
    if (signal) break;
  }
  if (!anyHandled) return false;
  const casVerify = casVerifyOf(rts.verified, rts.mismatches);
  appendLog({
    ...headOf(job),
    cas: workspaceCasOf(rts, job.casMode),
    ...(casVerify && { casVerify }),
    rts,
    savedMs: sum.savedMs,
    arm: "none",
    clamped: false,
    ...lastFields,
    waitMs: sum.waitMs,
    ms: sum.ms,
    exit,
    signal,
    ...(await runTail(job.lane, firstBefore)),
  });
  process.exit(exitCodeOf(exit, signal));
}

/**
 * Runs a single Vitest package target with the pass cache and single-flight, Vitest's native
 * `related` selection since the last passing baseline, a per-worktree `fsModuleCache`, and
 * `--maxWorkers` sized under proctor's slot pool. Logs and exits, or with `exitOnDone: false`
 * returns a summary for a workspace run.
 */
async function runVitest(
  job: WorktreeJob,
  expanded: ExpandedVitest,
  { workspaceCtx, exitOnDone = true }: { workspaceCtx?: VitestWorkspaceContext; exitOnDone?: boolean } = {},
): Promise<VitestResult> {
  const {
    buildVitestArgv,
    computeVitestPackageKey,
    computeVitestSelection,
    saveVitestState,
    vitestCacheDir,
    vitestSnapshotStable,
    vitestVersionOf,
  } = await import("./vitest.ts");
  const { inv, place, role, lane, explicitLane, tier, cmd, casMode } = job;
  const worktree = realpathSync(place.worktree);
  const realCwd = realpathSync(job.cwd);
  const relCwd = path.relative(worktree, realCwd).split(path.sep).join("/") || ".";
  const env = { ...process.env, ...expanded.scriptEnv };
  const vitestVer = await vitestVersionOf(expanded.binPrefix, realCwd);
  const head = headOf({ ...job, cwd: realCwd });

  // A package in a workspace is keyed on itself, its workspace dependencies and the root
  // configs, so edits elsewhere in the tree still hit; anything else on the whole tree.
  const pkgKeyOf = (ctx: VitestWorkspaceContext | undefined) =>
    computeVitestPackageKey({ worktree, cwd: realCwd, repo: place.repo, expanded, env, vitestVersion: vitestVer.raw, workspaceCtx: ctx });
  const pkgKey = job.eligible ? await pkgKeyOf(workspaceCtx) : undefined;
  const casDir = pkgKey ? path.join(job.casDir, "vitest-pkg") : job.casDir;
  const rekey = pkgKey ? () => pkgKeyOf(undefined) : () => computeCasKey({ inv, cwd: realCwd, place, tier, env });
  const casKey = job.eligible ? (pkgKey ?? (await rekey())) : undefined;
  const claim = casKey ? await replayOrClaim({ casKey, casMode, casDir }) : undefined;
  if (claim?.replay) {
    const { joined, waitMs, savedMs } = claim.replay;
    const summary: VitestReplaySummary = {
      outcome: "replayed",
      cas: joined ? "joined" : "hit",
      savedMs,
      waitMs,
      ms: 0,
      exit: 0,
      signal: null,
      vitest: { mode: "cas-hit", reason: joined ? "joined" : pkgKey ? "pkg-hit" : "hit", changedFiles: 0 },
    };
    if (!exitOnDone) return summary;
    exitReplayed({ ...head, cas: summary.cas, casKey, vitest: summary.vitest }, claim.replay);
  }

  let selection = await computeVitestSelection({
    home,
    worktree,
    cwd: realCwd,
    repo: place.repo,
    expanded,
    env,
    vitestVersion: vitestVer.raw,
    tier,
    workspaceCtx,
  });
  if (claim?.verifying && selection.mode === "related") selection = { ...selection, mode: "full", reason: "cas-verify" };

  // Targeted 1–2 file runs take the fast lane, so quick checks neither wait behind nor starve suites.
  const isTargetedShort = expanded.positionals.length > 0 && expanded.positionals.length <= 2;
  const admittedLane = !explicitLane && lane === "heavy" && isTargetedShort ? "fast" : lane;
  const priority = selection.mode === "related" || isTargetedShort ? 5_000 : 60_000;
  const slot = await enterSlot({ lane: admittedLane, priority, role, tier, cmd });
  const { pressure, goThreads, goMemLimit, arm } = slot;
  const maxWorkers =
    lane === "heavy"
      ? bunParallelFor({ cores: slot.cores, activeHeavy: slot.activeHeavy, tier: pressure.tier, totalMemBytes: pressure.totalMemBytes })
      : undefined;
  const vitestArgv = buildVitestArgv({
    expanded,
    selection,
    worktree,
    maxWorkers,
    cacheDir: vitestCacheDir(home, worktree, relCwd),
    vitestMajor: vitestVer.major,
  });
  const command = commandFor(vitestArgv, role, arm);
  const before = slot.before();
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let output: { stdout: Buffer; stderr: Buffer; overflowed: boolean } | undefined;
  let tee: Tee | undefined;
  let usedDaemon = false;

  const canUseDaemon =
    tier !== "gate" &&
    configOf().PROCTOR_VITEST_DAEMON &&
    expanded.runtime === "node" &&
    vitestVer.major >= 3 &&
    expanded.passThroughFlags.every((f) => f === "--passWithNoTests" || f.startsWith("--maxWorkers=") || f.startsWith("--max-workers="));

  if (canUseDaemon && selection.snapshot) {
    const { runViaVitestDaemon } = await import("./vitest-daemon.ts");
    const daemonRes = await runViaVitestDaemon({
      home,
      cliFile,
      worktree,
      cwd: realCwd,
      configHash: selection.snapshot.configHash,
      maxWorkers,
      req: {
        mode: selection.mode === "related" ? "related" : expanded.positionals.length > 0 ? "files" : "full",
        changedFiles: selection.changedFiles?.map((rel) => path.join(worktree, rel)),
        files: expanded.positionals.length > 0 ? expanded.positionals : undefined,
        passWithNoTests: expanded.passThroughFlags.includes("--passWithNoTests") || selection.mode === "related",
      },
      env: { ...env, ...jobEnv({ lane, tier, goThreads, goMemLimit, workers: maxWorkers }) },
    });
    if (daemonRes) {
      usedDaemon = true;
      code = daemonRes.exit;
      if (daemonRes.stdout) process.stdout.write(daemonRes.stdout);
      if (daemonRes.stderr) process.stderr.write(daemonRes.stderr);
      output = { stdout: Buffer.from(daemonRes.stdout), stderr: Buffer.from(daemonRes.stderr), overflowed: false };
    }
  }

  if (!usedDaemon) {
    tee = teeFor(Boolean(casKey) || inv.e2e);
    const spawned = await spawnJob(command, {
      slot,
      cwd: realCwd,
      tee,
      env: { ...env, ...jobEnv({ lane, tier, goThreads, goMemLimit, workers: maxWorkers }) },
    });
    code = spawned.code;
    signal = spawned.signal;
    output = tee?.end();
  }
  slot.release();
  const ms = Date.now() - slot.started.getTime();

  // The passing baseline is saved only for full or related suites, and only if the tree held still.
  if (code === 0 && expanded.canSelect && selection.snapshot && (await vitestSnapshotStable(worktree, selection.snapshot))) {
    saveVitestState(selection.statePath, selection.snapshot, selection.headStatePath);
  }
  const { cas, casVerify } = await settleVerdict({
    casKey,
    casMode,
    casDir,
    verifying: claim?.verifying ?? false,
    code,
    output,
    rekey,
    verdict: { cmd, repo: place.repo, tier, ms },
  });
  claim?.release();

  const vitest: VitestRunSummary["vitest"] = {
    mode: selection.mode,
    reason: selection.reason,
    changedFiles: selection.changedFiles?.length ?? 0,
    ...(maxWorkers && { maxWorkers }),
    ...(vitestVer.major >= 4 && !expanded.hasCustomCache && { fsCache: true }),
  };
  if (selection.mode === "related" && !quiet()) {
    process.stderr.write(`[proctor-vitest] related (${vitest.changedFiles} changed file(s), ${ms}ms)\n`);
  }
  const clamped = command !== vitestArgv;
  const waitMs = slot.waitMs;
  if (!exitOnDone) return { outcome: "ran", cas, vitest, savedMs: 0, arm, clamped, slotCount: slot.slotCount, waitMs, ms, exit: code, signal, before };
  appendLog({
    ...head,
    ...(admittedLane !== lane && { admittedLane }),
    cas,
    ...(casKey && { casKey }),
    ...(casVerify && { casVerify }),
    ...(tee?.logPath && { logPath: tee.logPath }),
    vitest,
    arm,
    clamped,
    goThreads,
    goMemLimit,
    slotCount: slot.slotCount,
    waitMs,
    ms,
    exit: code,
    signal,
    ...(await runTail(lane, before)),
  });
  process.exit(exitCodeOf(code, signal));
}

/**
 * Runs a workspace `--filter ... test` command that reaches Vitest packages: the whole tree
 * first as one cached unit, then each package through `runVitest` at once (bounded by the
 * slots), and any other package's test script as it is.
 */
async function runWorkspaceVitest(job: WorktreeJob, targets: WorkspaceVitestTarget[]) {
  const { createVitestWorkspaceContext } = await import("./vitest.ts");
  const { inv, cwd, place, lane, tier, casMode, casDir } = job;
  const rekey = () => computeCasKey({ inv, cwd, place, tier });
  const casKey = job.eligible ? await rekey() : undefined;
  const claim = casKey ? await replayOrClaim({ casKey, casMode, casDir }) : undefined;
  const n = targets.length;
  if (claim?.replay) {
    const vitest = { mode: "workspace", targets: n, hit: n, related: 0, full: 0 };
    exitReplayed({ ...headOf(job), cas: claim.replay.joined ? "joined" : "hit", casKey, vitest }, claim.replay);
  }

  const workspaceCtx = createVitestWorkspaceContext(place.worktree);
  const started = Date.now();
  const results = await Promise.all(
    targets.map(async (target) => {
      if (target.kind === "vitest") {
        const pkgJob = { ...job, inv: invocationOf(target.pkgArgv), cwd: target.cwd, cmd: `${job.cmd} (${target.name})`, explicitLane: false };
        return runVitest(pkgJob, target.expanded, { workspaceCtx, exitOnDone: false });
      }
      // A package in a mixed workspace that runs something else, such as `node --test`:
      // admitted like any other job, so it counts against the lane's budget.
      const slot = await enterSlot({ lane, role: job.role, tier, cmd: `${job.cmd} (${target.name})` });
      try {
        const res = await spawnJob(commandFor(target.pkgArgv, job.role, slot.arm), {
          slot,
          cwd: target.cwd,
          env: { ...process.env, ...target.scriptEnv, ...jobEnv({ lane, tier, goThreads: slot.goThreads, goMemLimit: slot.goMemLimit }) },
        });
        return { outcome: "passthrough" as const, exit: res.code, signal: res.signal };
      } finally {
        slot.release();
      }
    }),
  );

  const counts = { hit: 0, related: 0, full: 0 };
  const sum = { savedMs: 0, waitMs: 0 };
  let exit: number | null = 0;
  let signal: NodeJS.Signals | null = null;
  let lastFields: Record<string, unknown> = {};
  let firstBefore: Before | undefined;
  for (const res of results) {
    signal ??= res.signal;
    if (res.exit !== 0 && exit === 0) exit = res.exit;
    if (res.outcome === "passthrough") continue;
    sum.savedMs += res.savedMs;
    sum.waitMs += res.waitMs;
    counts[res.outcome === "replayed" ? "hit" : res.vitest.mode]++;
    if (res.outcome === "ran") {
      firstBefore ??= res.before;
      lastFields = { arm: res.arm, clamped: res.clamped, slotCount: res.slotCount };
    }
  }

  const ms = Date.now() - started;
  const { casVerify } = await settleVerdict({
    casKey,
    casMode,
    casDir,
    verifying: claim?.verifying ?? false,
    code: signal ? null : exit,
    output: { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), overflowed: false },
    rekey,
    verdict: { cmd: job.cmd, repo: place.repo, tier, ms },
  });
  claim?.release();

  appendLog({
    ...headOf(job),
    cas: counts.hit === n ? "hit" : counts.hit > 0 ? "partial" : "miss",
    ...(casVerify && { casVerify }),
    vitest: { mode: "workspace", targets: n, ...counts },
    savedMs: sum.savedMs,
    arm: "none",
    clamped: false,
    ...lastFields,
    waitMs: sum.waitMs,
    ms,
    exit,
    signal,
    ...(await runTail(lane, firstBefore)),
  });
  process.exit(exitCodeOf(exit, signal));
}

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
};

function report(argv: string[]) {
  const sinceAt = argv.indexOf("--since");
  const since = sinceAt >= 0 ? new Date(argv[sinceAt + 1] ?? "") : new Date(0);
  let rows = runRows(logFile);
  if (!rows) return console.log(`No runs logged yet in ${logFile}.`);
  rows = rows.filter((row) => new Date(row.at ?? "") >= since);
  const verified = rows.filter((r) => r.casVerify);
  const mismatches = verified.filter((r) => r.casVerify === "mismatch");
  rows = rows.filter((row) => row.exit === 0);

  const casHits = rows.filter((r) => r.cas === "hit" || r.cas === "joined");
  const casPartial = rows.filter((r) => r.cas === "partial");
  const casJoined = casHits.filter((r) => r.cas === "joined").length;
  const casMisses = rows.filter((r) => r.cas === "miss" || r.cas === "shadow" || r.cas === "shadow-stored" || r.cas === "changed");
  const casChanged = casMisses.filter((r) => r.cas === "changed").length;
  const savedSec = rows.reduce((sum, r) => sum + (r.savedMs ?? 0), 0) / 1000;
  const denom = casHits.length + casPartial.length + casMisses.length;
  if (denom > 0) {
    const rate = (((casHits.length + casPartial.length) / denom) * 100).toFixed(1);
    console.log(`CAS cache: ${casHits.length} hits / ${casPartial.length} partial / ${casMisses.length} misses (${rate}% hit+partial, ${savedSec.toFixed(1)}s saved)`);
    if (casJoined + casChanged > 0) console.log(`  ${casJoined} hits joined an identical run in flight; ${casChanged} passes not stored because files changed during the run`);
  }
  if (verified.length > 0) {
    console.log(`CAS verify: ${verified.length} sampled hits rerun, ${mismatches.length} failed where the cache said pass`);
    for (const r of mismatches) console.log(`  - ${r.at} ${r.repo ?? "-"} ${r.cmd}`);
  }
  if (casHits.length + casMisses.length + verified.length > 0) console.log("");

  const groups = new Map<string, Record<Arm, number[]>>();
  for (const row of rows) {
    if (row.role === "fg" && row.activeBg === 0 && !row.lane) continue;
    const key = `${row.repo ?? "-"}  ${row.lane ?? "legacy"}  ${row.role}  ${row.cmd}`;
    const arms = groups.get(key) ?? { none: [], clamp: [] };
    arms[row.arm ?? "none"].push((row.ms ?? 0) / 1000);
    groups.set(key, arms);
  }
  console.log("repo  lane  role  command | unclamped n p50 p90 | clamped n p50 p90");
  const cell = (vals: number[]) => (vals.length ? `${vals.length} ${quantile(vals, 0.5).toFixed(1)}s ${quantile(vals, 0.9).toFixed(1)}s` : "0 - -");
  for (const [key, arms] of [...groups].sort()) console.log(`${key} | ${cell(arms.none)} | ${cell(arms.clamp)}`);
}

async function status() {
  const { rtsStats } = await import("./rts.ts");
  const pressure = sampleMemoryPressure({ home }), jobs = activeJobs(), cores = availableParallelism(), load1 = loadavg()[0] ?? 0;
  const fastPolicy = slotPolicyForLane("fast"), heavyPolicy = slotPolicyForLane("heavy");
  const stats = verdictStats(verdictsDir()), rts = rtsStats(verdictsDir());
  const background = backgroundCount(jobs.map((job) => job.pid));
  const cap = (p: ReturnType<typeof slotPolicyForLane>) => (p ? slotCountFor(p, { cores, load1, pressureTier: pressure.tier }) : "off");
  console.log([
    `proctor status (${home})`,
    `  Memory pressure: ${pressure.tier} (xnu_level=${pressure.level}, compressed=${(pressure.compressedRatio * 100).toFixed(1)}%, swapouts/s=${pressure.swapoutsPerSec})`,
    `  CPU load1:       ${load1.toFixed(2)} / ${cores} cores`,
    `  Fast lane cap:   ${cap(fastPolicy)}`,
    `  Heavy lane cap:  ${cap(heavyPolicy)}`,
    `  E2E at once:     ${heavyPolicy ? configOf().PROCTOR_E2E_SLOTS || "no limit" : "off"}`,
    `  CAS verdicts:    ${stats.count} entries (${(stats.totalBytes / 1024 / 1024).toFixed(2)} MiB) in ${stats.dir}`,
    `  RTS per-file:    ${rts.verdictCount} verdicts, ${rts.traceCount} traces (${(rts.totalBytes / 1024 / 1024).toFixed(2)} MiB)`,
    ...(background > 0
      ? [`  CPU priority:    ${background} of ${jobs.length} jobs run at macOS background priority, several times slower. Another program lowers them; PROCTOR_QOS=ac puts them back.`]
      : []),
    `  Active jobs:     ${jobs.length}`,
    ...jobs.map((j) => `    - [${j.lane}/${j.role}] pid=${j.pid} ${j.cmd}`),
  ].join("\n"));
}

async function sweepCmd(argv: string[]) {
  const { sweepOrphanPostgres } = await import("./sweeper.ts");
  const dryRun = argv.includes("--dry-run"), quietFlag = argv.includes("--quiet");
  const ageIdx = argv.indexOf("--max-age");
  const flagMin = ageIdx >= 0 ? Number(argv[ageIdx + 1]) : Number.NaN;
  const res = sweepOrphanPostgres({ dryRun, maxAgeMin: Number.isFinite(flagMin) ? flagMin : configOf().PROCTOR_SWEEP_MAX_AGE_MIN });
  if (quietFlag) return;
  console.log(`Scanned ${res.scanned} running containers: ${res.candidates.length} orphan test Postgres candidates, ${dryRun ? "0 reaped (dry-run)" : `${res.reaped.length} reaped`}, ${res.skippedActive.length} skipped (active), ${res.skippedUnknown.length} skipped (could not check).`);
  for (const c of res.candidates) {
    const skipped = res.skippedActive.includes(c) || res.skippedUnknown.includes(c);
    const tag = skipped ? "skipped" : dryRun ? "would-reap" : res.reaped.includes(c) ? "reaped" : "failed";
    console.log(`  - [${tag}] ${c.name} (${c.image}, created ${c.createdAt})`);
  }
  for (const e of res.errors) console.error(`  ! error removing ${e.name}: ${e.error}`);
}

function casCmd(argv: string[]) {
  const sub = argv[0] ?? "stats", dir = verdictsDir();
  if (sub === "stats") {
    const s = verdictStats(dir);
    return console.log(`CAS verdicts: ${s.count} entries (${(s.totalBytes / 1024 / 1024).toFixed(2)} MiB) in ${s.dir}`);
  }
  if (sub === "clear") return console.log(`Cleared ${clearVerdicts(dir)} CAS verdict entries from ${dir}`);
  console.error("usage: proctor cas <stats|clear>");
  process.exit(2);
}

async function warmCmd(argv: string[]) {
  const { listWarm, reapWarm, stopWarm } = await import("./warm.ts");
  const sub = argv[0] ?? "list";
  if (sub === "list") {
    const leases = listWarm(home);
    if (!leases.length) return console.log("No warm services.");
    for (const l of leases) {
      const state = l.users.length ? `in use by ${l.users.join(", ")}` : `idle ${Math.round(l.idleForMs / 1000)}s, stops in ${Math.max(0, Math.round((l.idleMs - l.idleForMs) / 1000))}s`;
      console.log(`${l.repo}/${l.name}: ${state} (stop: ${l.stop} in ${l.cwd})`);
    }
    return;
  }
  if (sub === "stop") {
    const [{ stopVitestDaemons }, { stopShadowRuns }, results] = await Promise.all([
      import("./vitest-daemon.ts"),
      import("./shadow.ts"),
      stopWarm(home, { name: argv.slice(1).find((a) => !a.startsWith("-")), force: argv.includes("--force") }),
    ]);
    const stoppedDaemons = stopVitestDaemons(home);
    const stoppedShadow = stopShadowRuns(home);
    if (!results.length && stoppedDaemons === 0 && stoppedShadow === 0) return console.log("No warm services.");
    for (const r of results) console.log(`${r.repo}/${r.name}: ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
    if (stoppedDaemons > 0) console.log(`vitest-daemon: stopped ${stoppedDaemons}`);
    if (stoppedShadow > 0) console.log(`shadow: stopped ${stoppedShadow}`);
    return;
  }
  if (sub === "reap") return reapWarm(home);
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
    const lines = plain(readFileSync(row.logPath, "utf8"))
      .split("\n")
      .filter((line) => FAILURE_LINE.test(line))
      .map((line) => line.trim());
    for (const line of [...new Set(lines)].slice(0, 12)) console.log(`  ${line}`);
    console.log(`log: ${row.logPath}`);
  }
  // The job ran the real binary; the rerun goes through PATH so the shim sees it.
  const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
  const inv = row.argv?.length ? invocationOf(row.argv) : undefined;
  const rerun = inv === undefined ? row.cmd : [inv.tool, ...inv.argv.slice(1)].map(quote).join(" ");
  console.log(`rerun: cd ${quote(row.cwd ?? "")} && ${rerun}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "run") await run(rest);
else if (command === "status") await status();
else if (command === "report" && (rest.includes("--usage") || rest.includes("--json"))) {
  (await import("./usage.ts")).usageReport(rest, logFile);
}
else if (command === "report") report(rest);
else if (command === "sweep") await sweepCmd(rest);
else if (command === "cas") casCmd(rest);
else if (command === "warm") await warmCmd(rest);
else if (command === "shadow") await (await import("./shadow.ts")).shadowCmd(rest, { home, cliFile });
else if (command === "vitest-daemon") await (await import("./vitest-daemon.ts")).runVitestDaemonServer(rest);
else if (command === "last-fail") lastFailCmd();
else {
  console.error(
    "usage: proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--hybrid] [--] <command...> | proctor status | proctor report | proctor sweep | proctor cas <stats|clear> | proctor warm [list|stop] | proctor shadow [dir|stop] | proctor last-fail",
  );
  process.exit(2);
}
