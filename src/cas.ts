// proctor-cas: a cross-worktree cache of passing verdicts, keyed on the whole
// working tree, with a sampled rerun of hits to measure how often a replay is wrong.
//
import { execFile } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import * as v from "valibot";

import { type CasMode, configOf, GateTier } from "./config.ts";
import { decode, writeAtomic } from "./store.ts";
import type { GitPlace } from "./runs.ts";

/**
 * A verdict's name: 32 hex digits of a SHA-256 over everything that decides a pass. Only
 * `verdictKeyOf` makes one, so a key read from anywhere else is parsed before it names a file.
 */
export const VerdictKey = v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/), v.brand("VerdictKey"));
export type VerdictKey = v.InferOutput<typeof VerdictKey>;
export const verdictKeyOf = (hash: Hash): VerdictKey => v.parse(VerdictKey, hash.digest("hex").slice(0, 32));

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

const versionCache = new Map<string, string>();

export function verdictsDir(env: NodeJS.ProcessEnv = process.env): string {
  const { PROCTOR_CAS_DIR, PROCTOR_HOME } = configOf(env);
  if (PROCTOR_CAS_DIR) return PROCTOR_CAS_DIR;
  // Isolate tests and custom PROCTOR_HOME setups from the user's global cache.
  if (PROCTOR_HOME) return path.join(PROCTOR_HOME, "verdicts");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor", "verdicts");
}

export function tierOf(argv: string[], env: NodeJS.ProcessEnv = process.env): GateTier {
  const set = configOf(env).PROCTOR_TIER;
  if (set) return set;
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const arg2 = argv[2] ?? "";
  if (bin === "playwright") return "gate";
  if (bin === "bun" && sub === "run" && (arg2 === "land" || arg2 === "e2e" || arg2.startsWith("e2e:"))) {
    return "gate";
  }
  return "inner";
}

function isVitestRunEligible(args: string[]): boolean {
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
 */
function mayEmit(bin: string, args: string[]): boolean {
  return (bin === "tsc" || bin === "tsgo") && !args.includes("--noEmit");
}

function isEligiblePackageScript(scriptArg: string, mode: CasMode): boolean {
  if (scriptArg === "e2e" || scriptArg.startsWith("e2e:") || scriptArg === "land") return mode === "force";
  return (
    CAS_ELIGIBLE_SCRIPTS.has(scriptArg) ||
    scriptArg.startsWith("check:") ||
    scriptArg.startsWith("lint:") ||
    scriptArg.startsWith("typecheck:") ||
    scriptArg.startsWith("test:")
  );
}

export function casEligible(argv: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = configOf(env).PROCTOR_CAS;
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

async function runtimeVersion(bin: string): Promise<string> {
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

function normalizeCommandForKey(argv: string[]): string[] {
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

const git = async (worktree: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> =>
  (
    await execFileAsync("git", args, {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10_000,
      ...(env && { env }),
    })
  ).stdout;

/**
 * Copies a git index file and keeps its modification time. Git trusts a file's saved size and
 * time unless the file changed in or after the second its index was written, and reads that
 * second from the index file's own time. A copy stamped with the time of copying would let an
 * edit that kept the file's size, made in that second, pass as unchanged.
 */
export function copyIndex(from: string, to: string): void {
  copyFileSync(from, to);
  const { atime, mtimeMs } = statSync(from);
  utimesSync(to, atime, Math.floor(mtimeMs) / 1000);
}

/**
 * Computes a sound git working-tree hash (tracked + staged + unstaged + untracked
 * non-ignored files) without mutating the repository's real git index.
 */
async function gitWorkingTreeHash(worktree: string): Promise<string> {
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

/** The environment as the key sees it: sorted `NAME=value` pairs without volatile variables. */
export function envForKey(env: NodeJS.ProcessEnv = process.env): string {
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

const contentOrStatStamp = (file: string): string => {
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

const lsIgnored = async (worktree: string, args: string[]): Promise<string[]> =>
  (await git(worktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...args])).split("\0");

/**
 * The gitignored paths a check can read but the working-tree hash leaves out: `.env`
 * files, generated sources and build output as `files`, and each installed dependency
 * tree as `installs`. Hidden folders (`.turbo`, `.tanstack`, e2e uploads, nested agent
 * worktrees) and report folders hold tool state that changes on every run without
 * deciding a result, so they are left out.
 */
export async function ignoredInputs(worktree: string): Promise<{ files: string[]; installs: string[] }> {
  const files: string[] = [];
  const installs: string[] = [];
  const expand: string[] = [];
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
 */
export async function ignoredInputsHash(worktree: string): Promise<string> {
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

/** The commit the worktree has checked out, or "-" before the first commit. */
async function headCommit(worktree: string): Promise<string> {
  try {
    return (await git(worktree, ["rev-parse", "-q", "--verify", "HEAD"])).trim();
  } catch {
    return "-";
  }
}

export async function computeCasKey({
  argv,
  cwd,
  place,
  tier = "inner",
  env = process.env,
  remote,
}: {
  argv: string[];
  cwd: string;
  place: GitPlace | undefined;
  tier?: GateTier;
  /** Defaults to process.env. Session-specific variables are left out of the key. */
  env?: NodeJS.ProcessEnv;
  /** For a remote run, the line its program printed for `--runtime`, keyed in place of this machine's runtime. */
  remote?: string;
}): Promise<VerdictKey | undefined> {
  if (!place?.worktree) return undefined;
  // Real paths, so a cwd reached through a symlink (macOS /var -> /private/var)
  // gives the same relative cwd as git's own toplevel.
  const worktree = realpathSync(place.worktree);
  const relCwd = path.relative(worktree, realpathSync(cwd)).split(path.sep).join("/") || ".";
  // Every command, a single test file included, keys on the whole working tree:
  // a test can read any file (a migration, a fixture, a snapshot) without
  // importing it, so no narrower set of files is safe to key on.
  // The inputs are independent git calls, so they run at once.
  let parts: [string, string, string, string];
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
  return verdictKeyOf(h);
}

/**
 * A saved pass is one file, `<key>.verdict`: a JSON header line, then the run's stdout and
 * stderr bytes. Written whole by one rename, it is never one run's header with another's
 * streams, and a reader replays it only when every byte the header counts is there.
 */
const VerdictHeader = v.object({
  v: v.literal(2),
  key: VerdictKey,
  cmd: v.string(),
  repo: v.optional(v.string()),
  tier: GateTier,
  exit: v.literal(0),
  ms: v.number(),
  at: v.string(),
  stdoutBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  stderrBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
type VerdictHeader = v.InferOutput<typeof VerdictHeader>;

/** A saved pass as it replays: its header's facts and the bytes the run printed. */
export type CasVerdict = Omit<VerdictHeader, "stdoutBytes" | "stderrBytes"> & { stdout: Buffer; stderr: Buffer };

const verdictFile = (dir: string, key: VerdictKey) => path.join(dir, `${key}.verdict`);

/** Removes a saved verdict, after a rerun showed its key no longer means a pass. */
export function dropVerdict(dir: string, key: VerdictKey): void {
  rmSync(verdictFile(dir, key), { force: true });
}

/** The lease (lease.js) on running a missed key, so identical concurrent runs execute once. */
export const runClaimFile = (dir: string, key: VerdictKey): string => path.join(dir, `${key}.running`);

export function readVerdict(dir: string, key: VerdictKey): CasVerdict | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(verdictFile(dir, key));
  } catch {
    return undefined;
  }
  const end = bytes.indexOf(10);
  const header = end < 0 ? undefined : decode(VerdictHeader, bytes.subarray(0, end).toString("utf8"));
  if (!header || header.key !== key || end + 1 + header.stdoutBytes + header.stderrBytes !== bytes.length) return undefined;
  const { stdoutBytes, stderrBytes: _, ...facts } = header;
  return { ...facts, stdout: bytes.subarray(end + 1, end + 1 + stdoutBytes), stderr: bytes.subarray(end + 1 + stdoutBytes) };
}

export function writeVerdict(
  dir: string,
  key: VerdictKey,
  verdict: Pick<CasVerdict, "cmd" | "repo" | "tier" | "ms" | "stdout" | "stderr"> & { exit: number; at?: string },
): boolean {
  if (verdict.exit !== 0) return false;
  if (verdict.stdout.length > MAX_VERDICT_STREAM_BYTES || verdict.stderr.length > MAX_VERDICT_STREAM_BYTES) {
    return false;
  }
  const header: VerdictHeader = {
    v: 2,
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
  try {
    writeAtomic(verdictFile(dir, key), Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), verdict.stdout, verdict.stderr]));
    return true;
  } catch {
    return false;
  }
}

export function verdictStats(dir: string): { count: number; totalBytes: number; dir: string } {
  if (!existsSync(dir)) return { count: 0, totalBytes: 0, dir };
  let count = 0;
  let totalBytes = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = statSync(full);
      totalBytes += st.size;
      if (name.endsWith(".verdict")) count++;
    } catch {
      // Removed concurrently.
    }
  }
  return { count, totalBytes, dir };
}

/**
 * Removes every verdict and trace under `dir` and returns how many verdicts it removed. Claims
 * (`*.running`, `rts-claims/`) are leases of runs going on now; their holders let go of them.
 */
export function clearVerdicts(dir: string): number {
  let removed = 0;
  const clear = (at: string) => {
    for (const name of namesIn(at)) {
      if (name.includes(".running") || name === "rts-claims") continue;
      const full = path.join(at, name);
      if (name === "vitest-pkg") {
        clear(full);
        continue;
      }
      if (name === "rts-verdicts") removed += namesIn(full).filter((entry) => entry.endsWith(".json")).length;
      else if (name.endsWith(".verdict")) removed++;
      rmSync(full, { recursive: true, force: true });
    }
  };
  clear(dir);
  return removed;
}

/** The names in directory `dir`, or none when it is gone. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Deletes run logs older than `maxAgeMs`, at most once per `everyMs`. A log's name starts with its
 * run's `Date.now()`, so its age comes from the name and no file needs a stat; the `.pruned`
 * marker's mtime records the last pass, so a month of logs isn't listed on every run.
 */
export function pruneLogs(
  logsDir: string,
  { maxAgeMs, everyMs, now = Date.now() }: { maxAgeMs: number; everyMs: number; now?: number },
): void {
  const marker = path.join(logsDir, ".pruned");
  try {
    if (now - statSync(marker).mtimeMs < everyMs) return;
  } catch {
    // No marker yet: prune now.
  }
  try {
    const cutoff = now - maxAgeMs;
    for (const name of readdirSync(logsDir)) {
      if (name.endsWith(".log") && Number.parseInt(name, 10) < cutoff) rmSync(path.join(logsDir, name), { force: true });
    }
    writeFileSync(marker, "");
  } catch {
    // Best-effort log rotation.
  }
}
