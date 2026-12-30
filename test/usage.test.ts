import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { usageOf } from "../src/usage.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
const epoch = Date.parse("2026-12-24T00:00:00Z");
const at = (ms: number) => new Date(epoch + ms).toISOString();
const opts = { since: epoch, until: epoch + 3600_000, idleMs: 60_000, exclude: [] };
const local = { repo: "shop", cmd: "bun test", cwd: "/src/shop", worktree: "/src/shop", at: at(0), lane: "heavy" as const, exit: 0, waitMs: 0, ms: 200 };
const remote = { ...local, runId: "r", attemptId: "a", remote: "queued", at: at(500), ms: 3_000, prepareMs: 500 };
const receipt = { stage: "sync", reason: "nobin", connectMs: 1, snapshotMs: 1, startupMs: 3, retries: [], slotWaitMs: 0, worktreeWaitMs: 0 };
let home: string;
let events: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-usage-"));
  events = path.join(home, "events");
  mkdirSync(events);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (file: string, rows: unknown[]) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + '\n{"at":');
const log = (...rows: unknown[]) => write(path.join(events, "2026-12-24.jsonl"), rows);
const run = (...args: string[]) => spawnSync("node", [cli, "report", "--usage", ...args], {
  encoding: "utf8", env: { ...process.env, PROCTOR_HOME: home, OSBOX_CACHE_DIR: "" },
});

test("one result across two attempts, with replays, roots and torn lines excluded from work", () => {
  const file = path.join(home, "runs.jsonl");
  const failed = { ...remote, exit: 75, fallback: "local", remoteReport: receipt, cmd: "sh -c do-not-show" };
  write(file, [
    failed, failed, { ...local, runId: "r", attemptId: "b", waitMs: 82_000, queueMs: 70_000, finishedAt: at(83_000) },
    { ...remote, runId: "x", cas: "hit" }, { ...local, cas: "joined" }, { ...local, cas: "skip" },
    { ...local, repo: undefined, cwd: "/", exit: 1 }, { ...local, repo: "scratch" },
    { ...local, at: at(-1) }, { ...local, at: at(3600_000) }, { ...local, exit: undefined },
  ]);
  const before = readFileSync(file, "utf8");
  const args = ["--since", at(0), "--until", at(3600_000), "--exclude-repo", "scratch"];
  const result = run(...args, "--json");
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain("do-not-show");
  expect(JSON.parse(result.stdout)).toMatchObject({
    requests: { completed: 4, passed: 4, incompleteFallbacks: 0 },
    excluded: { rootFailures: 1, repos: 1, joined: 1, skipped: 1, cacheHits: 1 },
    local: { runs: 1, passed: 1, result: { p50Ms: 83_000 } }, remote: { runs: 1, passed: 0 },
    localWait: { n: 1, sumMs: 70_000 }, issues: { nobin: 1 }, attempts: 1, fallbacks: 1, shortLongWait: { n: 1 },
    osbox: { matchedRuns: 0, estimatedUsd: null, billedUsd: null },
  });
  const printed = run(...args);
  expect(printed.stdout).toContain("1 fallbacks");
  expect(printed.stdout).not.toContain("do-not-show");
  expect(readFileSync(file, "utf8")).toEqual(before);
  expect(usageOf([failed, { ...local, runId: "r", waitMs: 82_000 }], opts).localWait.n).toBe(0);
});

test("a missing remote prediction is never reported as zero cost or time saved", () => {
  const routing = { mode: "on", pick: "fast", localLane: "fast", localMs: 300, localWaitMs: 0 } as const;
  const data = usageOf([
    { ...local, routing }, { ...remote, routing: { ...routing, mode: "shadow" } },
    { ...local, localOnly: true }, { ...local, remoteCooldown: true, cooldownScope: "executable", admittedLane: "backfill" },
  ], opts);
  expect(data).toMatchObject({
    localOnly: 1, backfills: 1, cooldowns: { executable: 1 },
    routing: { decisions: 2, localHistoryOnly: 2, comparableResults: 0, estimatedNetMs: null, absoluteError: { n: 1, p50Ms: 100 } },
  });
});

test("overflow fits one continuous heavy wait with a full second to spare and a known finish", () => {
  const wait = { ...local, waitMs: 7_000, queueMs: 7_000 };
  const pass = { ...remote, finishedAt: at(4_000) };
  expect(usageOf([pass, wait], opts).overflow).toMatchObject({ passed: 1, whileWaiting: 1, concurrentMs: 3500 });
  for (const rows of [[remote, wait], [pass, { ...wait, queueMs: 2_000 }], [pass, { ...wait, admittedLane: "fast" }],
    [pass, { ...wait, repo: undefined }], [pass, { ...wait, waitMs: 5000, queueMs: 5000 }],
    [pass, { ...wait, waitMs: 2500, queueMs: 2500 }, { ...wait, at: at(2500) }],
    [pass, { ...wait, rts: {} }], [{ ...pass, exit: 1 }, wait]]) {
    expect(usageOf(rows, opts).overflow.whileWaiting).toBe(0);
  }
  const lease = { kind: "release", runId: "r", slot: 1, attemptId: "a", ms: 2000, at: at(4000) };
  const old = { ...local, peakRssMb: 8, waitMs: 7000 };
  log({ ...lease, attemptId: "wrong" });
  expect(usageOf([remote, old], { ...opts, events }).overflow.whileWaiting).toBe(0);
  log(lease);
  expect(usageOf([remote, old], { ...opts, events }).overflow.whileWaiting).toBe(1);
  log({ ...lease, at: at(6500) });
  expect(usageOf([remote, old], { ...opts, events }).overflow.whileWaiting).toBe(0);
});

test("idle trials use each lease's receipt and match observed wake times to the same attempt, slot and box", () => {
  const release = { kind: "release", runId: "r", attemptId: "a", slot: 1, cachedSandboxId: "one", ms: 2000, at: at(5000) };
  const up = { kind: "up", runId: "s", attemptId: "b", slot: 1, how: "resumed", ms: 680, id: "one", at: at(7900) };
  log(release, up, { ...up, slot: 2, ms: 950 }, { ...up, attemptId: "other", ms: 800 },
    { ...release, runId: "s", attemptId: "b", at: at(9000) });
  const rows = [remote, { ...remote, runId: "s", attemptId: "b", remoteReport: { ...receipt, reason: undefined, osboxIdleMs: 900_000 } }];
  const trial = usageOf(rows, { ...opts, events, idleMs: undefined }).osbox;
  expect(trial).toMatchObject({
    activeMs: 4000, estimatedIdleMs: 902_000, idleTimeoutMs: null,
    starts: [{ how: "resumed", time: { n: 1, p50Ms: 680 } }],
  });
  expect(trial.policies.map((p) => p.idleMs).sort((a, b) => a - b)).toEqual([900_000, 1_800_000]);
  expect(usageOf(rows, { ...opts, events }).osbox).toMatchObject({ estimatedIdleMs: 62_000, idleTimeoutMs: 60_000 });
  log({ ...up, id: "different" }, { ...release, runId: "s", attemptId: "b", at: at(9000) });
  expect(usageOf(rows, { ...opts, events }).osbox.starts).toEqual([]);
});

test("cost counts shared time once, clips idle at pause, skips other users' time and distinguishes supplied bills", () => {
  const a = { kind: "release", runId: "r", attemptId: "a", slot: 1, cachedSandboxId: "private-box", ms: 4000, at: at(5000),
    osbox: { digest: "d1" }, templateVersion: "t1", dedicated: false };
  const b = { ...a, runId: "s", at: at(7000), dedicated: true };
  log(a, a, b, { ...b, runId: "elsewhere", at: at(12000), ms: 2000 },
    { kind: "pause", slot: 1, id: "private-box", at: at(17_000) });
  const rows = [remote, { ...remote, runId: "s", exit: 1 }];
  const data = usageOf(rows, { ...opts, events, hourlyUsd: 3.6, billedUsd: 1.25 });
  expect(data.osbox).toMatchObject({
    boxes: 1, shared: 1, releases: 2, matchedRuns: 2, matchedPasses: 1, activeMs: 6000, estimatedIdleMs: 8000,
    billedUsd: 1.25, billedUsdPerPass: 1.25, byBuild: [{ build: "d1", template: "t1", leaseTime: { n: 2 } }],
  });
  expect(data.osbox.estimatedUsdPerPass).toBeCloseTo(0.014);
  expect(JSON.stringify(data)).not.toContain("private-box");
  expect(usageOf(rows, { ...opts, events, until: epoch + 8000 }).osbox.estimatedIdleMs).toBe(1000);
  expect(usageOf(rows, { ...opts, events, idleMs: 0 }).osbox.estimatedIdleMs).toBe(0);
  log(a, { ...b, runId: undefined, attemptId: undefined, at: at(12000), ms: 2000 });
  expect(usageOf([remote], { ...opts, events }).osbox.estimatedIdleMs).toBe(58000);
});

test("old splits match the trace, new ones match each attempt, and a local rescue is not an all-remote pass", () => {
  const shards = [1, 2].map((i) => ({ shard: i + "/2", tests: 5, ms: i * 2000, exit: 0 }));
  const old = { ...remote, split: { hosts: 2, tests: 10, shards } };
  const current = { ...old, split: { ...old.split, shards: shards.map((s, i) => ({ ...s, attemptId: String(i) })) } };
  const noisy = { runId: "r", kind: "lease", slot: 2, at: at(0), attemptId: "1", steal: 83 };
  const release = { ...noisy, kind: "release", ms: 4000, at: at(4000), cachedSandboxId: "box2" };
  log(noisy, release, { ...release, slot: 1, attemptId: "0", ms: 2000, cachedSandboxId: "box1" }, { ...release, attemptId: "other" });
  expect(usageOf([old], { ...opts, events }).osbox.releases).toBe(3);
  const data = usageOf([current], { ...opts, events });
  expect(data.osbox).toMatchObject({ releases: 2, matchedRuns: 1, matchedPasses: 1 });
  expect(data.splits).toMatchObject({ slowestMinusMiddle: { p50Ms: 1000 }, byCpuSteal: [{ band: "over 50%", leaseTime: { n: 1 } }] });
  log(release, { ...release, slot: 1, ms: 2000, at: at(2200), cachedSandboxId: "box1" });
  expect(usageOf([current], { ...opts, events }).osbox).toMatchObject({ matchedRuns: 1, releases: 2, matchedPasses: 0 });
  const rescued = { ...old, split: { ...old.split, shards: [
    ...shards, { ...shards[1], again: true, exit: 75 }, { ...shards[1], local: true },
  ] } };
  expect(usageOf([rescued], { ...opts, events })).toMatchObject({
    attempts: 3, localShards: 1, splits: { retries: 1 }, overflow: { passed: 0 }, osbox: { matchedPasses: 0 },
  });
});

test("predictions and command comparisons use the actual package and exclude retries and cache shortcuts", () => {
  const rows = Array.from({ length: 3 }, (_, i) => [
    local, { ...remote, runId: String(i), routing: { mode: "shadow", pick: "fast", localLane: "fast", localMs: 300, localWaitMs: 0, remoteMs: 3000 } as const },
    { ...local, cwd: "/src/shop/web", ms: 98_000 }, { ...local, exit: 1, ms: 39_000 }, { ...local, cas: "hit", ms: 0 },
  ]).flat();
  const data = usageOf(rows, opts);
  expect(data.commands).toHaveLength(1);
  expect(data.commands[0]).toMatchObject({ command: "bun test", local: { n: 3 }, remote: { n: 3 }, remoteMinusLocalMs: 3300 });
  expect(data.routing).toMatchObject({ decisions: 3, shadow: 3, comparableResults: 3, estimatedNetMs: -9600, absoluteError: { p50Ms: 500 } });
  const prediction = { mode: "on", pick: "fast", localLane: "fast", localMs: 250, localWaitMs: 0, remoteMs: 3200 } as const;
  expect(usageOf([{ ...local, routing: prediction }, { ...local, cas: "hit", routing: { ...prediction, pick: "cache" } }], opts).routing)
    .toMatchObject({ decisions: 2, comparableResults: 1, estimatedNetMs: 3000, choices: { fast: 1, cache: 1 } });
  expect(usageOf([local], opts).routing.estimatedNetMs).toBeNull();
});

test("empty history and missing events are usable, invalid windows and prices fail clearly", () => {
  expect(JSON.parse(run("--json").stdout).requests.completed).toBe(0);
  for (const args of [["--since", "never"], ["--until", "bad"], ["--hourly-usd", "-10"], ["--idle-minutes", "2000"], ["--billed-usd", "x"]]) {
    expect(run(...args).status).toBe(2);
  }
});
