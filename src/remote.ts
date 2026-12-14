// Remote lane: decides when a job leaves this machine (asked for with --remote, or a heavy job
// that would wait here), and hands it to the user's remote program as `<program> <worktree> -- <argv...>`.
// How the program reaches its machine and keeps the worktree there in sync is its own business.
// `<program> --runtime <worktree> -- <bin>` asks it to name that machine and `<bin>`'s version there,
// which is what a remote verdict is keyed on.

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { configOf, type Lane } from "./config.ts";
import { countHeldSlots, hasQueuedWaiters } from "./slots.js";

/**
 * The exit code a remote program gives when the job never started on the remote machine (it did not
 * answer, or the upload took too long). Proctor then runs a job it sent on its own (not `--remote`) here.
 */
export const NOT_STARTED = 75;

/**
 * Why a job runs remotely: `proctor run --remote` (any lane), or for a heavy job,
 * `PROCTOR_REMOTE_FORCE=1`, others already queued, or every slot held.
 */
export type RemoteReason = "asked" | "forced" | "queued" | "full";

/**
 * Whether a job in `repo` should run on the remote program instead of here.
 * Needs `PROCTOR_REMOTE` set, even when `asked`. When `PROCTOR_REMOTE_REPOS` is set, `repo` must be in it.
 * `cap` returns the heavy lane's current slot count, or undefined when slots are off.
 * A `brief` job (seconds of work: a `bun test` that names one or two test files) leaves only when
 * asked or forced: here the per-file cache may answer it, and short tests take the fast lane.
 */
export function remoteReasonOf({
  repo,
  lane,
  asked = false,
  brief = false,
  heavyRoot,
  cap,
  env = process.env,
}: {
  repo: string;
  lane: Lane;
  asked?: boolean;
  brief?: boolean;
  heavyRoot: string;
  cap: () => number | undefined;
  env?: NodeJS.ProcessEnv;
}): RemoteReason | undefined {
  const config = configOf(env);
  if (!config.PROCTOR_REMOTE) return undefined;
  // PROCTOR_REMOTE_REPOS narrows the lane to those repos; unset, every repo can use it.
  if (config.PROCTOR_REMOTE_REPOS && !config.PROCTOR_REMOTE_REPOS.includes(repo)) return undefined;
  if (asked) return "asked";
  if (lane !== "heavy") return undefined;
  if (config.PROCTOR_REMOTE_FORCE) return "forced";
  if (brief) return undefined;
  if (hasQueuedWaiters(heavyRoot)) return "queued";
  const n = cap();
  return n !== undefined && countHeldSlots(heavyRoot) >= n ? "full" : undefined;
}

/**
 * The command as the remote machine runs it. The shims name the real tool by its path on this
 * machine, which the remote doesn't have, so a first word that is an absolute path goes by its name.
 */
export function remoteArgvOf(argv: string[]): string[] {
  const bin = argv[0] ?? "";
  return path.isAbsolute(bin) ? [path.basename(bin), ...argv.slice(1)] : argv;
}

/**
 * Runs `<program> --runtime <worktree> -- <bin>` and returns the first line it prints, which names
 * the remote machine and `bin`'s version there. Undefined when the program fails or prints nothing.
 */
export function remoteRuntime({ program, worktree, bin }: { program: string; worktree: string; bin: string }): Promise<string | undefined> {
  const child = spawn(program, ["--runtime", worktree, "--", bin], { stdio: ["ignore", "pipe", "inherit"] });
  const out: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  return new Promise<string | undefined>((resolve) => {
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      const line = Buffer.concat(out).toString("utf8").split("\n")[0]?.trim();
      resolve(code === 0 && line ? line : undefined);
    });
  });
}

/**
 * Runs `<program> <worktree> -- <argv...>`, passing the folder inside the worktree as
 * `PROCTOR_REMOTE_CWD` and a cache folder as `PROCTOR_REMOTE_CACHE`. Its output goes to the
 * terminal, or to `child.stdout` and `child.stderr` when `piped`.
 */
export function runRemote({
  program,
  worktree,
  cwd,
  argv,
  cacheDir,
  piped = false,
}: {
  program: string;
  worktree: string;
  cwd: string;
  argv: string[];
  cacheDir: string;
  piped?: boolean;
}): {
  child: ChildProcess;
  done: Promise<{ exit: number; signal: NodeJS.Signals | null; ms: number }>;
} {
  const started = Date.now();
  const child = spawn(program, [worktree, "--", ...argv], {
    stdio: piped ? ["inherit", "pipe", "pipe"] : "inherit",
    env: { ...process.env, PROCTOR_REMOTE_CWD: path.relative(worktree, cwd), PROCTOR_REMOTE_CACHE: cacheDir },
  });
  const done = new Promise<{ exit: number; signal: NodeJS.Signals | null; ms: number }>((resolve) => {
    child.on("error", (error) => {
      process.stderr.write(`[proctor] ${program}: ${error.message}\n`);
      resolve({ exit: 127, signal: null, ms: Date.now() - started });
    });
    child.on("close", (code, signal) => resolve({ exit: code ?? 1, signal, ms: Date.now() - started }));
  });
  return { child, done };
}
