// What a `proctor run` decides before starting a job, and where it records it.
//
// - 2-lane scheduling: fast checks (`check`, `lint`, `typecheck`, `oxlint`,
//   `tsrs`, `tsgo`) get their own slot pool so they never queue behind heavy
//   `test` / `e2e` suites.
// - No `taskpolicy -c utility` slowdown by default (opt-in via `PROCTOR_CLAMP=on`).
// - Real XNU memory pressure (`pressureTier`) drives dynamic slot scaling.
//
// Plain JS for the same reason as slots.js; the types are in runs.d.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const FAST_BINARIES = new Set(["oxlint", "tsrs", "tsgo", "tsc", "eslint", "biome", "prettier", "knip"]);
const FAST_SCRIPTS = new Set(["check", "lint", "typecheck", "format", "oxlint", "tsrs", "tsgo", "tsc", "knip"]);
const HEAVY_BINARIES = new Set(["playwright", "vitest", "jest"]);

/** @type {import("./runs.d.ts").proctorHome} */
export function proctorHome(env = process.env) {
  if (env.PROCTOR_HOME) return env.PROCTOR_HOME;
  // A fixed per-user path, never os.tmpdir(): agent sessions can set their own
  // TMPDIR, which would split them into separate logs and registries.
  if (process.platform === "darwin") return path.join(homedir(), "Library", "Caches", "proctor");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor");
}

/** @type {import("./runs.d.ts").gitPlace} */
export function gitPlace(cwd) {
  try {
    const [top, gitDir, commonDir] = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .trim()
      .split("\n");
    return { worktree: top, repo: path.basename(path.dirname(commonDir)), linked: gitDir !== commonDir };
  } catch {
    return undefined;
  }
}

/** @type {import("./runs.d.ts").roleOf} */
export function roleOf(place, env = process.env) {
  if (env.PROCTOR_ROLE === "fg" || env.PROCTOR_ROLE === "bg") return env.PROCTOR_ROLE;
  return place?.linked ? "bg" : "fg";
}

/** @type {import("./runs.d.ts").scriptOf} */
export function scriptOf(argv) {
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

/** @type {import("./runs.d.ts").isE2eRun} */
export function isE2eRun(argv) {
  const script = scriptOf(argv);
  if (script !== undefined) return (script === "e2e" || script.startsWith("e2e:")) && !script.endsWith(":serve");
  const [bin, ...rest] = argv.map((word) => path.basename(word)).filter((word) => !word.startsWith("-"));
  const tool = bin === "bunx" || bin === "npx" ? rest : bin === "bun" && (rest[0] === "x" || rest[0] === "exec") ? rest.slice(1) : [bin, ...rest];
  return tool[0] === "playwright" && tool[1] === "test";
}

/** A run whose recent middle time is past this is heavy whatever its name says. */
const HEAVY_AFTER_MS = 60_000;

/** The lane a command's name implies. @param {string[]} argv @returns {import("./runs.d.ts").Lane} */
function laneByName(argv) {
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

/** @type {import("./runs.d.ts").laneOf} */
export function laneOf(argv, env = process.env, hints = {}) {
  if (env.PROCTOR_LANE === "fast" || env.PROCTOR_LANE === "heavy") return env.PROCTOR_LANE;
  const script = scriptOf(argv);
  const declared = script === undefined ? undefined : hints.lanes?.[script];
  if (declared === "fast" || declared === "heavy") return declared;
  const byName = laneByName(argv);
  // A diff-scoped `*:affected` script is the fast path by design, however long a
  // large diff once made it run; anything else a fast name hides is heavy once its
  // recent runs say so (a whole-repo `check` that runs the test suite).
  const affected = script !== undefined && /(^|:)affected$/.test(script);
  if (byName === "fast" && !affected && (hints.typicalMs ?? 0) > HEAVY_AFTER_MS) return "heavy";
  return byName;
}

/** @type {import("./runs.d.ts").repoConfigOf} */
export function repoConfigOf(dir) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const config = pkg?.proctor;
    return config && typeof config === "object" ? config : {};
  } catch {
    return {};
  }
}

/** @type {import("./runs.d.ts").typicalMsOf} */
export function typicalMsOf(logFile, { repo, cmd, limit = 20, tailBytes = 4 * 1024 * 1024 }) {
  /** @type {number[]} */
  const ms = [];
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
 * The newest failed run in `worktree`, and whether the same command in the same
 * folder has passed since.
 * @type {import("./runs.d.ts").lastFailOf}
 */
export function lastFailOf(logFile, { worktree, tailBytes = 8 * 1024 * 1024 }) {
  /** @type {Set<string>} */
  const passedSince = new Set();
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
 * @param {string} logFile
 * @param {number} tailBytes
 * @param {(line: string) => boolean} keep
 */
function* newestRows(logFile, tailBytes, keep) {
  let text;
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
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !keep(line)) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // The first line of the tail is usually cut.
    }
  }
}

/** @type {import("./runs.d.ts").armOf} */
export function armOf(date, env = process.env) {
  // Off by default: `taskpolicy -c utility` starved active verification runs.
  // `PROCTOR_CLAMP=on|hourly` opts in.
  const mode = env.PROCTOR_CLAMP ?? "off";
  if (mode === "on") return "clamp";
  if (mode === "off") return "none";
  if (mode !== "hourly") throw new Error(`PROCTOR_CLAMP must be on, off or hourly, not ${mode}`);
  const hour = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}T${date.getHours()}`;
  const byte = createHash("sha256").update(`proctor:${hour}`).digest()[0] ?? 0;
  return byte & 1 ? "clamp" : "none";
}

/** @type {import("./runs.d.ts").goThreadsFor} */
export function goThreadsFor(role, cores, env = process.env) {
  // Go checkers (tsc 7, tsgolint, effect-tsgo) each start one thread per core,
  // so `bun run --filter '*' typecheck` runs 4 x 18 threads at once. A third of
  // the cores keeps a background job from crowding out everything else.
  if (role !== "bg" || env.GOMAXPROCS) return undefined;
  return Math.max(4, Math.floor(cores / 3));
}

/** @type {import("./runs.d.ts").commandFor} */
export function commandFor(argv, role, arm, platform = process.platform) {
  // Foreground jobs are never clamped. Background jobs only clamp when explicitly
  // opted into `arm === "clamp"` on macOS.
  if (role === "bg" && arm === "clamp" && platform === "darwin") {
    return ["taskpolicy", "-c", "utility", ...argv];
  }
  return argv;
}

/** @param {string} value @param {string} name @param {{ min: number, max: number }} autoBounds */
function parseSlotValue(value, name, autoBounds) {
  if (value === "off" || value === "0") return undefined;
  if (value === "auto") return { ...autoBounds };
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be off, auto or a whole number, not ${value}`);
  return { min: n, max: n };
}

/** @type {import("./runs.d.ts").slotPolicyOf} */
export function slotPolicyOf(env = process.env) {
  return parseSlotValue(env.PROCTOR_SLOTS ?? "off", "PROCTOR_SLOTS", { min: 2, max: 4 });
}

/** @type {import("./runs.d.ts").slotPolicyForLane} */
export function slotPolicyForLane(lane, env = process.env) {
  if (lane === "fast") {
    if (env.PROCTOR_FAST_SLOTS !== undefined) {
      return parseSlotValue(env.PROCTOR_FAST_SLOTS, "PROCTOR_FAST_SLOTS", { min: 2, max: 6 });
    }
    // When global PROCTOR_SLOTS is enabled (e.g. PROCTOR_SLOTS=2 in ~/.zshrc),
    // give the fast lane its own generous auto pool so `check`/`oxlint`/`tsrs`
    // never queue behind heavy `bun test` runs.
    const base = slotPolicyOf(env);
    if (!base) return undefined;
    return { min: 2, max: 6 };
  }
  const raw = env.PROCTOR_HEAVY_SLOTS ?? env.PROCTOR_SLOTS ?? "off";
  const name = env.PROCTOR_HEAVY_SLOTS !== undefined ? "PROCTOR_HEAVY_SLOTS" : "PROCTOR_SLOTS";
  return parseSlotValue(raw, name, { min: 2, max: 4 });
}

/** @type {import("./runs.d.ts").e2eSlotsOf} */
export function e2eSlotsOf(env = process.env) {
  return parseSlotValue(env.PROCTOR_E2E_SLOTS ?? "1", "PROCTOR_E2E_SLOTS", { min: 1, max: 1 })?.max ?? 0;
}

/** @type {import("./runs.d.ts").slotCountFor} */
export function slotCountFor(policy, machine) {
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

/** @type {import("./runs.d.ts").injectBunParallel} */
export function injectBunParallel(argv, parallel) {
  if (!parallel || parallel < 1) return argv;
  if (path.basename(argv[0] ?? "") !== "bun" || argv[1] !== "test") return argv;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--parallel" || a.startsWith("--parallel=") || a === "--help" || a === "-h" || a === "--version") {
      return argv;
    }
  }
  return [argv[0], argv[1], `--parallel=${parallel}`, ...argv.slice(2)];
}
