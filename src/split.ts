// One Playwright suite over several remote hosts at once. The tests are listed here, packed by
// how long each took last time and sent as one `--test-list` per batch. A test counts only once
// its host reported it, so a list that didn't match, a host that dropped out or a run that ended
// early sends its tests again and never passes for them.
import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import * as v from "valibot";

import { forwardedAfter, plain, type SplitScript } from "./command.ts";
import type { Invocation } from "./invocation.ts";
import { packLptShards, prefixStream } from "./playwright.ts";
import { NOT_STARTED, RemoteReport, type RemoteResult } from "./remote.ts";
import { newestRows } from "./runs.ts";
import { readJson, writeAtomic } from "./store.ts";

/** Test time worth a host of its own: below it, starting the servers there costs more than it saves. */
const HOST_MS = 120_000;
/** A test's length until it has run once. */
const UNKNOWN_MS = 5_000;

const Durations = v.record(v.string(), v.number());
const durationsFile = (home: string, repo: string) => path.join(home, "e2e-durations", `${repo}.json`);
export const durationsOf = (home: string, repo: string): Map<string, number> =>
  new Map(Object.entries(readJson(durationsFile(home, repo), Durations) ?? {}));

/**
 * What a listed test and its result line share: the project, the spec's name, its place in it and
 * the title. The list gives the spec from the test folder and leaves the tags out; results give
 * it from the working folder, with them.
 */
export function testKey(line: string): string | undefined {
  const match = /\[([^\]]+)\] › (\S+?):(\d+):(\d+) › (.+)$/.exec(line);
  if (!match) return undefined;
  const [, project, spec = "", row, column, title = ""] = match;
  return `[${project}] ${path.posix.basename(spec)}:${row}:${column} ${title.trim().replace(/( @[^\s@]+)+$/, "")}`;
}

/** Playwright's own arguments that pick or show tests in a way a list of tests can't be combined with. */
const UNSPLIT = /^--(shard|test-list|last-failed|only-changed|list|ui|debug|headed|reporter|repeat-each|help|version)|^-h$/;

/** The settings and arguments of a script a repo lets proctor split, with `whole` as the reason when this run can't be; undefined for any other script. */
export function splitArgs({ argv, script }: Invocation, scripts: Record<string, SplitScript | undefined> | undefined) {
  const config = script && scripts?.[script.name];
  if (!config) return undefined;
  const args = forwardedAfter(argv, script.at + 1);
  const own = args.find((arg) => UNSPLIT.test(arg));
  return { config, args, whole: own && `it has its own ${own.replace(/=.*/s, "")}` };
}

/** Every test the run would take, as Playwright lists them, or why it can't list them all. */
export function listTests(cwd: string, args: string[]): string[] | string {
  const bin = path.join(cwd, "node_modules", ".bin", "playwright");
  if (!existsSync(bin)) return `there is no Playwright in ${path.join(cwd, "node_modules")}`;
  const listed = spawnSync(bin, ["test", "--list", "--reporter=list", ...args], {
    cwd, encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, PROCTOR_JOB: "1", FORCE_COLOR: "0" },
  });
  if (listed.status !== 0) return "Playwright could not list its tests";
  const lines = plain(listed.stdout).split("\n").map((line) => line.trim());
  const tests = lines.filter((line) => testKey(line));
  const total = Number(/^Total: (\d+) tests?/.exec(lines.find((line) => line.startsWith("Total: ")) ?? "")?.[1]);
  return tests.length === total ? tests : "proctor can't read every test in Playwright's list";
}

/**
 * The tests for each host, the longest first onto the host with the least to do. All tests that
 * match one pattern of `together` go to one host, as those that wait for something another makes.
 */
export function packTests(tests: string[], durations: Map<string, number>, { hosts, together = [] }: { hosts: number; together?: string[] }): string[][] {
  const known = [...durations.values()].sort((a, b) => a - b);
  const typical = known[known.length >> 1] ?? UNKNOWN_MS;
  const units = new Map<string, { tests: string[]; durationMs: number }>();
  for (const test of tests) {
    const name = together.find((pattern) => new RegExp(pattern).test(test)) ?? test;
    const unit = units.get(name) ?? { tests: [], durationMs: 0 };
    unit.tests.push(test);
    unit.durationMs += durations.get(testKey(test) ?? "") ?? typical;
    units.set(name, unit);
  }
  const total = [...units.values()].reduce((sum, { durationMs }) => sum + durationMs, 0);
  const packs = packLptShards(
    [...units].map(([spec, { durationMs }]) => ({ spec, durationMs })),
    Math.min(hosts, Math.ceil(total / HOST_MS)),
  );
  return packs.map((names) => names.flatMap((name) => units.get(name)?.tests ?? []));
}

/** What a run's output says of its tests: how each ended, how long it took, and how many it counted. */
export function resultsOf(output: string) {
  const text = plain(output);
  const results = new Map<string, { ok: boolean; ms: number }>();
  let recovered = 0;
  for (const [, mark, line = ""] of text.matchAll(/^[ \t]+([✓✘-])[ \t]+\d+ (\[.+)$/gm)) {
    // Server output can start before the reporter writes its newline. Only
    // separate a complete JSON object immediately after a duration.
    let end = / \((\d+(?:\.\d+)?)(ms|s|m)\)(\{.*\})?$/.exec(line);
    if (end?.[3]) {
      try { JSON.parse(end[3]); } catch { end = null; }
    }
    const title = end ? line.slice(0, end.index) : line;
    const key = testKey(title.replace(/ \(retry #\d+\)$/, ""));
    if (!key) continue;
    if (end?.[3]) recovered++;
    const ms = end ? Number(end[1]) * (end[2] === "m" ? 60_000 : end[2] === "s" ? 1000 : 1) : 0;
    results.set(key, { ok: mark !== "✘", ms });
  }
  // A closing count is diagnostic only. It cannot identify a missing test.
  const closing = new Map<string, number>();
  for (const [, n, how = ""] of text.matchAll(/^ {2}(\d+) (passed|failed|flaky|skipped)\b/gm)) if (!closing.has(how)) closing.set(how, Number(n));
  const counted = [...closing.values()].reduce((sum, n) => sum + n, 0);
  return { results, counted, recovered };
}

/** Wraps a job so that the host writes `tests` to a file and the job gets it as its `--test-list`. */
export function withTestList(argv: string[], tests: string[], env: Record<string, string> = {}): string[] {
  const packed = gzipSync(tests.join("\n")).toString("base64");
  const write = 'list=$(mktemp) && printf %s "$1" | base64 -d | gunzip >"$list" && shift && exec "$@" --test-list "$list"';
  return ["sh", "-c", write, "sh", packed, "env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...argv];
}

type Shard = { tests: string[]; name: string };
const ShardRun = v.object({
  shard: v.string(), tests: v.number(), exit: v.number(), ms: v.number(),
  counted: v.optional(v.number()), recovered: v.optional(v.number()), unreported: v.optional(v.number()),
  again: v.optional(v.literal(true)), local: v.optional(v.literal(true)),
  attemptId: v.optional(v.string()), remoteReport: v.optional(RemoteReport),
  remoteExit: v.optional(v.number()), remoteMs: v.optional(v.number()),
});
export type ShardRun = v.InferOutput<typeof ShardRun>;
export const SplitRecord = v.object({
  tests: v.number(), hosts: v.number(), pieces: v.optional(v.number()), shards: v.array(ShardRun),
});

/** A second wave costs another setup per worker. Try it only for large suites
 * with repeated idle time. Revert when that trial fails or takes as long as a
 * typical single wave. A retry is never evidence of useful parallelism. */
export function batchesFor(log: string, repo: string, dir: string, cmd: string, hosts: number): number {
  if (hosts < 2) return 1;
  const baseline: number[] = [];
  let uneven = 0;
  let lastTrial: number | undefined;
  for (const row of newestRows(log, 48 << 20, (line) => line.includes('"split":'))) {
    if (row.repo !== repo || row.cmd !== cmd || row.ms === undefined || !row.cwd || !row.worktree ||
        path.relative(row.worktree, row.cwd) !== dir || row.plan || !v.is(SplitRecord, row.split)) continue;
    const { shards, pieces = hosts, tests, hosts: used } = row.split;
    if (used !== hosts) continue;
    const clean = row.exit === 0 && !row.signal && !shards.some((s) => s.local || s.again || s.exit !== 0);
    if (pieces > hosts) {
      lastTrial ??= clean ? row.ms : Infinity;
      continue;
    }
    if (!clean || shards.length !== hosts) continue;
    if (tests < hosts * 4) return 1;
    const times = shards.map((s) => s.ms).sort((a, b) => a - b);
    const middle = (times[(hosts - 1) >> 1]! + times[hosts >> 1]!) / 2;
    const overhead = Math.max(...shards.map((s) => s.ms - (s.remoteReport?.executionMs ?? s.ms)));
    if (times[hosts - 1]! - middle > Math.max(60_000, middle / 2, 2 * overhead)) uneven++;
    baseline.push(row.ms);
    if (baseline.length === 3) {
      const typical = baseline.sort((a, b) => a - b)[1]!;
      return uneven >= 2 && (lastTrial === undefined || lastTrial < typical) ? 2 : 1;
    }
  }
  return 1;
}

/** An available worker takes the next unstarted piece. The adapter owns the
 * actual box. After a cancellation, drain in-flight children and never refill. */
async function dispatch(count: number, hosts: number, run: (i: number, stopped: () => boolean) => Promise<void>) {
  let next = 0;
  let cancelled = false;
  const stop = () => { cancelled = true; };
  const stopped = () => cancelled;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    await Promise.all(Array.from({ length: Math.min(hosts, count) }, async () => {
      while (!cancelled && next < count) await run(next++, stopped);
    }));
    return cancelled;
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

/** Prints a child's lines under its shard's name; the returned function gives all of them so far. */
function follow({ stdout, stderr }: ChildProcess, name: string): () => string {
  const lines: string[] = [];
  const keep = (line: string) => lines.push(line);
  prefixStream(stdout, process.stdout, name, keep);
  prefixStream(stderr, process.stderr, name, keep);
  return () => lines.join("\n");
}

/**
 * Runs each pack on a host of its own. Tests a host didn't report go out once more, and to this
 * machine when no host takes them. Resolves with exit 0 only when every test was reported and none failed.
 */
export async function runSplit({
  packs, hosts, send, runHere, home, repo,
}: {
  packs: string[][];
  hosts: number;
  send: (shard: Shard) => { child: ChildProcess; done: Promise<RemoteResult> };
  runHere: (shard: Shard) => Promise<{ exit: number; output: string }>;
  home: string;
  repo: string;
}): Promise<{ exit: number; ms: number; shards: ShardRun[]; failed: string[]; missing: string[]; output: string }> {
  const started = performance.now();
  const shards: ShardRun[] = [];
  const durations = durationsOf(home, repo);
  const failed: string[] = [];
  const outputs: string[] = [];
  let exit = 0;

  /** Notes what a shard's output settles; returns the tests it leaves open. */
  const settle = (shard: Shard, output: string, code: number, extra: Partial<ShardRun>, ms: number): string[] => {
    outputs.push(output);
    const { results, counted, recovered } = resultsOf(output);
    for (const [key, { ok, ms: took }] of results) {
      if (ok && took > 0) durations.set(key, Math.round(durations.has(key) ? (durations.get(key)! + took) / 2 : took));
      if (!ok) failed.push(key);
    }
    const open = shard.tests.filter((test) => !results.has(testKey(test) ?? ""));
    shards.push({ shard: shard.name, tests: shard.tests.length, exit: code, ms, ...extra,
      counted, recovered, unreported: open.length });
    // A retry can recover a failed start or a lost host. It cannot erase a
    // suite failure, even if the suite stopped before reporting every test.
    if (!open.length || (code !== NOT_STARTED && code !== 255)) exit ||= code;
    return open;
  };

  const missing: string[] = [];
  const cancelled = await dispatch(packs.length, hosts, async (i, stopped) => {
    const tests = packs[i]!;
    let shard: Shard = { tests, name: `${i + 1}/${packs.length}` };
    for (const again of [false, true]) {
      const { child, done } = send(shard);
      const output = follow(child, shard.name);
      const result = await done;
      const { attemptId, remoteReport } = result;
      const open = settle(shard, output(), result.exit, { attemptId, remoteReport, ...(again && { again }) }, result.ms);
      if (open.length === 0) return;
      if (stopped() || result.signal) return void missing.push(...open);
      shard = { tests: open, name: `${i + 1}b/${packs.length}` };
      if (!again) process.stderr.write(`[proctor] ${open.length} of ${tests.length} tests of ${i + 1}/${packs.length} have no result, so they go to another host\n`);
      else if (result.exit === NOT_STARTED) {
        process.stderr.write(`[proctor] no host takes ${i + 1}/${packs.length}, so its ${open.length} tests run here\n`);
        const at = performance.now();
        const here = await runHere(shard);
        missing.push(...settle(shard, here.output, here.exit, { local: true }, Math.round(performance.now() - at)));
        return;
      }
    }
    missing.push(...shard.tests);
  });

  if (cancelled || failed.length > 0 || missing.length > 0) exit ||= 1;
  writeAtomic(durationsFile(home, repo), `${JSON.stringify(Object.fromEntries(durations))}\n`);
  return { exit, ms: Math.round(performance.now() - started), shards, failed, missing, output: outputs.join("\n") };
}

/** The files a shard ran and how many there were to share out, from the line `bun test --shard` prints. */
function shardFilesOf(output: string, shard: string): { ran: number; of: number } | undefined {
  const match = /^.*\b(\d+\/\d+): running (\d+)\/(\d+) test files\b/m.exec(plain(output));
  return match?.[1] === shard ? { ran: Number(match[2]), of: Number(match[3]) } : undefined;
}

/**
 * Runs a `bun test` script in shards, each here when no host takes it. Bun or the repo
 * shares the files out, so the run passes only when every shard did and their files add up.
 */
export async function runShards({
  hosts, batches, send, runHere,
}: {
  hosts: number;
  batches: number;
  send: (name: string) => { child: ChildProcess; done: Promise<RemoteResult> };
  runHere: (name: string) => Promise<{ exit: number; output: string }>;
}): Promise<{ exit: number; ms: number; files: number; shards: ShardRun[]; problem?: string; output: string }> {
  const started = performance.now();
  const outputs: string[] = [];
  const count = hosts * batches;
  const shards: (ShardRun & { of?: number })[] = [];
  const cancelled = await dispatch(count, hosts, async (i, stopped) => {
    const shard = `${i + 1}/${count}`;
    const at = performance.now();
    const { child, done } = send(shard);
    const printed = follow(child, shard);
    const result = await done;
    let exit = result.exit;
    let output = printed();
    const local = exit === NOT_STARTED && !result.signal && !stopped();
    if (local) {
      process.stderr.write(`[proctor] no host takes ${shard}, so it runs here\n`);
      ({ exit, output } = await runHere(shard));
    }
    outputs[i] = output;
    const files = shardFilesOf(output, shard);
    shards[i] = {
      shard, tests: files?.ran ?? 0, of: files?.of, exit, ms: Math.round(performance.now() - at),
      attemptId: result.attemptId, remoteReport: result.remoteReport,
      ...(local && { local, remoteExit: result.exit, remoteMs: result.ms }),
    };
  });
  const files = shards.reduce((sum, { tests }) => sum + tests, 0);
  const failed = shards.find(({ exit }) => exit !== 0);
  const complete = !cancelled && shards.length === count && shards.every(({ of }) => of === files);
  return {
    exit: failed?.exit ?? (complete ? 0 : 1),
    ms: Math.round(performance.now() - started),
    files,
    shards: shards.map(({ of: _, ...shard }) => shard),
    ...(!failed && !complete && { problem: `the hosts ran ${files} test files between them, not the ${shards.map(({ of }) => of ?? "?").join(", ")} each counted` }),
    output: outputs.join("\n"),
  };
}

const blobName = (shard: string) => `split-${shard.replace("/", "-of-")}.zip`;

/** What makes a shard write its part of the report, for `mergeReports` to join. */
export const reportEnv = (folder: string, shard: string) => ({ PLAYWRIGHT_BLOB_OUTPUT_DIR: folder, PLAYWRIGHT_BLOB_OUTPUT_NAME: blobName(shard) });

/** Drops a split's parts, which the next merge would take for its own, and what a merge unpacked from them. */
export function clearReports(cwd: string, folder: string): void {
  const dir = path.join(cwd, folder);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) if (/^(split-.+\.zip|report(-\d+)?\.jsonl|resources)$/.test(name)) rmSync(path.join(dir, name), { recursive: true, force: true });
}

/** Joins the shards' parts into the report the repo's own config describes, which holds all they did. */
export function mergeReports(cwd: string, folder: string): boolean {
  const config = ["ts", "mts", "js", "mjs"].map((end) => `playwright.config.${end}`).find((name) => existsSync(path.join(cwd, name)));
  const merged = spawnSync(path.join(cwd, "node_modules", ".bin", "playwright"), ["merge-reports", ...(config ? ["--config", config] : []), folder], {
    cwd, stdio: "ignore", env: { ...process.env, PROCTOR_JOB: "1" },
  });
  if (merged.status === 0) clearReports(cwd, folder);
  return merged.status === 0;
}
