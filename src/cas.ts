// proctor-cas: cross-worktree cache of passing verdicts, keyed on the whole working tree,
// with sampled reruns of hits to measure replay soundness.
import { createHash, type Hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { type CasMode, configOf, GateTier } from "./config.ts";
import { findGitDirs, readRef, runtimeVersionOf, worktreeSnapshot } from "./hash.ts";
import { inFamily, type Invocation, isDiffScoped, isPackageManager } from "./invocation.ts";
import type { GitPlace } from "./runs.ts";
import { decode, writeAtomic } from "./store.ts";

export const VerdictKey = v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/), v.brand("VerdictKey"));
export type VerdictKey = v.InferOutput<typeof VerdictKey>;
export const verdictKeyOf = (hash: Hash): VerdictKey => v.parse(VerdictKey, hash.digest("hex").slice(0, 32));

const MAX_VERDICT_STREAM_BYTES = 8 * 1024 * 1024;
const CAS_ELIGIBLE_BINS = new Set([
  "bun", "bunx", "npm", "npx", "pnpm", "yarn", "vitest", "oxlint", "oxfmt",
  "tsrs", "tsgo", "tsc", "eslint", "biome", "prettier", "knip",
]);
const CAS_ELIGIBLE_SCRIPTS = new Set(["check", "lint", "typecheck", "format", "test", "test:affected", "oxlint", "tsrs", "tsgo", "tsc", "knip"]);

export function verdictsDir(env: NodeJS.ProcessEnv = process.env): string {
  const { PROCTOR_CAS_DIR, PROCTOR_HOME } = configOf(env);
  if (PROCTOR_CAS_DIR) return PROCTOR_CAS_DIR;
  if (PROCTOR_HOME) return path.join(PROCTOR_HOME, "verdicts");
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "proctor", "verdicts");
}

export function tierOf(inv: Invocation, env: NodeJS.ProcessEnv = process.env): GateTier {
  const set = configOf(env).PROCTOR_TIER;
  if (set) return set;
  if (inv.e2e || inv.tool === "playwright") return "gate";
  const script = inv.tool === "bun" ? inv.script?.name : undefined;
  return script !== undefined && (script === "land" || inFamily(script, "e2e")) ? "gate" : "inner";
}

function isVitestRunEligible(args: string[]): boolean {
  if (args.some((a) => a === "--watch" || a === "-w" || a === "--ui" || a === "--open" || a === "--standalone")) return false;
  const first = args[0] ?? "";
  if (first === "run") return true;
  if (["watch", "dev", "bench", "init", "list", "complete", "related"].includes(first)) return false;
  return args.includes("--run");
}

const mayEmit = (bin: string, args: string[]): boolean => (bin === "tsc" || bin === "tsgo") && !args.includes("--noEmit");

function isEligiblePackageScript(s: string, mode: CasMode): boolean {
  if (s === "e2e" || s.startsWith("e2e:") || s === "land") return mode === "force";
  return CAS_ELIGIBLE_SCRIPTS.has(s) || ["check:", "lint:", "typecheck:", "format:", "test:"].some((p) => s.startsWith(p));
}

export function casEligible(inv: Invocation, env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = configOf(env).PROCTOR_CAS;
  if (mode === "off") return false;
  const { argv, exe, sub, script, launches } = inv;
  if (argv.some((a) => a === "--watch" || a === "--hot" || a === "--help" || a === "-h" || a === "--version")) return false;
  if (tierOf(inv, env) === "gate" && mode !== "force") return false;
  if (!CAS_ELIGIBLE_BINS.has(exe)) return false;
  if (exe === "vitest") return isVitestRunEligible(argv.slice(1));
  if (exe === "npx" || exe === "bunx") {
    if (!launches) return false;
    const args = argv.slice(launches.at + 1);
    if (launches.exe === "vitest") return isVitestRunEligible(args);
    return !mayEmit(launches.exe, args) && CAS_ELIGIBLE_BINS.has(launches.exe) && launches.exe !== "npx" && launches.exe !== "bunx";
  }
  if (isPackageManager(exe)) {
    if (sub === "test") return true;
    if (launches?.exe === "vitest") return isVitestRunEligible(argv.slice(launches.at + 1));
    return script !== undefined && isEligiblePackageScript(script.name, mode);
  }
  return !mayEmit(exe, argv.slice(1));
}

function normalizeCommandForKey({ argv, exe }: Invocation): string[] {
  const out = [exe];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--parallel=") || a.startsWith("--maxWorkers=") || a.startsWith("--max-workers=")) continue;
    if (a === "--parallel" || a === "--maxWorkers" || a === "--max-workers") { i++; continue; }
    out.push(a);
  }
  return out;
}

const VOLATILE_ENV = [
  /^(PWD|OLDPWD|SHLVL|_|PATH|MANPATH|INFOPATH|FPATH|PAGER|GIT_PAGER|GH_PAGER|MISE_SHELL|NO_COLOR|FORCE_COLOR|LINES|COLUMNS|DISPLAY|WINDOWID|STY|GIT_EDITOR|COLORTERM|TMPDIR|NODE_COMPILE_CACHE|AI_AGENT|COREPACK_ENABLE_AUTO_PIN)$/,
  /^(LaunchInstanceID|SECURITYSESSIONID|OSLogRateLimit|MallocNanoZone|COMMAND_MODE)$/,
  /^(__MISE_|__CF|XPC_|TERM|ITERM|TMUX|SSH_|VSCODE_|PROCTOR_|CLAUDE|CODEX|T3CODE|T3_|MCP_|ANTIGRAVITY_|AGY_|GEMINI_)/,
  /SESSION|TOKEN|AUTHORIZATION|_PID$|SOCK(ET)?$/i,
];
const DEFAULT_UTF8_LOCALE = /^(?:C\.UTF-?8|UTF-?8|POSIX)$/i;

export function envForKey(env: NodeJS.ProcessEnv = process.env): string {
  return Object.keys(env)
    .filter((name) => {
      const val = env[name];
      if (val === undefined) return false;
      if ((name === "LC_ALL" || name === "LC_CTYPE") && DEFAULT_UTF8_LOCALE.test(val)) return false;
      return !VOLATILE_ENV.some((pattern) => pattern.test(name));
    })
    .sort()
    .map((name) => `${name}=${env[name]}`)
    .join("\0");
}

/**
 * The commits a diff-scoped script may compare with: origin's default branch, main, and any branch
 * its arguments name. What it selects changes when one moves, though the worktree doesn't.
 */
function comparedCommits(inv: Invocation, worktree: string): string {
  const dirs = findGitDirs(worktree);
  if (!dirs) return "";
  const named = inv.argv.flatMap((word) => word.split(/\.{2,3}|=/)).filter((word) => /^[\w][\w./-]*$/.test(word) && !word.includes(".."));
  const refs = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/heads/main", ...named.flatMap((word) => [`refs/remotes/${word}`, `refs/heads/${word}`])];
  return refs.map((ref) => readRef(ref, dirs) ?? "").join(",");
}

export type WorktreeSnap = Awaited<ReturnType<typeof worktreeSnapshot>>;

export function casKeyFromSnapshot({
  inv, cwd, place, tier = "inner", env = process.env, runtime, snapshot,
}: {
  inv: Invocation; cwd: string; place: GitPlace; tier?: GateTier; env?: NodeJS.ProcessEnv; runtime: string; snapshot: WorktreeSnap;
}): VerdictKey | undefined {
  if (!snapshot.treeHash) return undefined;
  const worktree = realpathSync(place.worktree);
  const relCwd = path.relative(worktree, realpathSync(cwd)).split(path.sep).join("/") || ".";
  const h = createHash("sha256");
  h.update(`proctor-cas:v4\nrepo:${place.repo}\ncwd:${relCwd}\ntier:${tier}\nruntime:${runtime}\n`);
  h.update(`cmd:${JSON.stringify(normalizeCommandForKey(inv))}\ntree:${snapshot.treeHash}\nhead:${snapshot.head}\nignored:${snapshot.ignoredHash}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  if (isDiffScoped(inv)) h.update(`against:${comparedCommits(inv, worktree)}\n`);
  return verdictKeyOf(h);
}

export async function computeCasKey({
  inv, cwd, place, tier = "inner", env = process.env, remote, snapshot,
}: {
  inv: Invocation; cwd: string; place: GitPlace | undefined; tier?: GateTier;
  env?: NodeJS.ProcessEnv; remote?: string; snapshot?: WorktreeSnap;
}): Promise<VerdictKey | undefined> {
  if (!place?.worktree) return undefined;
  const worktree = realpathSync(place.worktree);
  try {
    const [snap, runtime] = await Promise.all([
      snapshot ?? worktreeSnapshot(worktree, env, place),
      remote === undefined ? runtimeVersionOf(inv.argv[0] ?? "", { exe: inv.exe, env }) : `remote ${remote}`,
    ]);
    return casKeyFromSnapshot({ inv, cwd, place, tier, env, runtime, snapshot: snap });
  } catch {
    return undefined;
  }
}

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
type CasVerdict = Omit<VerdictHeader, "stdoutBytes" | "stderrBytes"> & { stdout: Buffer; stderr: Buffer };

const verdictFile = (dir: string, key: VerdictKey) => path.join(dir, `${key}.verdict`);
export const dropVerdict = (dir: string, key: VerdictKey): void => rmSync(verdictFile(dir, key), { force: true });
export const runClaimFile = (dir: string, key: VerdictKey): string => path.join(dir, `${key}.running`);

export function readVerdict(dir: string, key: VerdictKey): CasVerdict | undefined {
  let bytes: Buffer;
  try { bytes = readFileSync(verdictFile(dir, key)); } catch { return undefined; }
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
  if (verdict.exit !== 0 || verdict.stdout.length > MAX_VERDICT_STREAM_BYTES || verdict.stderr.length > MAX_VERDICT_STREAM_BYTES) return false;
  const header: VerdictHeader = {
    v: 2, key, cmd: verdict.cmd, repo: verdict.repo, tier: verdict.tier, exit: 0,
    ms: verdict.ms, at: verdict.at ?? new Date().toISOString(),
    stdoutBytes: verdict.stdout.length, stderrBytes: verdict.stderr.length,
  };
  try {
    writeAtomic(verdictFile(dir, key), Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), verdict.stdout, verdict.stderr]));
    return true;
  } catch {
    return false;
  }
}

const namesIn = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

export function verdictStats(dir: string): { count: number; totalBytes: number; dir: string } {
  if (!existsSync(dir)) return { count: 0, totalBytes: 0, dir };
  let count = 0, totalBytes = 0;
  for (const name of namesIn(dir)) {
    try {
      totalBytes += statSync(path.join(dir, name)).size;
      if (name.endsWith(".verdict")) count++;
    } catch { /* concurrent removal */ }
  }
  return { count, totalBytes, dir };
}

export function clearVerdicts(dir: string): number {
  let removed = 0;
  const clear = (at: string) => {
    for (const name of namesIn(at)) {
      if (name.includes(".running") || name === "rts-claims") continue;
      const full = path.join(at, name);
      if (name === "vitest-pkg") { clear(full); continue; }
      if (name === "rts-verdicts") removed += namesIn(full).filter((e) => e.endsWith(".json")).length;
      else if (name.endsWith(".verdict")) removed++;
      rmSync(full, { recursive: true, force: true });
    }
  };
  clear(dir);
  return removed;
}

export function pruneLogs(logsDir: string, { maxAgeMs, everyMs, now = Date.now() }: { maxAgeMs: number; everyMs: number; now?: number }): void {
  const marker = path.join(logsDir, ".pruned");
  try { if (now - statSync(marker).mtimeMs < everyMs) return; } catch { /* prune now */ }
  try {
    const cutoff = now - maxAgeMs;
    for (const name of readdirSync(logsDir)) {
      if (name.endsWith(".log") && Number.parseInt(name, 10) < cutoff) rmSync(path.join(logsDir, name), { force: true });
    }
    writeFileSync(marker, "");
  } catch { /* best effort */ }
}
