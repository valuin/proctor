// What a `proctor run` decides before starting a job, and where it records it.
//
// - 2-lane scheduling: fast checks (`check`, `lint`, `typecheck`, `oxlint`,
//   `tsrs`, `tsgo`) get their own slot pool so they never queue behind heavy
//   `test` / `e2e` suites.
// - No `taskpolicy -c utility` slowdown by default (opt-in via `PROCTOR_CLAMP=on`).
// - Real XNU memory pressure (`pressureTier`) drives dynamic slot scaling.
//
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { lenient, type PackageJson, readPackage } from "./command.ts";
import { type Cap, configOf, Lane, Role } from "./config.ts";
import type { PressureTier } from "./pressure.ts";
import { jsonLines } from "./store.ts";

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
}

export type RepoConfig = NonNullable<PackageJson["proctor"]>;

/** What the lane decision knows beyond the command: the repository's declarations and how long the command usually runs. */
export interface LaneHints {
  lanes?: RepoConfig["lanes"];
  /** The middle run time of the command's recent runs in this repository, in ms. */
  typicalMs?: number | undefined;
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

const FAST_BINARIES = new Set(["oxlint", "tsrs", "tsgo", "tsc", "eslint", "biome", "prettier", "knip"]);
const FAST_SCRIPTS = new Set(["check", "lint", "typecheck", "format", "oxlint", "tsrs", "tsgo", "tsc", "knip"]);
const HEAVY_BINARIES = new Set(["playwright", "vitest", "jest"]);

/** Where the run log and the registry of running jobs live: `PROCTOR_HOME`, else a fixed per-user cache folder. */
export function proctorHome(env: NodeJS.ProcessEnv = process.env): string {
  const set = configOf(env).PROCTOR_HOME;
  if (set) return set;
  // A fixed per-user path, never os.tmpdir(): agent sessions can set their own
  // TMPDIR, which would split them into separate logs and registries.
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Caches", "proctor");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor");
}

/** The git checkout `cwd` is in, or undefined outside git. */
export function gitPlace(cwd: string): GitPlace | undefined {
  try {
    const [top, gitDir, commonDir] = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .trim()
      .split("\n");
    return { worktree: top!, repo: path.basename(path.dirname(commonDir!)), linked: gitDir !== commonDir };
  } catch {
    return undefined;
  }
}

/** `PROCTOR_ROLE` when set; otherwise a linked worktree is background and anything else foreground. */
export function roleOf(place: GitPlace | undefined, env: NodeJS.ProcessEnv = process.env): Role {
  return configOf(env).PROCTOR_ROLE ?? (place?.linked ? "bg" : "fg");
}

/** The package script `bun|npm|pnpm|yarn run [--filter x] <script>` runs, or undefined. */
export function scriptOf(argv: string[]): string | undefined {
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  if (!(bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn")) return undefined;
  if (!(sub === "run" || sub === "--filter" || sub === "-F" || sub.startsWith("--filter="))) return undefined;
  let i = sub === "run" ? 2 : 1;
  while (i < argv.length) {
    const a = argv[i] ?? "";
    if (a === "--filter" || a === "-F") {
      i += 2;
      continue;
    }
    if (a.startsWith("--filter=") || (a === "run" && i > 1)) {
      i++;
      continue;
    }
    return a || undefined;
  }
  return undefined;
}

/**
 * Whether the command runs an end-to-end suite: an `e2e` or `e2e:*` package script, or
 * `playwright test`. An `e2e:serve` script only starts the servers, so it is not one.
 */
export function isE2eRun(argv: string[]): boolean {
  const script = scriptOf(argv);
  if (script !== undefined) return (script === "e2e" || script.startsWith("e2e:")) && !script.endsWith(":serve");
  const [bin, ...rest] = argv.map((word) => path.basename(word)).filter((word) => !word.startsWith("-"));
  const tool = bin === "bunx" || bin === "npx" ? rest : bin === "bun" && (rest[0] === "x" || rest[0] === "exec") ? rest.slice(1) : [bin, ...rest];
  return tool[0] === "playwright" && tool[1] === "test";
}

/** A run whose recent middle time is past this is heavy whatever its name says. */
const HEAVY_AFTER_MS = 60_000;

/** The lane a command's name implies. */
function laneByName(argv: string[]): Lane {
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const arg2 = argv[2] ?? "";

  if (FAST_BINARIES.has(bin)) return "fast";
  if (HEAVY_BINARIES.has(bin)) return "heavy";

  if (bin === "npx" || bin === "bunx") {
    let i = 1;
    while (i < argv.length && (argv[i] ?? "").startsWith("-")) i++;
    const target = path.basename(argv[i] ?? "");
    if (FAST_BINARIES.has(target)) return "fast";
    if (HEAVY_BINARIES.has(target)) return "heavy";
  }

  if (bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn") {
    if (sub === "test") return "heavy";
    const scriptArg = scriptOf(argv) ?? "";
    if (FAST_SCRIPTS.has(scriptArg) || scriptArg.startsWith("check:") || scriptArg.startsWith("lint:") || scriptArg.startsWith("typecheck:")) {
      return "fast";
    }
    if (scriptArg === "test" || scriptArg.startsWith("test:") || scriptArg === "e2e" || scriptArg.startsWith("e2e:")) {
      return "heavy";
    }
    if (sub === "x" || sub === "exec") {
      if (FAST_BINARIES.has(arg2)) return "fast";
      if (HEAVY_BINARIES.has(arg2)) return "heavy";
    }
  }
  return "heavy";
}

/**
 * Classifies a verification command into `"fast"` (`check`, `lint`, `typecheck`,
 * `oxlint`, `tsrs`, `tsgo`) or `"heavy"` (`test`, `e2e`, `playwright`).
 * `PROCTOR_LANE=fast|heavy` overrides it, then a lane the repository declares for
 * the script. A fast-named command whose recent runs took over a minute is heavy,
 * except a diff-scoped `*:affected` script.
 */
export function laneOf(argv: string[], env: NodeJS.ProcessEnv = process.env, hints: LaneHints = {}): Lane {
  const set = configOf(env).PROCTOR_LANE;
  if (set) return set;
  const script = scriptOf(argv);
  const declared = script === undefined ? undefined : hints.lanes?.[script];
  if (declared) return declared;
  const byName = laneByName(argv);
  // A diff-scoped `*:affected` script is the fast path by design, however long a
  // large diff once made it run; anything else a fast name hides is heavy once its
  // recent runs say so (a whole-repo `check` that runs the test suite).
  const affected = script !== undefined && /(^|:)affected$/.test(script);
  if (byName === "fast" && !affected && (hints.typicalMs ?? 0) > HEAVY_AFTER_MS) return "heavy";
  return byName;
}

/** The `proctor` field of the package.json in `dir`, or an empty config. */
export const repoConfigOf = (dir: string): RepoConfig => readPackage(dir)?.proctor ?? {};

/** The middle `ms` of the newest `limit` runs of `cmd` in `repo` that ran (not replayed), from the run log's tail; undefined under 3 runs. */
export function typicalMsOf(
  logFile: string,
  { repo, cmd, limit = 20, tailBytes = 4 * 1024 * 1024 }: { repo: string; cmd: string; limit?: number; tailBytes?: number },
): number | undefined {
  const ms: number[] = [];
  // The newest runs count; a replayed or joined pass ran nothing, so it says nothing about cost.
  for (const row of newestRows(logFile, tailBytes, (line) => line.includes(cmd))) {
    if (ms.length >= limit) break;
    if (row.repo !== repo || row.cmd !== cmd || row.cas === "hit" || row.cas === "joined") continue;
    if (typeof row.ms === "number" && row.ms > 0) ms.push(row.ms);
  }
  if (ms.length < 3) return undefined;
  ms.sort((a, b) => a - b);
  return ms[Math.floor(ms.length / 2)];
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
export function injectBunParallel(argv: string[], parallel: number | undefined): string[] {
  if (!parallel || parallel < 1) return argv;
  if (path.basename(argv[0] ?? "") !== "bun" || argv[1] !== "test") return argv;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--parallel" || a.startsWith("--parallel=") || a === "--help" || a === "-h" || a === "--version") {
      return argv;
    }
  }
  return [argv[0]!, argv[1]!, `--parallel=${parallel}`, ...argv.slice(2)];
}
