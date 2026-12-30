// Every PROCTOR_* setting proctor reads, its default and the values it takes, in one
// schema. The CLI reads them through `configOf(env)`; the preload and plain JS read `process.env`.
import { homedir } from "node:os";
import path from "node:path";

import * as v from "valibot";

/** Which scheduling pool a job runs in. */
export const Lane = v.picklist(["fast", "heavy"], "fast or heavy");
export type Lane = v.InferOutput<typeof Lane>;

/** Foreground (the main checkout) or background (a linked worktree, usually an agent). */
export const Role = v.picklist(["fg", "bg"], "fg or bg");
export type Role = v.InferOutput<typeof Role>;

/** `gate` runs (e2e, land, playwright) never replay a cached pass made by an `inner` run. */
export const GateTier = v.picklist(["inner", "gate"], "inner or gate");
export type GateTier = v.InferOutput<typeof GateTier>;

export const CasMode = v.picklist(["on", "off", "shadow", "force"], "on, off, shadow or force");
export type CasMode = v.InferOutput<typeof CasMode>;

const QosMode = v.picklist(["inherit", "ac", "normal"], "inherit, ac or normal");

const ClampMode = v.picklist(["on", "off", "hourly"], "on, off or hourly");

const SWITCH = ["on", "off", "1", "0"] as const;
const toSwitch = (s: (typeof SWITCH)[number]): boolean => s === "on" || s === "1";

const Switch = v.pipe(v.picklist(SWITCH, "on, off, 1 or 0"), v.transform(toSwitch));

/** on, off or auto; auto leaves the choice to proctor. */
const Tristate = v.pipe(
  v.picklist([...SWITCH, "auto"], "auto, on, off, 1 or 0"),
  v.transform((s): boolean | "auto" => (s === "auto" ? s : toSwitch(s))),
);

/** At most 15 digits, so every value is a safe integer. */
const WholeNumber = v.pipe(v.string(), v.regex(/^\d{1,15}$/, "a whole number"), v.transform(Number));

/** A whole number, or 0 (also `off`) for no limit. */
const Limit = v.pipe(
  v.string(),
  v.regex(/^(off|\d{1,15})$/, "off or a whole number"),
  v.transform((s) => (s === "off" ? 0 : Number(s))),
);

/** A cap on jobs at once: 0 (also `off`) for no cap, a whole number, or `auto` for proctor to pick. */
const Cap = v.pipe(
  v.string(),
  v.regex(/^(off|auto|\d{1,15})$/, "off, auto or a whole number"),
  v.transform((s): number | "auto" => (s === "auto" ? s : s === "off" ? 0 : Number(s))),
);
export type Cap = v.InferOutput<typeof Cap>;

const CommaList = v.pipe(
  v.string(),
  v.transform((s) => s.split(",").map((item) => item.trim())),
);

const Env = v.object({
  // Where things live.
  PROCTOR_HOME: v.optional(v.string()),
  /** Optional per-gate JSONL timing record. Never includes the command or environment. */
  PROCTOR_RECEIPT: v.optional(v.string()),
  PROCTOR_CAS_DIR: v.optional(v.string()),

  // How a job is classified.
  PROCTOR_LANE: v.optional(Lane),
  PROCTOR_ROLE: v.optional(Role),
  PROCTOR_TIER: v.optional(GateTier),
  PROCTOR_CLAMP: v.optional(ClampMode, "off"),
  /** Put a job that another program moved to macOS background priority back at normal: never, on mains power, or always. */
  PROCTOR_QOS: v.optional(QosMode, "inherit"),
  /** Ask a repo's planner (`proctor.plan`) what a run would do before it starts. */
  PROCTOR_PLAN: v.optional(Switch, "on"),

  // Slots: how many jobs run at once.
  PROCTOR_SLOTS: v.optional(Cap, "off"),
  PROCTOR_FAST_SLOTS: v.optional(Cap),
  PROCTOR_HEAVY_SLOTS: v.optional(Cap),
  /** Allow one predicted short job to use spare capacity under automatic scheduling. */
  PROCTOR_BACKFILL: v.optional(Switch, "on"),
  /** End-to-end runs at once, inside the heavy lane's cap; each starts its own servers and browsers. */
  PROCTOR_E2E_SLOTS: v.optional(Limit, "1"),
  /** `bun test --parallel` workers per job; auto splits a budget from cores, memory and pressure. */
  PROCTOR_PARALLEL: v.optional(Cap, "auto"),

  // The pass cache and per-file test selection.
  PROCTOR_CAS: v.optional(CasMode, "on"),
  /** Rerun one cache hit in every N instead of replaying it, and log whether the real run agreed; 0 never reruns. */
  PROCTOR_CAS_VERIFY: v.optional(WholeNumber, "10"),
  PROCTOR_CAS_QUIET: v.optional(Switch, "off"),
  PROCTOR_RTS: v.optional(Switch, "on"),
  /** Run previously-failed RTS test files first and stop early on inner-loop runs if they still fail. */
  PROCTOR_FAIL_FAST: v.optional(Switch, "on"),
  /** Hash purely-imported TS modules by transpiled JS so type/comment/format edits hit early cutoff. */
  PROCTOR_SEMANTIC_RTS: v.optional(Switch, "on"),
  /**
   * Split one slow bun test file (>= ms) across parallel workers on inner-loop runs. Off by default: each worker
   * skips the other tests, so a test that relies on an earlier one in its file can fail or pass wrongly.
   */
  PROCTOR_SHARD_MIN_MS: v.optional(Limit, "0"),
  /** Keep a warm persistent `createVitest` daemon per worktree/package for inner-loop Vitest runs. */
  PROCTOR_VITEST_DAEMON: v.optional(Switch, "on"),
  /** Decompose pure read-only `&&` check scripts to run independent steps in parallel with per-step CAS. */
  PROCTOR_COMPOUND: v.optional(Switch, "on"),
  /** Playwright inner-loop fail-fast cap (0/off disables); never applied to `--tier gate`. */
  PROCTOR_E2E_MAX_FAILURES: v.optional(Limit, "2"),
  /** Order previously failing Playwright specs first, `--tier gate` runs included. */
  PROCTOR_E2E_FAIL_FIRST: v.optional(Switch, "on"),
  /** Skip/narrow Playwright specs via traced bundle/source manifests on inner-loop runs. */
  PROCTOR_E2E_RTS: v.optional(Switch, "on"),
  /** Capture a job's output even when no verdict will be saved. */
  PROCTOR_TEE: v.optional(Switch, "off"),

  // Services and cleanup.
  PROCTOR_WARM: v.optional(Switch, "on"),
  PROCTOR_SWEEP: v.optional(Switch, "on"),
  PROCTOR_SWEEP_MAX_AGE_MIN: v.optional(WholeNumber, "120"),
  PROCTOR_PGLITE_SNAP: v.optional(Tristate, "auto"),
  PROCTOR_PGLITE_GC: v.optional(Switch, "on"),

  // The remote lane, and the remote-git program it usually runs.
  PROCTOR_REMOTE: v.optional(v.string()),
  /** Use timing history for ordinary overflow, observe decisions only, or keep sending all overflow. */
  PROCTOR_ROUTING: v.optional(v.picklist(["on", "shadow", "off"]), "on"),
  /** Narrows the remote lane to these repositories; unset, every repository can use it. */
  PROCTOR_REMOTE_REPOS: v.optional(CommaList),
  /** Executables that need the local platform, even during automatic overflow. */
  PROCTOR_REMOTE_LOCAL: v.optional(CommaList),
  PROCTOR_REMOTE_FORCE: v.optional(Switch, "off"),
  PROCTOR_REMOTE_E2E: v.optional(CommaList),
  /** Split Playwright e2e shards across local + PROCTOR_REMOTE concurrently for these repos (or `all`). */
  PROCTOR_REMOTE_HYBRID: v.optional(CommaList),
  /** Hosts a run may be split over when its repo declares how (`proctor.split`); 0 is off. 1 keeps a bun test script whole, not an e2e run. */
  PROCTOR_REMOTE_SPLIT: v.optional(Limit, "0"),
  /** Pieces per concurrent host. Auto only subdivides repeatedly uneven large jobs. */
  PROCTOR_REMOTE_BATCHES: v.optional(v.picklist(["auto", "1", "2", "3", "4"]), "auto"),
  PROCTOR_REMOTE_IDLE: v.optional(v.string()),
  PROCTOR_REMOTE_CORES: v.optional(WholeNumber),
  PROCTOR_REMOTE_HOST: v.optional(v.string()),
  /** Overrides the host label printed by `remote-git --runtime`, so a pool of identical hosts shares remote verdicts. */
  PROCTOR_REMOTE_RUNTIME_HOST: v.optional(v.string()),
  PROCTOR_REMOTE_SSH: v.optional(v.string(), "ssh"),
  PROCTOR_REMOTE_PERSIST: v.optional(v.string(), "10m"),
  PROCTOR_REMOTE_WAKE: v.optional(v.string()),
  PROCTOR_REMOTE_SLOTS: v.optional(Cap, "auto"),
  PROCTOR_REMOTE_FETCH: v.optional(Switch, "on"),
  /** Command run here as `<command> <origin url>` that prints a token for the remote's fetch; unset, the remote uses its own credentials. */
  PROCTOR_REMOTE_TOKEN: v.optional(v.string()),
  // scripts/github-app-token, one such command.
  PROCTOR_GITHUB_APP_ID: v.optional(v.string()),
  /** The app's private key file; unset, ~/.config/proctor/github-app.pem. */
  PROCTOR_GITHUB_APP_KEY: v.optional(v.string()),
  PROCTOR_GITHUB_API: v.optional(v.string(), "https://api.github.com"),
  /** Seconds the upload may take once the remote reads it; 0 for no limit. */
  PROCTOR_REMOTE_UPLOAD_LIMIT: v.optional(Limit, "60"),
  PROCTOR_REMOTE_SILENT_LIMIT: v.optional(Limit, "900"),
  /** Copy the files a remote run changed or created back into the worktree. */
  PROCTOR_REMOTE_FILES: v.optional(Switch, "on"),
  /** Megabytes of ignored report files a remote run may bring back. */
  PROCTOR_REMOTE_FILES_LIMIT: v.optional(WholeNumber, "100"),
  PROCTOR_REMOTE_TIMING: v.optional(Switch, "off"),
  PROCTOR_REMOTE_REPORT: v.optional(v.string()),
  PROCTOR_REMOTE_CACHE: v.optional(v.string()),
  PROCTOR_REMOTE_CWD: v.optional(v.string(), "."),
});
export type Config = v.InferOutput<typeof Env>;
type Key = keyof v.InferInput<typeof Env>;

const ENV_KEYS = Object.keys(Env.entries) as Key[];
let cachedEnvRef: NodeJS.ProcessEnv | undefined;
let cachedEnvSig: string | undefined;
let cachedConfig: Config | undefined;

/**
 * The PROCTOR_* settings in `env`, parsed. An empty value counts as unset, so `PROCTOR_X= cmd`
 * clears a setting. A value outside what a setting takes throws, naming every such setting.
 */
export function configOf(env: NodeJS.ProcessEnv = process.env): Config {
  let sig = "";
  const set: Partial<Record<Key, string>> = {};
  for (let i = 0; i < ENV_KEYS.length; i++) {
    const key = ENV_KEYS[i]!;
    const value = env[key];
    if (value) {
      set[key] = value;
      sig += `${i}=${value}\0`;
    }
  }
  if (env === cachedEnvRef && sig === cachedEnvSig && cachedConfig !== undefined) return cachedConfig;
  const result = v.safeParse(Env, set);
  if (result.success) {
    if (env === process.env) {
      cachedEnvRef = env;
      cachedEnvSig = sig;
      cachedConfig = result.output;
    }
    return result.output;
  }
  throw new Error(
    result.issues
      .map((issue) => {
        const key = issue.path?.[0]?.key as Key;
        return `${key} must be ${issue.message}, not ${JSON.stringify(set[key])}`;
      })
      .join("\n"),
  );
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
