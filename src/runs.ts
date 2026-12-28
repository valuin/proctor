// What a `proctor run` decides before starting a job, and where it records it.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { envForKey } from "./cas.ts";
import { lenient, type PackageJson, readPackage } from "./command.ts";
import { type Cap, configOf, GateTier, Lane, Role } from "./config.ts";
import { findGitDirs } from "./hash.ts";
import { inFamily, type Invocation, invocationOf, isDiffScoped } from "./invocation.ts";
import type { PressureTier } from "./pressure.ts";
import { jsonLines, readJson, updateJson } from "./store.ts";

// One CLI invocation may emit a remote attempt followed by its local fallback.
export const runId = randomBytes(16).toString("hex");

function identifyBuild() {
  const root = new URL("../", import.meta.url);
  const { version, build } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  if (build) return { version, revision: build.revision, digest: build.digest };
  const hash = createHash("sha256");
  for (const name of readdirSync(new URL("src/", root)).sort()) {
    if (/\.[jt]s$/.test(name)) hash.update(name).update(readFileSync(new URL("src/" + name, root)));
  }
  let revision: string | undefined;
  if (import.meta.url.endsWith(".ts")) {
    try {
      revision = execFileSync("git", ["--git-dir=.git", "rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: "pipe", timeout: 1000 }).trim();
    } catch { /* A standalone copy has no checkout. */ }
  }
  return { version, revision, digest: hash.digest("hex") };
}

// Capture at process start. The checkout or installation can change during a long job.
export function proctorBuild() {
  try { return identifyBuild(); } catch { return undefined; }
}

/** Whether a background job runs under `taskpolicy -c utility`. */
export const Arm = v.picklist(["clamp", "none"]);
export type Arm = v.InferOutput<typeof Arm>;

export interface GitPlace {
  /** The checkout's top folder. */
  worktree: string;
  /** The repository's folder name, shared by all its worktrees. */
  repo: string;
  /** True in a linked worktree (`git worktree add`), false in the main checkout. */
  linked: boolean;
  /** Resolved `.git` dir for this checkout, cached to skip spawning `git rev-parse`. */
  gitDir?: string;
  /** Resolved shared `.git` dir across worktrees. */
  commonDir?: string;
}

type RepoConfig = NonNullable<PackageJson["proctor"]>;

/** What the lane decision knows beyond the command: the repository's declarations and how long the command usually runs. */
interface LaneHints {
  lanes?: RepoConfig["lanes"];
  /** The middle run time of the command's recent runs in this repository, in ms (or a lazy getter). */
  typicalMs?: number | (() => number | undefined) | undefined;
}

export const Routing = v.object({
  mode: v.picklist(["on", "shadow"]), pick: v.picklist(["heavy", "fast", "cache", "remote"]),
  localMs: v.number(), remoteMs: v.number(), localLane: Lane, localWaitMs: v.optional(v.number()),
});
export type Routing = v.InferOutput<typeof Routing>;

const text = v.optional(v.string());
const count = v.optional(v.number());
/** One line of the run log, as its readers use it; other fields pass through. */
export const RunRow = v.looseObject({
  at: text,
  finishedAt: text,
  runId: text,
  attemptId: text,
  repo: text,
  worktree: text,
  cwd: text,
  cmd: text,
  argv: v.optional(v.array(v.string())),
  exit: v.optional(v.nullable(v.number())),
  signal: v.optional(v.nullable(v.string())),
  ms: count,
  waitMs: count,
  queueMs: count,
  prepareMs: count,
  remote: text,
  routing: lenient(Routing),
  tier: lenient(GateTier),
  role: lenient(Role),
  lane: lenient(Lane),
  arm: lenient(Arm),
  cas: text,
  casVerify: text,
  activeBg: count,
  savedMs: count,
  logPath: text,
  rts: v.optional(v.looseObject({ failed: v.optional(v.array(v.string())) })),
});
export type RunRow = v.InferOutput<typeof RunRow>;

/** The run log's rows, oldest first; a line torn by a concurrent append is skipped. */
export function runRows(logFile: string): RunRow[] | undefined {
  try {
    return jsonLines(readFileSync(logFile, "utf8"), RunRow);
  } catch {
    return undefined;
  }
}

/** How many verification jobs may run at once: the most when the machine is busy (`min`) and when it has room (`max`). */
export interface SlotPolicy {
  min: number;
  max: number;
}

/** The git checkout `cwd` is in, or undefined outside git. Resolves `.git` directly in ~0.05 ms without spawning `git`. */
export function gitPlace(cwd: string): GitPlace | undefined {
  if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE) {
    const dirs = findGitDirs(cwd);
    if (!dirs) return undefined;
    return {
      worktree: dirs.worktree,
      repo: path.basename(path.dirname(dirs.commonDir)),
      linked: dirs.gitDir !== dirs.commonDir,
      gitDir: dirs.gitDir,
      commonDir: dirs.commonDir,
    };
  }
  try {
    const [top, gitDir, commonDir] = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .trim()
      .split("\n");
    return { worktree: top!, repo: path.basename(path.dirname(commonDir!)), linked: gitDir !== commonDir, gitDir, commonDir };
  } catch {
    return undefined;
  }
}

/** `PROCTOR_ROLE` when set; otherwise a linked worktree is background and anything else foreground. */
export function roleOf(place: GitPlace | undefined, env: NodeJS.ProcessEnv = process.env): Role {
  return configOf(env).PROCTOR_ROLE ?? (place?.linked ? "bg" : "fg");
}

/** A run whose recent middle time is past this is heavy whatever its name says. */
const HEAVY_AFTER_MS = 60_000;

/**
 * Classifies a verification command as `"fast"` or `"heavy"` (names: invocation.ts).
 * `PROCTOR_LANE=fast|heavy` overrides it, then a lane the repository declares for
 * the script. A fast-named command whose recent runs took over a minute is heavy,
 * except a diff-scoped `*:affected` script.
 */
export function laneOf(inv: Invocation, env: NodeJS.ProcessEnv = process.env, hints: LaneHints = {}): Lane {
  const set = configOf(env).PROCTOR_LANE;
  if (set) return set;
  const script = inv.script?.name;
  const declared = script === undefined ? undefined : hints.lanes?.[script];
  if (declared) return declared;
  const byName = inv.namedLane;
  // A diff-scoped `*:affected` script is the fast path by design, however long a
  // large diff once made it run; anything else a fast name hides is heavy once its
  // recent runs say so (a whole-repo `check` that runs the test suite).
  if (byName === "fast" && !isDiffScoped(inv)) {
    const typical = typeof hints.typicalMs === "function" ? hints.typicalMs() : hints.typicalMs;
    if ((typical ?? 0) > HEAVY_AFTER_MS) return "heavy";
  }
  return byName;
}

/** A heavy command whose recent middle time is at most this waits in the fast lane. */
const SHORT_RUN_MS = 15_000;

/**
 * The lane a whole command waits in. A heavy one that has been running for seconds takes a fast slot, so it doesn't
 * queue behind a suite for longer than it runs. It is still a heavy command in every other way (`laneOf`). A browser
 * run keeps its lane, as does a diff-scoped `*:affected` script, whose last runs say nothing about the next diff.
 */
export function admissionLaneOf(inv: Invocation, lane: Lane, typicalMs: () => number | undefined): Lane {
  if (lane !== "heavy" || inv.e2e || isDiffScoped(inv)) return lane;
  return (typicalMs() ?? Infinity) <= SHORT_RUN_MS ? "fast" : lane;
}

/** The `proctor` field of the package.json in `dir`, or an empty config. */
export const repoConfigOf = (dir: string): RepoConfig => readPackage(dir)?.proctor ?? {};

/**
 * Only the timing report destination varies between repeats. Keep every test
 * argument and the package directory separate, even across linked checkouts.
 * The NUL prefix cannot collide with a command line.
 */
export function timedTestHistory(argv: string[], dir: string, lanes: RepoConfig["lanes"], env: NodeJS.ProcessEnv = process.env) {
  if (argv[0] !== "/usr/bin/time" || argv[1] !== "-l" || argv[2] !== "-o" || !argv[3] || argv[4] !== "bun") return;
  const config = configOf(env);
  if (!config.PROCTOR_BACKFILL || !slotPolicyForLane("heavy", env)) return;
  const fast = slotPolicyForLane("fast", env);
  if (!fast || fast.min === fast.max) return;
  const inner = invocationOf(argv.slice(4));
  if (inner.sub !== "test" && !timedTestScript(inner, lanes)) return;
  // A suite can select a different workload through the environment.
  // Match the pass cache's exclusions and never write environment values.
  // Fingerprinting process.env can cost more than taking a free slot.
  // Defer it until a vacancy is ruled out, or until recording the result.
  let key: string | undefined;
  return () => key ??= "\0backfill" + createHash("sha256")
    .update(JSON.stringify([dir, ...inner.argv])).update("\0").update(envForKey(env)).digest("hex");
}

function timedTestScript(inv: Invocation, lanes: RepoConfig["lanes"]) {
  const name = inv.script?.name;
  return inv.sub === "run" && name && inFamily(name, "test") && !lanes?.[name] && !isDiffScoped(inv)
    && !name.split(":").some((part) => part === "e2e" || part === "playwright");
}

export type Demand = { cores: number; rssMb: number };

/** A formatter with a short, explicit file list has a useful bound even on its
 * first run. Never infer that a directory, glob or package download is small. */
export function formatDemand(argv: string[], cwd: string): Demand | undefined {
  if (argv[0] !== "bunx" || argv[1] !== "oxfmt" || (argv[2] !== "--check" && argv[2] !== "--write")) return;
  if (argv.length < 4 || argv.length > 7) return;
  let bytes = 0;
  try {
    if (!statSync(path.join(cwd, "node_modules/.bin/oxfmt")).isFile()) return;
    for (const file of argv.slice(3)) {
      if (!/^[\w./][\w./-]*\.(?:[cm]?[jt]sx?|json|md|css)$/.test(file)) return;
      const stat = lstatSync(path.resolve(cwd, file));
      if (!stat.isFile()) return;
      bytes += stat.size;
    }
  } catch { return; }
  if (bytes <= 256 * 1024) return { cores: Math.max(2, argv.length - 3), rssMb: 256 };
}

/** Outside Git there is no repository duration index. Match only direct
 * scripts and invalidate the sample when the script, arguments or env change. */
export function scriptHistory(argv: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const [runner, file] = argv;
  if (!file || file.startsWith("-") || /e2e|playwright/i.test(file)) return;
  if (!(runner === "python3" && file.endsWith(".py")) &&
      !((runner === "bun" || runner === "node") && /\.[cm]?[jt]s$/.test(file))) return;
  let key: string | undefined;
  return () => {
    if (key) return key;
    try {
      const stat = lstatSync(path.resolve(cwd, file));
      if (!stat.isFile()) return;
      key = createHash("sha256").update(JSON.stringify([cwd, argv, env.PATH, stat.ino, stat.ctimeMs, stat.size]))
        .update("\0").update(envForKey(env)).digest("hex");
      return key;
    } catch { return; }
  };
}

/** Reuse actual local observations only on contention. Tree samples are
 * estimates, so reserve twice the highest observed cost with a minimum floor. */
export function scriptDemand(logFile: string, key: string): Demand | undefined {
  let cores = 1, rssMb = 256, samples = 0;
  const now = Date.now();
  for (const row of newestRows(logFile, 256 * 1024, (line) => line.includes(key))) {
    if (row.scriptKey !== key) continue;
    const age = now - Date.parse(row.at ?? "");
    if (row.exit !== 0 || row.signal || !(age >= 0 && age <= 3_600_000) ||
        !row.ms || row.ms < 200 || row.ms > 5_000 ||
        typeof row.avgCores !== "number" || row.avgCores < 0 || row.avgCores > 1 ||
        typeof row.peakRssMb !== "number" || row.peakRssMb <= 0 || row.peakRssMb > 512) return;
    cores = Math.max(cores, Math.ceil(row.avgCores * 2));
    rssMb = Math.max(rssMb, row.peakRssMb * 2);
    if (++samples === 2) return { cores, rssMb };
  }
}

const CmdMedians = v.record(v.string(), v.array(v.number()));
const MAX_MEDIAN_KEYS = 256;
const MEDIAN_WINDOW = 20;
const mediansFileOf = (logFile: string) => path.join(path.dirname(logFile), "cmd-medians.json");

/** The one-second tree sampler can miss an entire parallel job. Read just
 * the CPU and RSS header from this invocation's macOS time report. */
export function lightTimedRun(file: string, since: number, usage: { avgCores?: number | undefined; peakRssMb?: number | undefined }) {
  if ((usage.avgCores ?? 0) > 1 || (usage.peakRssMb ?? 0) > 1024) return false;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.mtimeMs < since) return false;
      const buf = Buffer.alloc(256);
      const header = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
      const match = /^\s*(\d+\.\d+) real\s+(\d+\.\d+) user\s+(\d+\.\d+) sys\s+(\d+) +maximum resident set size\s/.exec(header);
      if (!match) return false;
      const [, real, user, sys, rss] = match;
      return Number(real) > 0 && Number(user) + Number(sys) <= Number(real) && Number(rss) > 0 && Number(rss) <= 1024 ** 3;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export type TimedSample = { key: string; light: boolean };

type Site = "local" | "remote";
type Command = { repo: string; cmd: string; dir?: string; tier?: GateTier };

// A package path is shared across linked checkouts. The site prefix deliberately
// misses old entries that blended network/setup time into local admission.
const durationKey = ({ repo, cmd, dir = "", tier = "inner" }: Command, site: Site) => `${site}\0${repo}\0${dir}\0${tier}\0${cmd}`;

export function durationSample(row: RunRow) {
  if (!row.repo || !row.cmd || !row.ms || row.ms < 0 || row.signal || row.exit !== 0 || row.casVerify === "mismatch" ||
      row.cas === "hit" || row.cas === "joined" || row.cas === "partial" || row.cas === "skip" ||
      row.fallback || row.remoteFallback || row.split || row.remote === "hybrid" || row.rts || row.vitest || row.compound) return;
  const dir = row.cwd && row.worktree ? path.relative(row.worktree, row.cwd) : "";
  const key = durationKey({ repo: row.repo, cmd: row.cmd, dir, tier: row.tier }, row.remote ? "remote" : "local");
  const setup = row.remote ? row.prepareMs ?? 0 : row.queueMs === undefined ? 0 : (row.waitMs ?? 0) - row.queueMs;
  return { key, ms: row.ms + Math.max(0, setup) };
}

type Medians = v.InferOutput<typeof CmdMedians>;

// A seed and a simultaneous completion must not overwrite each other's keys.
function editMedians(file: string, change: (entries: Medians) => void) {
  try {
    updateJson(file, CmdMedians, (entries = {}) => {
      change(entries);
      const keys = Object.keys(entries);
      for (let i = 0; i < keys.length - MAX_MEDIAN_KEYS; i++) delete entries[keys[i]!];
      return entries;
    });
  } catch {
    // The rolling index is optional. The run log is authoritative.
  }
}

export function recordCmdDuration(logFile: string, row: RunRow, timed?: TimedSample): void {
  const sample = durationSample(row);
  if (!sample && !timed) return;
  editMedians(mediansFileOf(logFile), (entries) => {
    const timedKey = timed && `${row.repo}\0${timed.key}`;
    // A failed or expensive timed job disqualifies borrowing a slot.
    if (timedKey && (!sample || !timed.light)) delete entries[timedKey];
    if (!sample) return;
    for (const key of timedKey && timed.light ? [sample.key, timedKey] : [sample.key]) {
      const list = entries[key] ?? [];
      list.push(Math.round(sample.ms));
      entries[key] = list.slice(-MEDIAN_WINDOW);
    }
  });
}

/** Borrowing is optional. A cold index or even one long run keeps the heavy lane. */
export function shortTimedTest(logFile: string, repo: string, key: string): boolean {
  if (!existsSync(logFile)) return false;
  const samples = readJson(mediansFileOf(logFile), CmdMedians)?.[`${repo}\0${key}`];
  return Boolean(samples && samples.length >= 3 && samples.every((ms) => ms > 0 && ms <= SHORT_RUN_MS));
}

/** Ordinary classification looks back 4 MiB. Only an overflow decision pays
 * for deeper history, in one pass for both sites. No history means no switch. */
export function commandTimes(logFile: string, command: Command, overflow = false): Partial<Record<Site, number>> {
  if (!existsSync(logFile)) return {};
  const file = mediansFileOf(logFile);
  const index = readJson(file, CmdMedians) ?? {};
  const local = durationKey(command, "local");
  const remote = durationKey(command, "remote");
  const pending = new Map<string, number[]>();
  for (const key of overflow ? [local, remote] : [local]) {
    if ((index[key]?.length ?? 0) < 3) pending.set(key, []);
  }
  if (pending.size) {
    const needle = JSON.stringify(command.cmd);
    const repo = JSON.stringify(command.repo);
    const limit = (overflow ? 48 : 4) << 20;
    for (const row of newestRows(logFile, limit, (line) => line.includes(repo) && line.includes(needle))) {
      const sample = durationSample(row);
      if (!sample) continue;
      const list = pending.get(sample.key);
      if (list && list.length < MEDIAN_WINDOW) list.push(sample.ms);
      if ([...pending.values()].every((v) => v.length === MEDIAN_WINDOW)) break;
    }
    if ([...pending.values()].some((v) => v.length)) {
      editMedians(file, (entries) => {
        for (const [key, samples] of pending) {
          if (samples.length > (entries[key]?.length ?? 0)) entries[key] = samples.slice().reverse();
        }
      });
    }
  }
  const median = (key: string) => {
    const list = pending.get(key) ?? index[key];
    if (!list || list.length < 3) return;
    const sorted = [...list].sort((a, b) => a - b);
    return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
  };
  return { local: median(local), remote: median(remote) };
}

/**
 * The newest failed run in `worktree` from the run log's tail, and whether the
 * same command in the same folder has passed since.
 */
export function lastFailOf(
  logFile: string,
  { worktree }: { worktree: string },
): { row: RunRow; passedSince: boolean } | undefined {
  const passedSince = new Set<string>();
  for (const row of newestRows(logFile, 8 * 1024 * 1024, (line) => line.includes(worktree))) {
    if (row.worktree !== worktree) continue;
    const at = `${row.cwd}\0${row.cmd}`;
    if (row.exit === 0) passedSince.add(at);
    else return { row, passedSince: passedSince.has(at) };
  }
  return undefined;
}

/** Read backwards in blocks. Sparse split history can reach further back without
 * allocating the whole run log or decoding unrelated runs. */
export function* newestRows(logFile: string, tailBytes: number, keep: (line: string) => boolean): Generator<RunRow> {
  try {
    const fd = openSync(logFile, "r");
    try {
      let end = fstatSync(fd).size;
      const start = Math.max(0, end - tailBytes);
      let carry = Buffer.alloc(0);
      while (end > start) {
        const size = Math.min(end - start, 1 << 20);
        const buf = Buffer.alloc(size);
        end -= size;
        if (readSync(fd, buf, 0, size, end) !== size) return;
        const block = carry.length ? Buffer.concat([buf, carry]) : buf;
        const cut = end === 0 ? 0 : block.indexOf(10) + 1;
        if (!cut && end > 0) {
          carry = block;
          continue;
        }
        carry = block.subarray(0, cut);
        yield* jsonLines(block.toString("utf8", cut), RunRow, keep).reverse();
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}

/**
 * Whether background jobs started at `date` are clamped. Defaults to `"off"`
 * (no `taskpolicy -c utility` slowdown). `PROCTOR_CLAMP=on|hourly` opts in.
 */
export function armOf(date: Date, env: NodeJS.ProcessEnv = process.env): Arm {
  // Off by default: `taskpolicy -c utility` starved active verification runs.
  const mode = configOf(env).PROCTOR_CLAMP;
  if (mode !== "hourly") return mode === "on" ? "clamp" : "none";
  const hour = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}T${date.getHours()}`;
  const byte = createHash("sha256").update(`proctor:${hour}`).digest()[0] ?? 0;
  return byte & 1 ? "clamp" : "none";
}

/**
 * The GOMAXPROCS to give a job: a third of the cores (at least 4) for a
 * background job, or undefined to leave it alone (foreground, or already set).
 */
export function goThreadsFor(role: Role, cores: number, env: NodeJS.ProcessEnv = process.env): number | undefined {
  // Go checkers (tsc 7, tsgolint, effect-tsgo) each start one thread per core,
  // so `bun run --filter '*' typecheck` runs 4 x 18 threads at once. A third of
  // the cores keeps a background job from crowding out everything else.
  if (role !== "bg" || env.GOMAXPROCS) return undefined;
  return Math.max(4, Math.floor(cores / 3));
}

/** The command to spawn: only an explicitly clamped background job on macOS runs under `taskpolicy -c utility`. */
export function commandFor(argv: string[], role: Role, arm: Arm, platform: NodeJS.Platform = process.platform): string[] {
  if (role === "bg" && arm === "clamp" && platform === "darwin") {
    return ["taskpolicy", "-c", "utility", ...argv];
  }
  return argv;
}

/** The bounds a cap gives: none for 0, `auto`'s range, or exactly n. */
const policyOf = (cap: Cap, auto: SlotPolicy): SlotPolicy | undefined =>
  cap === "auto" ? { ...auto } : cap === 0 ? undefined : { min: cap, max: cap };

/**
 * The slot policy for a lane. `PROCTOR_SLOTS`: off (the default, or 0) runs every job at
 * once; a number caps jobs across the machine at that many; `auto` allows 2, or up to 4
 * while the machine has room. `PROCTOR_HEAVY_SLOTS` overrides it for heavy jobs. Fast
 * checks have their own pool, `PROCTOR_FAST_SLOTS`, which is auto 2..6 when slots are on.
 */
export function slotPolicyForLane(lane: Lane, env: NodeJS.ProcessEnv = process.env): SlotPolicy | undefined {
  const config = configOf(env);
  if (lane === "heavy") return policyOf(config.PROCTOR_HEAVY_SLOTS ?? config.PROCTOR_SLOTS, { min: 2, max: 4 });
  return policyOf(config.PROCTOR_FAST_SLOTS ?? (config.PROCTOR_SLOTS === 0 ? 0 : "auto"), { min: 2, max: 6 });
}

export const hasCpuRoom = (cores: number, load1: number) => load1 < cores * 0.65;

/** The cap right now, driven by real XNU `pressureTier` and load average. */
export function slotCountFor(
  policy: SlotPolicy,
  machine: { cores: number; load1: number; pressureTier: PressureTier },
): number {
  if (policy.min === policy.max) return policy.min;
  const tier = machine.pressureTier;
  if (tier === "critical") return 1;
  if (tier === "warn") return policy.min;
  if (tier === "elevated") {
    return hasCpuRoom(machine.cores, machine.load1)
      ? Math.max(policy.min, Math.min(policy.max, Math.ceil((policy.min + policy.max) / 2)))
      : policy.min;
  }
  return hasCpuRoom(machine.cores, machine.load1) ? policy.max : policy.min;
}

/** Injects `--parallel=<N>` into a `bun test` invocation unless already specified or `--help` is passed. */
export function injectBunParallel({ argv, tool, sub }: Invocation, parallel: number | undefined): string[] {
  if (!parallel || parallel < 1) return argv;
  if (tool !== "bun" || sub !== "test") return argv;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--parallel" || a.startsWith("--parallel=") || a === "--help" || a === "-h" || a === "--version") {
      return argv;
    }
  }
  return [argv[0]!, argv[1]!, `--parallel=${parallel}`, ...argv.slice(2)];
}
