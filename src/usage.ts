// The unit of work is a request. A failed start and its local fallback have
// one result. A split has one result, but every attempt can consume a lease.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import * as v from "valibot";

import { DEFAULT_IDLE_MS, matchLeases, type Lease, type Traces } from "./osbox.ts";
import { RemoteReport } from "./remote.ts";
import { durationSample, runRows, type RunRow } from "./runs.ts";
import { SplitRecord } from "./split.ts";

const HOUR = 3_600_000;
const numeric = (value: unknown): value is number => typeof value === "number" && value >= 0 && Number.isFinite(value);
const Build = v.object({ version: v.optional(v.string()), digest: v.optional(v.string()), revision: v.optional(v.string()) });
const Hybrid = v.object({ attempts: v.array(v.object({ attemptId: v.string(), exit: v.number(), remoteReport: v.optional(RemoteReport) })) });

type Options = {
  since: number; until: number; events?: string; idleMs?: number; hourlyUsd?: number; billedUsd?: number; exclude: string[];
};

function options(args: string[]) {
  const { values } = parseArgs({ args, options: {
    usage: { type: "boolean" }, json: { type: "boolean" },
    since: { type: "string" }, until: { type: "string" },
    "exclude-repo": { type: "string", multiple: true },
    "osbox-events": { type: "string" }, "idle-minutes": { type: "string" },
    "hourly-usd": { type: "string" }, "billed-usd": { type: "string" },
  } });
  const since = values.since === undefined ? 0 : Date.parse(values.since);
  const until = values.until === undefined ? Date.now() : Date.parse(values.until);
  if (!(since < until)) throw new Error("expected a valid --since before --until");
  const number = (name: "idle-minutes" | "hourly-usd" | "billed-usd") => {
    const raw = values[name];
    if (raw === undefined) return;
    if (!/^\d+(?:\.\d+)?$/.test(raw) || !numeric(Number(raw))) throw new Error(`--${name} needs a non-negative number`);
    return Number(raw);
  };
  const idleMinutes = number("idle-minutes");
  const idleMs = idleMinutes !== undefined ? idleMinutes * 60_000 : process.env.OSBOX_IDLE_MS ? Number(process.env.OSBOX_IDLE_MS) : undefined;
  if (idleMs !== undefined && (!numeric(idleMs) || idleMs > 24 * HOUR)) throw new Error("expected an idle timeout of 0 to 1440 minutes");
  const cache = process.env.OSBOX_CACHE_DIR || (!process.env.PROCTOR_HOME && path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "osbox"));
  const events = values["osbox-events"] ?? (cache ? path.join(cache, "events") : undefined);
  return {
    json: values.json, since, until, events, idleMs, hourlyUsd: number("hourly-usd"), billedUsd: number("billed-usd"),
    exclude: values["exclude-repo"] ?? [],
  };
}

function stats(values: number[]) {
  values.sort((a, b) => a - b);
  const n = values.length;
  const mid = n >> 1;
  return {
    n, sumMs: values.reduce((a, b) => a + b, 0),
    p50Ms: n ? (values[(n - 1) >> 1]! + values[mid]!) / 2 : null,
    p95Ms: values[Math.ceil(n * 0.95) - 1] ?? null,
  };
}

function group<T>(rows: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of rows) {
    const name = key(item);
    const list = groups.get(name) ?? [];
    list.push(item);
    groups.set(name, list);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

function buildOf(row: RunRow) {
  const build = row.proctor;
  return v.is(Build, build) ? [build.version, build.digest ?? build.revision].filter(Boolean).join(" ") || "unknown" : "unknown";
}

// Group by exact command and package. Never print raw argv, shell fragments,
// test names, environment values, sandbox IDs or absolute worktree paths.
function commandLabel(row: RunRow) {
  const match = /^(bunx?|npm|npx|pnpm|yarn|node|tsc|tsgo|vitest|playwright)\b(?: (run [\w:.-]+|test|check|lint|typecheck|build))?/.exec(row.cmd ?? "");
  return match?.[0] ?? "other";
}

type Attempt = { attemptId?: string; exit?: number | null; remoteReport?: RemoteReport };

function observation(row: RunRow, start: number) {
  const split = v.is(SplitRecord, row.split) ? row.split : undefined;
  const hybrid = v.is(Hybrid, row.hybrid) ? row.hybrid : undefined;
  const remoteReport = v.is(RemoteReport, row.remoteReport) ? row.remoteReport : undefined;
  const attempts: Attempt[] = !row.remote ? [] : split
    ? split.shards.filter((s) => !s.local || s.remoteExit !== undefined).map((s) => ({ ...s, exit: s.remoteExit ?? s.exit }))
    : hybrid?.attempts ?? [{ attemptId: row.attemptId, exit: row.exit, remoteReport }];
  const finish = Date.parse(row.finishedAt ?? "");
  const aggregate = Boolean(row.rts || row.vitest);
  const wallMs = finish >= start ? finish - start : aggregate || !numeric(row.ms) ? undefined
    : row.ms + (row.waitMs ?? 0) + (row.prepareMs ?? 0);
  const localPart = row.remote === "hybrid" || Boolean(split?.shards.some((s) => s.local));
  return {
    row, start, split, attempts, remoteReport, wallMs, exact: finish >= start, localPart,
    passed: row.exit === 0 && !row.signal && row.casVerify !== "mismatch",
    overflow: row.remote === "queued" || row.remote === "full",
    routing: row.routing,
    leases: [] as Lease[], allReleased: false, whileWaiting: false, fallback: false,
  };
}
type Job = ReturnType<typeof observation>;

/** A completion has to fit inside ONE other heavy wait. A sequence of short
 * waits isn't evidence that a single queued job was blocked throughout. */
function overlap(jobs: Job[]) {
  const windows: { start: number; end: number }[] = [];
  for (const { row, start, fallback } of jobs) {
    if (!row.repo || row.remote || (fallback && row.queueMs === undefined) || row.lane !== "heavy" || (row.admittedLane && row.admittedLane !== "heavy") ||
        row.rts || row.vitest || row.compound || !numeric(row.waitMs)) continue;
    // Before queueMs, only a whole job recorded time to admission. That
    // interval includes any local preparation and is a proxy for the queue.
    if (row.queueMs === undefined && !numeric(row.peakRssMb)) continue;
    const wait = row.queueMs ?? row.waitMs;
    if (wait < 1000 || wait > row.waitMs) continue;
    const end = start + row.waitMs;
    windows.push({ start: end - wait, end });
  }
  windows.sort((a, b) => a.start - b.start);
  let i = 0, through = 0;
  for (const job of jobs) {
    if (!job.overflow || !job.passed || job.localPart || !numeric(job.wallMs) || (!job.exact && !job.allReleased)) continue;
    while (i < windows.length && windows[i]!.start <= job.start) through = Math.max(through, windows[i++]!.end);
    const end = Math.max(job.start + job.wallMs, ...job.leases.map((l) => l.end));
    // Require another full second of waiting to reject near-simultaneous finishes.
    job.whileWaiting = end + 1000 < through;
  }
}

function activity(jobs: Job[]) {
  const passed = jobs.filter((j) => j.passed);
  return {
    runs: jobs.length, passed: passed.length,
    runtime: stats(jobs.map((j) => j.row.ms).filter(numeric)),
    result: stats(jobs.map((j) => j.wallMs).filter(numeric)), exactResults: jobs.filter((j) => j.exact).length,
  };
}

function scope(jobs: Job[]) {
  const local = jobs.filter((j) => !j.row.remote);
  const remote = jobs.filter((j) => j.row.remote);
  const overflow = remote.filter((j) => j.overflow && j.passed && !j.localPart);
  const attempts = remote.flatMap((j) => j.attempts);
  const issues = attempts.flatMap((a) => a.remoteReport?.reason ? [a.remoteReport.reason]
    : a.exit === 75 ? ["not-started"] : a.exit === 255 ? ["exit-255"] : []);
  const waiting = overflow.filter((j) => j.whileWaiting);
  const setupExceedsWork = overflow.filter(({ remoteReport: r }) => r && numeric(r.executionMs) && r.startupMs > r.executionMs);
  // A fallback's older waitMs includes the remote start attempt.
  const timedLocal = local.filter((j) => !j.fallback || numeric(j.row.queueMs));
  const short = timedLocal.filter((j) => numeric(j.row.ms) && j.row.ms < 15_000 && (j.row.queueMs ?? j.row.waitMs ?? 0) > 60_000);
  return {
    local: activity(local), remote: activity(remote),
    localOnly: local.filter((j) => j.row.localOnly).length,
    backfills: local.filter((j) => j.row.admittedLane === "backfill").length,
    localWait: stats(timedLocal.map((j) => j.row.queueMs ?? j.row.waitMs).filter(numeric)),
    shortLongWait: stats(short.map((j) => j.row.queueMs ?? j.row.waitMs!)),
    attempts: attempts.length, fallbacks: remote.filter((j) => j.row.fallback).length,
    localShards: remote.filter((j) => j.localPart).length,
    issues: Object.fromEntries(group(issues, (reason) => reason).map(([key, list]) => [key, list.length])),
    cooldowns: Object.fromEntries(group(jobs.filter((j) => j.row.remoteCooldown), ({ row: { cooldownScope } }) =>
      cooldownScope === "executable" || cooldownScope === "command" || cooldownScope === "adapter" ? cooldownScope : "legacy")
      .map(([name, list]) => [name, list.length])),
    overflow: {
      passed: overflow.length, confirmedEnds: overflow.filter((j) => j.exact || j.allReleased).length, whileWaiting: waiting.length,
      concurrentMs: waiting.reduce((total, j) => total + j.wallMs!, 0),
      setupExceedsWork: setupExceedsWork.length, setupExceedsWorkWhileWaiting: setupExceedsWork.filter((j) => j.whileWaiting).length,
    },
    startup: stats(attempts.map((a) => a.remoteReport?.startupMs).filter(numeric)),
    execution: stats(attempts.map((a) => a.remoteReport?.executionMs).filter(numeric)),
  };
}

// Compare successful whole commands with at least three samples at both sites.
// The faster median excludes queueing and is an investigation lead, not savings.
function comparisons(jobs: Job[]) {
  const samples = jobs.flatMap(({ row, fallback }) => {
    const sample = !fallback && durationSample(row);
    if (!sample) return [];
    const dir = row.cwd && row.worktree ? path.relative(row.worktree, row.cwd) : "";
    const key = JSON.stringify([row.repo, dir, row.cmd, row.tier ?? "inner"]);
    return [{ row, key, dir, ms: sample.ms }];
  });
  return group(samples, (item) => item.key).flatMap(([key, list]) => {
    const local = stats(list.filter((x) => !x.row.remote).map((x) => x.ms));
    const remote = stats(list.filter((x) => x.row.remote).map((x) => x.ms));
    if (local.n < 3 || remote.n < 3) return [];
    const { row, dir } = list[0]!;
    return [{
      repo: row.repo, dir: dir || ".", command: commandLabel(row), id: createHash("sha256").update(key).digest("hex").slice(0, 10),
      local, remote, remoteMinusLocalMs: remote.p50Ms! - local.p50Ms!,
    }];
  }).sort((a, b) => Math.abs(b.remoteMinusLocalMs) - Math.abs(a.remoteMinusLocalMs));
}

function routing(decisions: Job[]) {
  const usable = decisions.filter((j) => j.passed && numeric(j.wallMs) && j.row.cas !== "hit" && j.row.cas !== "joined");
  const estimates = usable.flatMap(({ row, routing, wallMs }) => {
    if (!routing || !numeric(routing.remoteMs) || (row.remote && !numeric(routing.localWaitMs))) return [];
    const alternative = row.remote ? routing.localWaitMs! + routing.localMs : routing.remoteMs;
    return [alternative - wallMs!];
  });
  return {
    decisions: decisions.length, shadow: decisions.filter((j) => j.routing?.mode === "shadow").length,
    localHistoryOnly: decisions.filter((j) => j.routing?.remoteMs === undefined).length,
    choices: Object.fromEntries(group(decisions, (j) => j.routing!.pick).map(([key, list]) => [key, list.length])),
    comparableResults: estimates.length,
    estimatedNetMs: estimates.length ? estimates.reduce((a, b) => a + b, 0) : null,
    absoluteError: stats(usable.flatMap(({ row, routing, wallMs }) => {
      if (!routing || (!row.remote && !numeric(routing.localWaitMs))) return [];
      const predicted = row.remote ? routing.remoteMs : routing.localMs + routing.localWaitMs!;
      return numeric(predicted) ? [Math.abs(predicted - wallMs!)] : [];
    })),
  };
}

function distribution(jobs: Job[]) {
  const split = jobs.filter((j) => j.split);
  const clean = split.filter((j) => j.passed && !j.localPart && !j.split!.shards.some((s) => s.again));
  // Only compare finish times for a single wave. In a second wave the
  // individual pieces deliberately start at different times.
  const tails = clean.flatMap(({ split }) => {
    if (!split || split.shards.length !== split.hosts || split.hosts < 2) return [];
    const times = split.shards.map((s) => s.ms);
    return [Math.max(...times) - stats(times).p50Ms!];
  });
  const leases = clean.flatMap((j) => j.leases).filter((l) => numeric(l.steal));
  return {
    runs: split.length, additionalBatches: split.filter((j) => (j.split!.pieces ?? 0) > j.split!.hosts).length,
    recovered: split.reduce((n, j) => n + j.split!.shards.reduce((sum, s) => sum + (s.recovered ?? 0), 0), 0),
    retries: split.reduce((sum, j) => sum + j.split!.shards.filter((s) => s.again).length, 0),
    slowestMinusMiddle: stats(tails),
    byCpuSteal: group(leases, (l) => l.steal! <= 25 ? "0-25%" : l.steal! <= 50 ? "26-50%" : "over 50%")
      .map(([band, rows]) => ({ band, leaseTime: stats(rows.map((l) => l.end - l.start)) })),
  };
}

export function usageOf(rows: RunRow[], opts: Options) {
  const jobs: Job[] = [];
  const decisions: Job[] = [];
  const traces: Traces = new Map();
  const fallback = new Set<string>();
  const excluded = { rootFailures: 0, repos: 0, cacheHits: 0, joined: 0, skipped: 0 };
  const seen = new Set<string>();
  const requests = new Map<string, { passed: boolean; wallMs?: number }>();
  for (const [index, row] of rows.entries()) {
    const start = Date.parse(row.at ?? "");
    if (!(start >= opts.since && start < opts.until) || (row.exit == null && !row.signal)) continue;
    if (row.repo && opts.exclude.includes(row.repo)) { excluded.repos++; continue; }
    if (row.cwd && row.cwd === path.parse(row.cwd).root && !row.repo && row.exit !== 0) { excluded.rootFailures++; continue; }
    const id = row.runId || `legacy-${index}`;
    if (row.attemptId && row.runId) {
      const key = id + "/" + row.attemptId;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const job = observation(row, start);
    if (job.routing && !row.remoteFallback) decisions.push(job);
    if (!row.fallback) requests.set(id, { passed: job.passed, wallMs: job.wallMs });
    else fallback.add(id);
    if (row.cas === "hit") { excluded.cacheHits++; continue; }
    if (row.cas === "joined") { excluded.joined++; continue; }
    if (row.cas === "skip") { excluded.skipped++; continue; }
    jobs.push(job);
    if (!row.remote || !row.runId) continue;
    const ids = new Map<string, number | undefined>();
    for (const a of job.attempts) if (a.attemptId) ids.set(a.attemptId, a.remoteReport?.osboxIdleMs);
    traces.set(id, job.split && !ids.size ? undefined : ids);
  }
  const { matched, ...coverage } = matchLeases(opts.events, traces, opts);
  jobs.sort((a, b) => a.start - b.start);
  for (const job of jobs) {
    const { row } = job;
    job.fallback = !row.remote && Boolean(row.remoteFallback || (row.runId && fallback.has(row.runId)));
    if (row.remote && row.runId) {
      job.leases = matched.get(row.runId) ?? [];
      // An adapter may lease two boxes to start one attempt. Neither
      // release proves that a different shard ever ran.
      const released = new Set(job.leases.map((l) => l.attemptId));
      job.allReleased = job.attempts.length > 0 && released.size >= job.attempts.length &&
        job.attempts.every((a) => !a.attemptId || released.has(a.attemptId));
    }
  }
  overlap(jobs);
  const remote = jobs.filter((j) => j.row.remote);
  const leases = [...matched.values()].flat();
  const policies = group(leases, (l) => String(l.idleMs)).map(([ms, list]) => ({ idleMs: Number(ms), leases: list.length }));
  const starts = leases.flatMap((l) => l.up ? [l.up] : []);
  const useful = remote.filter((j) => j.passed && !j.localPart);
  const covered = useful.filter((j) => j.allReleased && j.leases.every((l) => l.box));
  const estimatedUsd = opts.hourlyUsd !== undefined && coverage.boxes
    ? (coverage.activeMs + coverage.estimatedIdleMs) / HOUR * opts.hourlyUsd : null;
  const results = [...requests.values()];
  return {
    since: new Date(opts.since).toISOString(), until: new Date(opts.until).toISOString(), excluded,
    requests: {
      completed: results.length, passed: results.filter((j) => j.passed).length,
      incompleteFallbacks: [...fallback].filter((id) => !requests.has(id)).length,
      result: stats(results.map((j) => j.wallMs).filter(numeric)),
    },
    ...scope(jobs), routing: routing(decisions), splits: distribution(jobs),
    byProject: group(jobs, (j) => j.row.repo || "(no repo)").map(([repo, list]) => ({ repo, ...scope(list), splits: distribution(list) })),
    byBuild: group(jobs, (j) => buildOf(j.row)).map(([build, list]) => ({ build, ...scope(list) })),
    commands: comparisons(jobs),
    osbox: {
      ...coverage, matchedRuns: matched.size, releases: leases.length, shared: leases.filter((l) => l.dedicated === false).length,
      byBuild: group(leases, (l) => l.build + " " + l.template).map(([, list]) => ({
        build: list[0]!.build, template: list[0]!.template, leaseTime: stats(list.map((l) => l.end - l.start)),
      })),
      idleTimeoutMs: policies.length > 1 ? null : policies[0]?.idleMs ?? opts.idleMs ?? DEFAULT_IDLE_MS,
      policies, starts: group(starts, (s) => s.how).map(([how, list]) => ({ how, time: stats(list.map((s) => s.ms)) })),
      hourlyUsd: opts.hourlyUsd ?? null, estimatedUsd, matchedPasses: covered.length,
      estimatedUsdPerPass: estimatedUsd !== null && covered.length ? estimatedUsd / covered.length : null,
      billedUsd: opts.billedUsd ?? null,
      billedUsdPerPass: opts.billedUsd !== undefined && useful.length ? opts.billedUsd / useful.length : null,
    },
  };
}

function printUsage(data: ReturnType<typeof usageOf>) {
  const { requests, excluded, overflow, routing, osbox, splits } = data;
  const sec = (ms: number | null) => ms === null ? "–" : (ms / 1000).toFixed(2) + "s";
  const hours = (ms: number) => (ms / HOUR).toFixed(2) + "h";
  const pair = ({ p50Ms, p95Ms }: ReturnType<typeof stats>) => sec(p50Ms) + " / " + sec(p95Ms);
  const cost = (usd: number | null) => usd === null ? "unknown" : "$" + usd.toFixed(4);
  const lines = [
    `Proctor usage · ${data.since} to ${data.until} (exclusive)`,
    `${requests.passed}/${requests.completed} requests passed · time to result p50 / p95 ${pair(requests.result)} (${requests.result.n} timed)`,
    `Excluded from work · ${excluded.rootFailures} root failures, ${excluded.repos} filtered, ${excluded.cacheHits} replays, ${excluded.joined} joins, ${excluded.skipped} skips`,
    "",
    "Site     passed / runs    summed runtime    result p50 / p95",
    ...(["local", "remote"] as const).map((name) => {
      const row = data[name];
      return `${name.padEnd(9)}${(row.passed + " / " + row.runs).padEnd(17)}${hours(row.runtime.sumMs).padEnd(18)}${pair(row.result)}`;
    }),
    `Local wait p50 / p95 ${pair(data.localWait)} · ${data.shortLongWait.n} short jobs waited over 1m (${hours(data.shortLongWait.sumMs)})`,
    `Overflow · ${overflow.whileWaiting}/${overflow.passed} passes fit inside another local wait (${hours(overflow.concurrentMs)} overlap, ${overflow.confirmedEnds} confirmed finishes)`,
    `Setup longer than execution · ${overflow.setupExceedsWork} overflow passes, ${overflow.setupExceedsWorkWhileWaiting} inside a local wait`,
    `Remote · ${data.attempts} attempts, ${data.fallbacks} fallbacks, ${data.localShards} mixed runs · setup p50 / p95 ${pair(data.startup)}`,
    `Local · ${data.localOnly} local-only commands, ${data.backfills} backfills, ${routing.localHistoryOnly} predictions with local history only`,
    `Cooldowns · ${data.cooldowns.command ?? 0} command, ${data.cooldowns.executable ?? 0} executable, ${data.cooldowns.adapter ?? 0} adapter, ${data.cooldowns.legacy ?? 0} unscoped`,
    `Split · ${splits.runs} runs, ${splits.additionalBatches} with extra batches, ${splits.retries} retries, ${splits.recovered} result lines recovered · slowest minus middle ${pair(splits.slowestMinusMiddle)}`,
    `Routing · ${routing.decisions} predictions (${routing.shadow} shadow) · ${routing.comparableResults ? "estimated net time gained " + sec(routing.estimatedNetMs) + " over " + routing.comparableResults + " passes" : "no comparable predictions yet"}`,
    "",
    "Project | local | remote | overflow passes inside a wait | adapter issues",
    ...data.byProject.slice(0, 5).map((p) =>
      `${p.repo} | ${p.local.runs} | ${p.remote.runs} | ${p.overflow.whileWaiting} | ${Object.entries(p.issues).map(([k, n]) => k + " " + n).join(", ") || "–"}`),
  ];
  if (data.commands.length) lines.push("", "Same command · median local without queue / remote including setup",
    ...data.commands.slice(0, 5).map((c) => `${c.repo}/${c.dir} · ${c.command} [${c.id}] · ${sec(c.local.p50Ms)} / ${sec(c.remote.p50Ms)} (${c.local.n} / ${c.remote.n} runs)`));
  lines.push("", "Proctor build | remote runs | fallbacks | remote result p50 / p95",
    ...data.byBuild.filter((b) => b.remote.runs).slice(0, 5).map((b) =>
      `${b.build.slice(0, 19)} | ${b.remote.runs} | ${b.fallbacks} | ${pair(b.remote.result)}`),
    "", `OSBox · ${osbox.matchedRuns}/${data.remote.runs} runs matched, ${osbox.releases} leases (${osbox.shared} shared)`,
    ...osbox.byBuild.slice(0, 5).map((b) => `${b.build.slice(0, 12)} · template ${b.template.slice(0, 12)} · ${b.leaseTime.n} leases`));
  if (osbox.boxes) lines.push(
    ...osbox.starts.map((s) => `OSBox up · ${s.time.n} ${s.how}, p50 / p95 ${pair(s.time)}`),
    `Matched boxes · ${hours(osbox.activeMs)} leased + ${hours(osbox.estimatedIdleMs)} modeled idle (${osbox.policies.map((p) => p.leases + " at " + p.idleMs / 60_000 + "m").join(", ")})`,
    osbox.estimatedUsd === null ? "Use --hourly-usd to estimate spend." :
      `Estimated ${cost(osbox.estimatedUsd)} · ${cost(osbox.estimatedUsdPerPass)} per matched remote pass (${osbox.matchedPasses} passes)`);
  else lines.push("No matched sandbox time. Supply --osbox-events <directory> to join lease records.");
  if (osbox.billedUsd !== null) lines.push(`Supplied bill ${cost(osbox.billedUsd)} · ${cost(osbox.billedUsdPerPass)} per remote pass`);
  if (osbox.unreadable) lines.push(`Could not read ${osbox.unreadable} OSBox event files.`);
  lines.push("Older waits include preparation. Overlap measures concurrent work. Use --json for all groups.");
  console.log(lines.join("\n"));
}

export function usageReport(args: string[], logFile: string) {
  let opts: ReturnType<typeof options>;
  try {
    opts = options(args);
  } catch (error) {
    console.error("proctor report --usage:", (error as Error).message);
    process.exitCode = 2;
    return;
  }
  const data = usageOf(runRows(logFile) ?? [], opts);
  if (opts.json) console.log(JSON.stringify(data));
  else printUsage(data);
}
