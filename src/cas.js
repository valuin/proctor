// proctor-cas: a cross-worktree cache of passing verdicts, keyed on the whole
// working tree, with a sampled rerun of hits to measure how often a replay is wrong.
//
// Plain JS (Node + Bun compatible); types live in cas.d.ts.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_VERDICT_STREAM_BYTES = 8 * 1024 * 1024;
const CAS_ELIGIBLE_BINS = new Set([
  "bun",
  "bunx",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "vitest",
  "oxlint",
  "tsrs",
  "tsgo",
  "tsc",
  "eslint",
  "biome",
  "prettier",
  "knip",
]);
const CAS_ELIGIBLE_SCRIPTS = new Set(["check", "lint", "typecheck", "format", "test", "test:affected", "oxlint", "tsrs", "tsgo", "tsc", "knip"]);

/** @type {Map<string, string>} */
const versionCache = new Map();

/** @type {import("./cas.d.ts").verdictsDir} */
export function verdictsDir(env = process.env) {
  if (env.PROCTOR_CAS_DIR) return env.PROCTOR_CAS_DIR;
  // Isolate tests and custom PROCTOR_HOME setups from the user's global cache.
  if (env.PROCTOR_HOME) return path.join(env.PROCTOR_HOME, "verdicts");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor", "verdicts");
}

/** @type {import("./cas.d.ts").casModeOf} */
export function casModeOf(env = process.env) {
  const mode = env.PROCTOR_CAS ?? "on";
  if (mode === "on" || mode === "off" || mode === "shadow" || mode === "force") return mode;
  throw new Error(`PROCTOR_CAS must be on, off, shadow or force, not ${mode}`);
}

/** @type {import("./cas.d.ts").tierOf} */
export function tierOf(argv, env = process.env) {
  if (env.PROCTOR_TIER === "inner" || env.PROCTOR_TIER === "gate") return env.PROCTOR_TIER;
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const arg2 = argv[2] ?? "";
  if (bin === "playwright") return "gate";
  if (bin === "bun" && sub === "run" && (arg2 === "land" || arg2 === "e2e" || arg2.startsWith("e2e:"))) {
    return "gate";
  }
  return "inner";
}

/** @param {string[]} args */
function isVitestRunEligible(args) {
  if (args.some((a) => a === "--watch" || a === "-w" || a === "--ui" || a === "--open" || a === "--standalone")) {
    return false;
  }
  const first = args[0] ?? "";
  if (first === "run") return true;
  if (["watch", "dev", "bench", "init", "list", "complete", "related"].includes(first)) return false;
  return args.includes("--run");
}

/**
 * `tsc` and `tsgo` write files unless told not to, and a replayed pass writes none.
 * @param {string} bin @param {string[]} args
 */
function mayEmit(bin, args) {
  return (bin === "tsc" || bin === "tsgo") && !args.includes("--noEmit");
}

/** @param {string} scriptArg @param {import("./cas.d.ts").CasMode} mode */
function isEligiblePackageScript(scriptArg, mode) {
  if (scriptArg === "e2e" || scriptArg.startsWith("e2e:") || scriptArg === "land") return mode === "force";
  return (
    CAS_ELIGIBLE_SCRIPTS.has(scriptArg) ||
    scriptArg.startsWith("check:") ||
    scriptArg.startsWith("lint:") ||
    scriptArg.startsWith("typecheck:") ||
    scriptArg.startsWith("test:")
  );
}

/** @type {import("./cas.d.ts").casEligible} */
export function casEligible(argv, env = process.env) {
  const mode = casModeOf(env);
  if (mode === "off") return false;
  if (argv.some((a) => a === "--watch" || a === "--hot" || a === "--help" || a === "-h" || a === "--version")) {
    return false;
  }
  const tier = tierOf(argv, env);
  // Hard invariant: merge gate / e2e runs are never short-circuited unless explicitly forced.
  if (tier === "gate" && mode !== "force") return false;

  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const arg2 = argv[2] ?? "";
  if (!CAS_ELIGIBLE_BINS.has(bin)) return false;
  if (bin === "vitest") return isVitestRunEligible(argv.slice(1));
  if (bin === "npx" || bin === "bunx") {
    let i = 1;
    while (i < argv.length && (argv[i] ?? "").startsWith("-")) i++;
    const target = path.basename(argv[i] ?? "");
    if (target === "vitest") return isVitestRunEligible(argv.slice(i + 1));
    if (mayEmit(target, argv.slice(i + 1))) return false;
    return target !== "" && CAS_ELIGIBLE_BINS.has(target) && target !== "npx" && target !== "bunx";
  }
  if (bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn") {
    if (sub === "test") return true;
    if ((sub === "x" || sub === "exec") && path.basename(arg2) === "vitest") {
      return isVitestRunEligible(argv.slice(3));
    }
    if (bin === "yarn" && path.basename(sub) === "vitest") {
      return isVitestRunEligible(argv.slice(2));
    }
    if (sub === "run" || sub === "--filter" || sub === "-F" || sub.startsWith("--filter=")) {
      let i = sub === "run" ? 2 : 1;
      let scriptArg = "";
      while (i < argv.length) {
        const a = argv[i] ?? "";
        if (a === "--filter" || a === "-F") {
          i += 2;
          continue;
        }
        if (a.startsWith("--filter=")) {
          i++;
          continue;
        }
        if (a === "run" && i > 1) {
          i++;
          continue;
        }
        scriptArg = a;
        break;
      }
      if (!scriptArg) return false;
      return isEligiblePackageScript(scriptArg, mode);
    }
    return false;
  }
  return !mayEmit(bin, argv.slice(1));
}

/** @param {string} bin @returns {Promise<string>} */
async function runtimeVersion(bin) {
  const base = path.basename(bin);
  const cached = versionCache.get(base);
  if (cached !== undefined) return cached;
  let ver = "";
  try {
    if (base === "node") ver = process.version;
    else ver = (await execFileAsync(bin, ["--version"], { encoding: "utf8", timeout: 1_500 })).stdout.trim().split("\n")[0] ?? "";
  } catch {
    ver = "unknown";
  }
  versionCache.set(base, ver);
  return ver;
}

/** @param {string[]} argv */
function normalizeCommandForKey(argv) {
  const out = [path.basename(argv[0] ?? "")];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] ?? "";
    // Worker concurrency does not change deterministic test semantics.
    if (a.startsWith("--parallel=") || a.startsWith("--maxWorkers=") || a.startsWith("--max-workers=")) continue;
    if (a === "--parallel" || a === "--maxWorkers" || a === "--max-workers") {
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** @param {string} worktree @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
const git = async (worktree, args, env) =>
  (
    await execFileAsync("git", args, {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10_000,
      ...(env && { env }),
    })
  ).stdout;

/** @type {import("./cas.d.ts").copyIndex} */
export function copyIndex(from, to) {
  copyFileSync(from, to);
  const { atime, mtimeMs } = statSync(from);
  utimesSync(to, atime, Math.floor(mtimeMs) / 1000);
}

/**
 * Computes a sound git working-tree hash (tracked + staged + unstaged + untracked
 * non-ignored files) without mutating the repository's real git index.
 * @param {string} worktree
 */
async function gitWorkingTreeHash(worktree) {
  const gitDir = (await git(worktree, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  const realIndex = path.join(gitDir, "index");
  const tmpIndex = path.join(tmpdir(), `proctor-idx-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    if (existsSync(realIndex)) copyIndex(realIndex, tmpIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    await git(worktree, ["add", "-A"], env);
    return (await git(worktree, ["write-tree"], env)).trim();
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

/**
 * Variables that differ between agent sessions, shells or calls without changing
 * what a check computes. Every other variable is part of the key, because a test
 * can read any of them.
 */
const VOLATILE_ENV = [
  /^(PWD|OLDPWD|SHLVL|_|PATH|MANPATH|LINES|COLUMNS|DISPLAY|WINDOWID|STY|GIT_EDITOR|COLORTERM|TMPDIR)$/,
  /^(LaunchInstanceID|SECURITYSESSIONID|OSLogRateLimit|MallocNanoZone|COMMAND_MODE)$/,
  /^(__MISE_|__CF|XPC_|TERM|ITERM|TMUX|SSH_|VSCODE_|PROCTOR_|CLAUDE|CODEX|T3CODE|T3_|MCP_|ANTIGRAVITY_|AGY_|GEMINI_)/,
  /SESSION|TOKEN|AUTHORIZATION|_PID$|SOCK(ET)?$/i,
];

/** @type {import("./cas.d.ts").envForKey} */
export function envForKey(env = process.env) {
  return Object.keys(env)
    .filter((name) => env[name] !== undefined && !VOLATILE_ENV.some((pattern) => pattern.test(name)))
    .sort()
    .map((name) => `${name}=${env[name]}`)
    .join("\0");
}

/** Ignored paths that are caches or noise, never inputs a check reads. */
const IGNORED_NOISE = /(^|\/)(\.DS_Store|\.eslintcache|[^/]*\.tsbuildinfo|[^/]*\.log|[^/]*\.sw[po])$/;
/** Ignored non-hidden directories of tool caches and reports that no check reads as input. */
const CACHE_DIRS = new Set(["coverage", "_", "tmp", "playwright-report", "test-results"]);

/** @param {string} file */
const contentOrStatStamp = (file) => {
  try {
    const st = statSync(file, { bigint: true });
    if (st.isFile() && st.size <= 2n * 1024n * 1024n) {
      return `${st.size}:${createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16)}`;
    }
    return `${st.size}:${st.mtimeNs}`;
  } catch {
    return "-";
  }
};

/** @param {string} worktree @param {string[]} args */
const lsIgnored = async (worktree, args) =>
  (await git(worktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...args])).split("\0");

/**
 * The gitignored paths a check can read but the working-tree hash leaves out: `.env`
 * files, generated sources and build output as `files`, and each installed dependency
 * tree as `installs`. Hidden folders (`.turbo`, `.tanstack`, e2e uploads, nested agent
 * worktrees) and report folders hold tool state that changes on every run without
 * deciding a result, so they are left out.
 * @type {import("./cas.d.ts").ignoredInputs}
 */
export async function ignoredInputs(worktree) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const installs = [];
  /** @type {string[]} */
  const expand = [];
  for (const rel of await lsIgnored(worktree, ["--directory"])) {
    if (!rel || IGNORED_NOISE.test(rel)) continue;
    const parts = rel.replace(/\/$/, "").split("/");
    // Paths inside an installed package tree are covered by the tree's install markers.
    if (parts.slice(0, -1).includes("node_modules")) continue;
    if (!rel.endsWith("/")) {
      files.push(rel);
      continue;
    }
    const base = parts.at(-1) ?? "";
    if (base === "node_modules") installs.push(rel);
    else if (!base.startsWith(".") && !CACHE_DIRS.has(base) && !existsSync(path.join(worktree, rel, ".git"))) expand.push(rel);
  }
  if (expand.length > 0) {
    for (const rel of await lsIgnored(worktree, ["--", ...expand])) {
      // A nested repository or worktree is listed as a folder; it is never an input.
      if (!rel || rel.endsWith("/") || IGNORED_NOISE.test(rel) || rel.split("/").includes("node_modules")) continue;
      files.push(rel);
    }
  }
  return { files, installs };
}

/**
 * Fingerprints `ignoredInputs`: files by content (by size and nanosecond mtime above
 * 2 MB), installed dependencies by their install markers.
 * @param {string} worktree
 */
export async function ignoredInputsHash(worktree) {
  const hasLockfile = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"].some((f) =>
    existsSync(path.join(worktree, f)),
  );
  const { files, installs } = await ignoredInputs(worktree);
  const stamps = files.map((rel) => `${rel}:${contentOrStatStamp(path.join(worktree, rel))}`);
  for (const rel of installs) {
    if (hasLockfile) {
      stamps.push(`${rel}:installed`);
    } else {
      const markers = ["", ".bun", ".modules.yaml", ".package-lock.json"].map((m) => contentOrStatStamp(path.join(worktree, rel, m)));
      stamps.push(`${rel}:${markers.join(":")}`);
    }
  }
  return createHash("sha256").update(stamps.sort().join("\n")).digest("hex");
}

/** The commit the worktree has checked out, or "-" before the first commit. @param {string} worktree */
async function headCommit(worktree) {
  try {
    return (await git(worktree, ["rev-parse", "-q", "--verify", "HEAD"])).trim();
  } catch {
    return "-";
  }
}

/** @type {import("./cas.d.ts").computeCasKey} */
export async function computeCasKey({ argv, cwd, place, tier = "inner", env = process.env, remote }) {
  if (!place?.worktree) return undefined;
  // Real paths, so a cwd reached through a symlink (macOS /var -> /private/var)
  // gives the same relative cwd as git's own toplevel.
  const worktree = realpathSync(place.worktree);
  const relCwd = path.relative(worktree, realpathSync(cwd)).split(path.sep).join("/") || ".";
  // Every command, a single test file included, keys on the whole working tree:
  // a test can read any file (a migration, a fixture, a snapshot) without
  // importing it, so no narrower set of files is safe to key on.
  // The inputs are independent git calls, so they run at once.
  let parts;
  try {
    parts = await Promise.all([
      gitWorkingTreeHash(worktree),
      headCommit(worktree),
      ignoredInputsHash(worktree),
      // A remote run keys on the machine and runtime its program reports, never on this one's,
      // so a pass there replays only for another remote run that reports the same.
      remote === undefined ? runtimeVersion(argv[0] ?? "") : `remote ${remote}`,
    ]);
  } catch {
    return undefined;
  }
  const [treeHash, head, ignoredHash, runtime] = parts;
  if (!treeHash) return undefined;

  const h = createHash("sha256");
  h.update("proctor-cas:v3\n");
  h.update(`repo:${place.repo}\n`);
  h.update(`cwd:${relCwd}\n`);
  h.update(`tier:${tier}\n`);
  h.update(`runtime:${runtime}\n`);
  h.update(`cmd:${JSON.stringify(normalizeCommandForKey(argv))}\n`);
  h.update(`tree:${treeHash}\n`);
  // Tests that spawn git (log, rev-parse, diff against HEAD) read the commit, not just files.
  // The branch name is left out: every worktree has its own, and keying on it would end
  // replays across worktrees.
  h.update(`head:${head}\n`);
  h.update(`ignored:${ignoredHash}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  return h.digest("hex").slice(0, 32);
}

/** @type {import("./cas.d.ts").verifyEveryOf} */
export function verifyEveryOf(env = process.env) {
  const raw = env.PROCTOR_CAS_VERIFY ?? "10";
  const every = Number(raw);
  if (!Number.isInteger(every) || every < 0) {
    throw new Error(`PROCTOR_CAS_VERIFY must be a whole number (0 turns sampling off), not ${raw}`);
  }
  return every;
}

/** @type {import("./cas.d.ts").dropVerdict} */
export function dropVerdict(dir, key) {
  for (const ext of ["json", "stdout", "stderr"]) rmSync(path.join(dir, `${key}.${ext}`), { force: true });
}

/** @param {number} pid */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
};

/** @type {import("./cas.d.ts").claimRun} */
export function claimRun(dir, key) {
  const file = path.join(dir, `${key}.running`);
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return { leader: true };
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(file, "utf8"));
      } catch {
        continue; // The leader released between our write and read; try again.
      }
      if (holder > 0 && alive(holder)) return { leader: false, holder };
      // The leader died without releasing. Remove only the claim we read, then retry once.
      rmSync(file, { force: true });
    }
  }
  return { leader: false, holder: 0 };
}

/** @type {import("./cas.d.ts").releaseRun} */
export function releaseRun(dir, key) {
  const file = path.join(dir, `${key}.running`);
  try {
    if (Number(readFileSync(file, "utf8")) === process.pid) rmSync(file, { force: true });
  } catch {
    // Nothing claimed.
  }
}

/** @type {import("./cas.d.ts").runIsLive} */
export function runIsLive(holder) {
  return holder > 0 && alive(holder);
}

/** @type {import("./cas.d.ts").readVerdict} */
export function readVerdict(dir, key) {
  const metaPath = path.join(dir, `${key}.json`);
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    if (meta.exit !== 0) return undefined;
    const stdoutPath = path.join(dir, `${key}.stdout`);
    const stderrPath = path.join(dir, `${key}.stderr`);
    const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath) : Buffer.alloc(0);
    const stderr = existsSync(stderrPath) ? readFileSync(stderrPath) : Buffer.alloc(0);
    return { ...meta, stdout, stderr };
  } catch {
    return undefined;
  }
}

/** @param {string} target @param {string | Buffer} data */
function atomicWrite(target, data) {
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, target);
}

/** @type {import("./cas.d.ts").writeVerdict} */
export function writeVerdict(dir, key, verdict) {
  if (verdict.exit !== 0) return false;
  if (verdict.stdout.length > MAX_VERDICT_STREAM_BYTES || verdict.stderr.length > MAX_VERDICT_STREAM_BYTES) {
    return false;
  }
  try {
    mkdirSync(dir, { recursive: true });
    atomicWrite(path.join(dir, `${key}.stdout`), verdict.stdout);
    atomicWrite(path.join(dir, `${key}.stderr`), verdict.stderr);
    const meta = {
      v: 1,
      key,
      cmd: verdict.cmd,
      repo: verdict.repo,
      tier: verdict.tier,
      exit: 0,
      ms: verdict.ms,
      at: verdict.at ?? new Date().toISOString(),
      stdoutBytes: verdict.stdout.length,
      stderrBytes: verdict.stderr.length,
    };
    atomicWrite(path.join(dir, `${key}.json`), JSON.stringify(meta));
    return true;
  } catch {
    return false;
  }
}

/** @type {import("./cas.d.ts").verdictStats} */
export function verdictStats(dir) {
  if (!existsSync(dir)) return { count: 0, totalBytes: 0, dir };
  let count = 0;
  let totalBytes = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = statSync(full);
      totalBytes += st.size;
      if (name.endsWith(".json")) count++;
    } catch {
      // Removed concurrently.
    }
  }
  return { count, totalBytes, dir };
}

/** @type {import("./cas.d.ts").clearVerdicts} */
export function clearVerdicts(dir) {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      if (name === "rts-verdicts" || name === "rts-traces" || name === "rts-claims" || name === "vitest-pkg") {
        if (name === "rts-verdicts" || name === "vitest-pkg") {
          for (const entry of readdirSync(full)) {
            if (entry.endsWith(".json")) removed++;
          }
        }
        rmSync(full, { recursive: true, force: true });
        continue;
      }
      rmSync(full, { force: true });
      if (name.endsWith(".json")) removed++;
    } catch {
      // Ignore concurrent removal.
    }
  }
  return removed;
}

/** @type {import("./cas.d.ts").pruneLogs} */
export function pruneLogs(logsDir, { maxFiles = 100 } = {}) {
  if (!existsSync(logsDir)) return;
  try {
    const entries = readdirSync(logsDir)
      .filter((n) => n.endsWith(".log"))
      .map((name) => {
        const full = path.join(logsDir, name);
        return { full, mtime: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of entries.slice(maxFiles)) {
      rmSync(stale.full, { force: true });
    }
  } catch {
    // Best-effort log rotation.
  }
}
