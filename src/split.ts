// One Playwright suite over several remote hosts at once. The tests are listed here, packed by
// how long each took last time and sent as one `--test-list` per host. A test counts only once
// its host reported it, so a list that didn't match, a host that dropped out or a run that ended
// early sends its tests again and never passes for them.
import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import * as v from "valibot";

import { forwardedAfter, type SplitScript } from "./command.ts";
import type { Invocation } from "./invocation.ts";
import { packLptShards, prefixStream } from "./playwright.ts";
import { NOT_STARTED, type RemoteResult } from "./remote.ts";
import { readJson, writeAtomic } from "./store.ts";

/** Test time worth a host of its own: below it, starting the servers there costs more than it saves. */
const HOST_MS = 120_000;
/** A test's length until it has run once. */
const UNKNOWN_MS = 5_000;

const Durations = v.record(v.string(), v.number());
const durationsFile = (home: string, repo: string) => path.join(home, "e2e-durations", `${repo}.json`);
export const durationsOf = (home: string, repo: string): Map<string, number> =>
  new Map(Object.entries(readJson(durationsFile(home, repo), Durations) ?? {}));

const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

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
  for (const [, mark = "", rest = "", amount = "", unit = ""] of text.matchAll(/^\s+([✓✘-])\s+\d+ (\[.+?)(?: \(([\d.]+)(ms|s|m)\))?$/gm)) {
    const key = testKey(rest.replace(/ \(retry #\d+\)$/, ""));
    if (key) results.set(key, { ok: mark !== "✘", ms: Number(amount || 0) * ({ ms: 1, s: 1000, m: 60_000 }[unit] ?? 0) });
  }
  // The server's log can land inside a result line; the closing count can't lose one. Only the
  // first closing count is the run's: the job may run some tests again after it.
  const closing = new Map<string, number>();
  for (const [, n, how = ""] of text.matchAll(/^ {2}(\d+) (passed|failed|flaky|skipped)\b/gm)) if (!closing.has(how)) closing.set(how, Number(n));
  const counted = [...closing.values()].reduce((sum, n) => sum + n, 0);
  return { results, counted };
}

/** Wraps a job so that the host writes `tests` to a file and the job gets it as its `--test-list`. */
export function withTestList(argv: string[], tests: string[], env: Record<string, string> = {}): string[] {
  const packed = gzipSync(tests.join("\n")).toString("base64");
  const write = 'list=$(mktemp) && printf %s "$1" | base64 -d | gunzip >"$list" && shift && exec "$@" --test-list "$list"';
  return ["sh", "-c", write, "sh", packed, "env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...argv];
}

type Shard = { tests: string[]; name: string };
export type ShardRun = { shard: string; tests: number; exit: number; ms: number; again?: true; local?: true };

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
  packs, send, runHere, home, repo,
}: {
  packs: string[][];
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
    const { results, counted } = resultsOf(output);
    for (const [key, { ok, ms: took }] of results) {
      if (ok && took > 0) durations.set(key, Math.round(durations.has(key) ? (durations.get(key)! + took) / 2 : took));
      if (!ok) failed.push(key);
    }
    shards.push({ shard: shard.name, tests: shard.tests.length, exit: code, ms, ...extra });
    const open = counted >= shard.tests.length ? [] : shard.tests.filter((test) => !results.has(testKey(test) ?? ""));
    // With every test reported, the job's own exit stands. Otherwise the tests left open decide.
    if (open.length === 0) exit ||= code;
    return open;
  };

  const missing: string[] = [];
  await Promise.all(packs.map(async (tests, i) => {
    let shard: Shard = { tests, name: `${i + 1}/${packs.length}` };
    for (const again of [false, true]) {
      const { child, done } = send(shard);
      const output = follow(child, shard.name);
      const result = await done;
      const open = settle(shard, output(), result.exit, again ? { again } : {}, result.ms);
      if (open.length === 0) return;
      if (result.signal) return void missing.push(...open);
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
  }));

  if (failed.length > 0 || missing.length > 0) exit ||= 1;
  writeAtomic(durationsFile(home, repo), `${JSON.stringify(Object.fromEntries(durations))}\n`);
  return { exit, ms: Math.round(performance.now() - started), shards, failed, missing, output: outputs.join("\n") };
}

/** The files a shard ran and how many there were to share out, from the line `bun test --shard` prints. */
export function shardFilesOf(output: string): { ran: number; of: number } | undefined {
  const match = /^.*\b\d+\/\d+: running (\d+)\/(\d+) test files\b/m.exec(plain(output));
  return match ? { ran: Number(match[1]), of: Number(match[2]) } : undefined;
}

/**
 * Runs a `bun test` script as one shard per host, each here when no host takes it. Bun or the repo
 * shares the files out, so the run passes only when every shard did and their files add up.
 */
export async function runShards({
  hosts, send, runHere,
}: {
  hosts: number;
  send: (name: string) => { child: ChildProcess; done: Promise<RemoteResult> };
  runHere: (name: string) => Promise<{ exit: number; output: string }>;
}): Promise<{ exit: number; ms: number; files: number; shards: ShardRun[]; problem?: string; output: string }> {
  const started = performance.now();
  const outputs: string[] = [];
  const shards = await Promise.all(Array.from({ length: hosts }, async (_, i): Promise<ShardRun & { of?: number }> => {
    const shard = `${i + 1}/${hosts}`;
    const at = performance.now();
    const { child, done } = send(shard);
    const printed = follow(child, shard);
    let { exit, signal } = await done;
    let output = printed();
    const local = exit === NOT_STARTED && !signal;
    if (local) {
      process.stderr.write(`[proctor] no host takes ${shard}, so it runs here\n`);
      ({ exit, output } = await runHere(shard));
    }
    outputs.push(output);
    const files = shardFilesOf(output);
    return { shard, tests: files?.ran ?? 0, exit, ms: Math.round(performance.now() - at), ...(local && { local }), ...(files && { of: files.of }) };
  }));
  const files = shards.reduce((sum, { tests }) => sum + tests, 0);
  const failed = shards.find(({ exit }) => exit !== 0);
  const complete = shards.every(({ of }) => of === files);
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
