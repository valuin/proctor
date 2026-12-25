// What a `proctor run` decides before starting a job, and where it records it.
//
// - 2-lane scheduling: fast checks (`check`, `lint`, `typecheck`, `oxlint`,
//   `tsrs`, `tsgo`) get their own slot pool so they never queue behind heavy
//   `test` / `e2e` suites.
// - No `taskpolicy -c utility` slowdown by default (opt-in via `PROCTOR_CLAMP=on`).
// - Real XNU memory pressure (`pressureTier`) drives dynamic slot scaling.
//
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { lenient, type PackageJson, readPackage } from "./command.ts";
import { type Cap, configOf, Lane, Role } from "./config.ts";
import { findGitDirs } from "./hash.ts";
import { type Invocation, isDiffScoped } from "./invocation.ts";
import type { PressureTier } from "./pressure.ts";
import { jsonLines, readJson, writeAtomic } from "./store.ts";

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

export type RepoConfig = NonNullable<PackageJson["proctor"]>;

/** What the lane decision knows beyond the command: the repository's declarations and how long the command usually runs. */
export interface LaneHints {
  lanes?: RepoConfig["lanes"];
  /** The middle run time of the command's recent runs in this repository, in ms (or a lazy getter). */
  typicalMs?: number | (() => number | undefined) | undefined;
}

const text = v.optional(v.string());
const count = v.optional(v.number());
/** One line of the run log, as its readers use it; other fields pass through. */
export const RunRow = v.looseObject({
  at: text,
  repo: text,
  worktree: text,
  cwd: text,
  cmd: text,
  argv: v.optional(v.array(v.string())),
  exit: v.optional(v.nullable(v.number())),
  signal: v.optional(v.nullable(v.string())),
  ms: count,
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

/** Where the run log and the registry of running jobs live: `PROCTOR_HOME`, else a fixed per-user cache folder. */
export function proctorHome(env: NodeJS.ProcessEnv = process.env): string {
  const set = configOf(env).PROCTOR_HOME;
  if (set) return set;
  // A fixed per-user path, never os.tmpdir(): agent sessions can set their own
  // TMPDIR, which would split them into separate logs and registries.
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Caches", "proctor");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor");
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
 * Classifies a verification command into `"fast"` (`check`, `lint`, `typecheck`,
 * `oxlint`, `tsrs`, `tsgo`) or `"heavy"` (`test`, `e2e`, `playwright`).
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

const CmdMedians = v.record(v.string(), v.array(v.number()));
const MAX_MEDIAN_KEYS = 256;
const MEDIAN_WINDOW = 20;
const mediansFileOf = (logFile: string) => path.join(path.dirname(logFile), "cmd-medians.json");

/**
 * Updates the O(1) rolling duration index beside `runs.jsonl` so `typicalMsOf` does not
 * scan 4 MiB of JSONL on every fast-lane run.
 */
export function recordCmdDuration(logFile: string, { repo, cmd, ms }: { repo: string; cmd: string; ms: number }): void {
  if (!repo || !cmd || !Number.isFinite(ms) || ms <= 0) return;
  const file = mediansFileOf(logFile);
  try {
    const cur = readJson(file, CmdMedians) ?? {};
    const key = `${repo}\0${cmd}`;
    const list = cur[key] ?? [];
    list.push(Math.round(ms));
    if (list.length > MEDIAN_WINDOW) list.splice(0, list.length - MEDIAN_WINDOW);
    cur[key] = list;
    const keys = Object.keys(cur);
    if (keys.length > MAX_MEDIAN_KEYS) delete cur[keys[0]!];
    writeAtomic(file, JSON.stringify(cur));
  } catch {
    // Best-effort index update.
  }
}

/** The middle `ms` of the newest `limit` runs of `cmd` in `repo` that ran (not replayed), from the run log's tail; undefined under 3 runs. */
export function typicalMsOf(
  logFile: string,
  { repo, cmd, limit = 20, tailBytes = 4 * 1024 * 1024 }: { repo: string; cmd: string; limit?: number; tailBytes?: number },
): number | undefined {
  const mFile = mediansFileOf(logFile);
  const key = `${repo}\0${cmd}`;
  const medianOf = (vals: number[]): number | undefined => {
    if (vals.length < 3) return undefined;
    const sorted = [...vals].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  // Every run that adds a duration is recorded here as it is logged. A replayed pass is logged and adds none, so an
  // index older than the log is still whole: only a command it holds too few runs of needs the log.
  const index = limit === MEDIAN_WINDOW && existsSync(logFile) ? (readJson(mFile, CmdMedians) ?? {}) : undefined;
  const known = index && Object.hasOwn(index, key) ? medianOf(index[key]!) : undefined;
  if (known !== undefined) return known;
  const ms: number[] = [];
  // The newest runs count; a replayed or joined pass ran nothing, so it says nothing about cost.
  for (const row of newestRows(logFile, tailBytes, (line) => line.includes(cmd))) {
    if (ms.length >= limit) break;
    if (row.repo !== repo || row.cmd !== cmd || row.cas === "hit" || row.cas === "joined") continue;
    if (typeof row.ms === "number" && row.ms > 0) ms.push(row.ms);
  }
  if (index && ms.length) {
    try {
      index[key] = [...ms].reverse();
      const keys = Object.keys(index);
      if (keys.length > MAX_MEDIAN_KEYS) delete index[keys[0]!];
      writeAtomic(mFile, JSON.stringify(index));
    } catch {
      // Best-effort seed.
    }
  }
  return medianOf(ms);
}

/**
 * The newest failed run in `worktree` from the run log's tail, and whether the
 * same command in the same folder has passed since.
 */
export function lastFailOf(
  logFile: string,
  { worktree, tailBytes = 8 * 1024 * 1024 }: { worktree: string; tailBytes?: number },
): { row: RunRow; passedSince: boolean } | undefined {
  const passedSince = new Set<string>();
  for (const row of newestRows(logFile, tailBytes, (line) => line.includes(worktree))) {
    if (row.worktree !== worktree) continue;
    const at = `${row.cwd}\0${row.cmd}`;
    if (row.exit === 0) passedSince.add(at);
    else return { row, passedSince: passedSince.has(at) };
  }
  return undefined;
}

/**
 * Run-log rows from newest to oldest, read from the last `tailBytes` of the file.
 * `keep` skips lines before they are parsed.
 */
function* newestRows(logFile: string, tailBytes: number, keep: (line: string) => boolean): Generator<RunRow> {
  let text: string;
  try {
    const size = statSync(logFile).size;
    const fd = openSync(logFile, "r");
    try {
      const length = Math.min(size, tailBytes);
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
  // The first line of the tail is usually cut, and is skipped with any other torn line.
  yield* jsonLines(text, RunRow, keep).reverse();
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
  // Foreground jobs are never clamped. Background jobs only clamp when explicitly
  // opted into `arm === "clamp"` on macOS.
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

/** The cap right now, driven by real XNU `pressureTier` and load average. */
export function slotCountFor(
  policy: SlotPolicy,
  machine: { cores: number; load1: number; memFree?: number | undefined; pressureTier?: PressureTier },
): number {
  if (policy.min === policy.max) return policy.min;
  const tier = machine.pressureTier;
  if (tier) {
    if (tier === "critical") return 1;
    if (tier === "warn") return policy.min;
    if (tier === "elevated") {
      return machine.load1 < machine.cores * 0.65
        ? Math.max(policy.min, Math.min(policy.max, Math.ceil((policy.min + policy.max) / 2)))
        : policy.min;
    }
    return machine.load1 < machine.cores * 0.65 ? policy.max : policy.min;
  }
  // Legacy fallback when no XNU pressureTier is provided.
  const room = machine.load1 < machine.cores / 2 && (machine.memFree ?? 100) >= 30;
  return room ? policy.max : policy.min;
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
