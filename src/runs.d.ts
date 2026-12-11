import type { PressureTier } from "./pressure.d.ts";

export type Role = "fg" | "bg";
export type Arm = "clamp" | "none";
export type Lane = "fast" | "heavy";

export interface GitPlace {
  /** The checkout's top folder. */
  worktree: string;
  /** The repository's folder name, shared by all its worktrees. */
  repo: string;
  /** True in a linked worktree (`git worktree add`), false in the main checkout. */
  linked: boolean;
}

/** Where the run log and the registry of running jobs live: `PROCTOR_HOME`, else a fixed per-user cache folder. */
export function proctorHome(env?: NodeJS.ProcessEnv): string;

/** The git checkout `cwd` is in, or undefined outside git. */
export function gitPlace(cwd: string): GitPlace | undefined;

/** `PROCTOR_ROLE` when set; otherwise a linked worktree is background and anything else foreground. */
export function roleOf(place: GitPlace | undefined, env?: NodeJS.ProcessEnv): Role;

/** What a repository says about its own scripts: the `proctor` field of its package.json. */
export interface RepoConfig {
  /** A lane per script name, which wins over the name and the run history. */
  lanes?: Record<string, Lane>;
  /** Services kept running between runs and stopped once idle (see warm.js). */
  warm?: Record<string, import("./warm.d.ts").WarmService>;
}

/** What the lane decision knows beyond the command: the repository's declarations and how long the command usually runs. */
export interface LaneHints {
  lanes?: Record<string, Lane> | undefined;
  /** The middle run time of the command's recent runs in this repository, in ms. */
  typicalMs?: number | undefined;
}

/** The package script `bun|npm|pnpm|yarn run [--filter x] <script>` runs, or undefined. */
export function scriptOf(argv: string[]): string | undefined;

/**
 * Classifies a verification command into `"fast"` (`check`, `lint`, `typecheck`,
 * `oxlint`, `tsrs`, `tsgo`) or `"heavy"` (`test`, `e2e`, `playwright`).
 * `PROCTOR_LANE=fast|heavy` overrides it, then a lane the repository declares for
 * the script. A fast-named command whose recent runs took over a minute is heavy,
 * except a diff-scoped `*:affected` script.
 */
export function laneOf(argv: string[], env?: NodeJS.ProcessEnv, hints?: LaneHints): Lane;

/**
 * Whether the command runs an end-to-end suite: an `e2e` or `e2e:*` package script, or
 * `playwright test`. An `e2e:serve` script only starts the servers, so it is not one.
 */
export function isE2eRun(argv: string[]): boolean;

/** The `proctor` field of the package.json in `dir`, or an empty config. */
export function repoConfigOf(dir: string): RepoConfig;

/** The middle `ms` of the newest `limit` runs of `cmd` in `repo` that ran (not replayed), from the run log's tail; undefined under 3 runs. */
export function typicalMsOf(
  logFile: string,
  args: { repo: string; cmd: string; limit?: number; tailBytes?: number },
): number | undefined;

/** The newest failed run in `worktree` from the run log's tail, and whether its command has passed there since. */
export function lastFailOf(
  logFile: string,
  args: { worktree: string; tailBytes?: number },
): { row: Record<string, any>; passedSince: boolean } | undefined;

/**
 * Whether background jobs started at `date` are clamped. Defaults to `"off"`
 * (no `taskpolicy -c utility` slowdown). `PROCTOR_CLAMP=on|hourly` opts in.
 */
export function armOf(date: Date, env?: NodeJS.ProcessEnv): Arm;

/**
 * The GOMAXPROCS to give a job: a third of the cores (at least 4) for a
 * background job, or undefined to leave it alone (foreground, or already set).
 */
export function goThreadsFor(role: Role, cores: number, env?: NodeJS.ProcessEnv): number | undefined;

/** The command to spawn: only an explicitly clamped background job on macOS runs under `taskpolicy -c utility`. */
export function commandFor(argv: string[], role: Role, arm: Arm, platform?: NodeJS.Platform): string[];

/** How many verification jobs may run at once: the most when the machine is busy (`min`) and when it has room (`max`). */
export interface SlotPolicy {
  min: number;
  max: number;
}

/**
 * `PROCTOR_SLOTS`: off (the default, or 0) runs every job at once; a number
 * caps jobs across the machine at that many; `auto` allows 2, or up to 4 while
 * the machine has room.
 */
export function slotPolicyOf(env?: NodeJS.ProcessEnv): SlotPolicy | undefined;

/** Lane-aware slot policy: fast checks use `PROCTOR_FAST_SLOTS` (auto 2..6 when slots are on) in their own pool. */
export function slotPolicyForLane(lane: Lane, env?: NodeJS.ProcessEnv): SlotPolicy | undefined;

/**
 * How many end-to-end runs may go at once, inside the heavy lane's own cap
 * (`PROCTOR_E2E_SLOTS`: a whole number, default 1; `off` or `0` for no limit of their own).
 * Each run starts its own servers and browsers, and two side by side take about twice as long.
 */
export function e2eSlotsOf(env?: NodeJS.ProcessEnv): number;

/** The cap right now, driven by real XNU `pressureTier` and load average. */
export function slotCountFor(
  policy: SlotPolicy,
  machine: { cores: number; load1: number; memFree?: number | undefined; pressureTier?: PressureTier },
): number;

/** Injects `--parallel=<N>` into a `bun test` invocation unless already specified or `--help` is passed. */
export function injectBunParallel(argv: string[], parallel: number | undefined): string[];
