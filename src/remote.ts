// Remote lane: decides when a job leaves this machine (see `RemoteReason`), and hands it to the
// user's remote program as `<program> <worktree> -- <argv...>`.
// How the program reaches its machine and keeps the worktree there in sync is its own business.
// `<program> --runtime <worktree> -- <bin>` asks it to name that machine and `<bin>`'s version there,
// which is what a remote verdict is keyed on.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { configOf, type Lane } from "./config.ts";
import type { Invocation } from "./invocation.ts";
import { runId } from "./runs.ts";
import { countHeldSlots, hasQueuedWaiters } from "./slots.js";
import { readJson, writeAtomic } from "./store.ts";

/**
 * The exit code a remote program gives when the job never started on the remote machine. Proctor
 * then runs a job it sent on its own (not `--remote`) here.
 */
export const NOT_STARTED = 75;

// Optional adapter receipt. Only bounded protocol facts cross into runs.jsonl.
const ms = v.pipe(v.number(), v.integer(), v.minValue(0));
export const RemoteReport = v.object({
  stage: v.picklist(["connect", "snapshot", "sync", "install", "slot", "worktree", "execution"]),
  reason: v.optional(v.picklist(["unreachable", "resync", "nofetch", "nobin", "lost", "slow", "silent", "install", "setup"])),
  missingExecutable: v.optional(v.literal(true)),
  connectMs: ms,
  snapshotMs: ms,
  startupMs: ms,
  executionMs: v.optional(ms),
  retries: v.array(v.picklist(["resync", "nofetch", "lost"])),
  slotWaitMs: ms,
  worktreeWaitMs: ms,
  adapterDigest: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
  osboxIdleMs: v.optional(v.pipe(ms, v.minValue(30_000), v.maxValue(86_400_000))),
  mode: v.optional(v.picklist(["pack", "loose", "none"])),
});
export type RemoteReport = v.InferOutput<typeof RemoteReport>;
export type RemoteResult = {
  attemptId: string;
  exit: number;
  signal: NodeJS.Signals | null;
  ms: number;
  remoteReport?: RemoteReport;
};

export type CooldownScope = "adapter" | "command" | "executable";

// Only a confirmed missing direct executable applies to other argument lists.
// A wrapper can change the program (or PATH) on every invocation.
// Unknown startup failures and transport loss still back off the shared adapter.
export function remoteCooldown(home: string, program: string, host: string | undefined, cwd: string, argv: string[]) {
  const file = (...scope: unknown[]) => {
    const key = createHash("sha256").update(JSON.stringify([program, host, ...scope])).digest("hex");
    return path.join(home, "remote", key + ".retry");
  };
  const active = (path: string) => (readJson(path, v.number()) ?? 0) > Date.now();
  return {
    active: (): CooldownScope | undefined => {
      if (active(file())) return "adapter";
      if (active(file(cwd, argv))) return "command";
      if (active(file(cwd, "executable", argv[0]))) return "executable";
    },
    record: ({ exit, signal, remoteReport }: RemoteResult) => {
      if (signal || (exit !== NOT_STARTED && exit !== 255)) return;
      const missing = exit === NOT_STARTED && remoteReport?.reason === "nobin";
      const target = !missing ? file() : remoteReport.missingExecutable ? file(cwd, "executable", argv[0]) : file(cwd, argv);
      writeAtomic(target, String(Date.now() + 60_000));
    },
  };
}

/**
 * Why a job runs remotely: `proctor run --remote` (any lane), an e2e run of a repo in
 * `PROCTOR_REMOTE_E2E`, or for a heavy job, `PROCTOR_REMOTE_FORCE=1`, others already queued,
 * every slot held, or a host that `PROCTOR_REMOTE_IDLE` says is up and idle.
 */
export type RemoteReason = "asked" | "e2e" | "forced" | "queued" | "full" | "idle";

/**
 * Whether a job in `repo` should run on the remote program instead of here.
 * Needs `PROCTOR_REMOTE` set, even when `asked`. When `PROCTOR_REMOTE_REPOS` is set, `repo` must be in it.
 * `cap` returns the heavy lane's current slot count, or undefined when slots are off.
 * A `brief` job (seconds of work: a `bun test` that names one or two test files) leaves only when
 * asked or forced: here the per-file cache may answer it, and short tests take the fast lane.
 * An `e2e` run of a repo `PROCTOR_REMOTE_E2E` names (or every repo, with `all`) leaves in any lane.
 * `e2eRoot` holds the slots e2e runs take before a heavy one, so an e2e run that would wait there leaves too.
 * `idle` is asked last, only for a heavy job that would otherwise run here and is not an e2e run.
 */
export function remoteReasonOf({
  repo,
  lane,
  asked = false,
  brief = false,
  e2e = false,
  heavyRoot,
  e2eRoot,
  cap,
  idle,
  env = process.env,
}: {
  repo: string;
  lane: Lane;
  asked?: boolean;
  brief?: boolean;
  e2e?: boolean;
  heavyRoot: string;
  e2eRoot?: string;
  cap: () => number | undefined;
  idle?: () => boolean;
  env?: NodeJS.ProcessEnv;
}): RemoteReason | undefined {
  const config = configOf(env);
  if (!config.PROCTOR_REMOTE) return undefined;
  // PROCTOR_REMOTE_REPOS narrows the lane to those repos; unset, every repo can use it.
  if (config.PROCTOR_REMOTE_REPOS && !config.PROCTOR_REMOTE_REPOS.includes(repo)) return undefined;
  if (asked) return "asked";
  const e2eRepos = config.PROCTOR_REMOTE_E2E;
  if (e2e && (e2eRepos?.includes("all") || e2eRepos?.includes(repo))) return "e2e";
  if (lane !== "heavy") return undefined;
  if (config.PROCTOR_REMOTE_FORCE) return "forced";
  if (brief) return undefined;
  if (hasQueuedWaiters(heavyRoot)) return "queued";
  const n = cap();
  if (n !== undefined && countHeldSlots(heavyRoot) >= n) return "full";
  // An e2e run first waits for one of its own slots, outside the heavy lane's queue.
  if (n !== undefined && e2e && e2eRoot && config.PROCTOR_E2E_SLOTS > 0) {
    if (hasQueuedWaiters(e2eRoot)) return "queued";
    if (countHeldSlots(e2eRoot) >= config.PROCTOR_E2E_SLOTS) return "full";
  }
  // A host that is up and idle with paid time left takes heavy work for free. An e2e run the host
  // isn't named for stays here: it may need a browser only this machine has.
  if (e2e) return undefined;
  return idle?.() ? "idle" : undefined;
}

/**
 * Runs `command` (`PROCTOR_REMOTE_IDLE`) and says whether it exited 0 within 3 s: the host is up and
 * idle with paid time left, so a heavy job sent there costs nothing more. False when unset.
 */
export function remoteIsIdle(command: string | undefined): boolean {
  if (!command) return false;
  return spawnSync("/bin/sh", ["-c", command], { stdio: "ignore", timeout: 3000 }).status === 0;
}

/**
 * The command as the remote machine runs it. The shims name the real tool by its path on this
 * machine, which the remote doesn't have, so a first word that is an absolute path (`/opt/bin/bun`,
 * `C:\bun\bun.exe`) goes by the file it names: `bun`, since Windows drops case and extension.
 */
export function remoteArgvOf({ argv, exe }: Invocation): string[] {
  return path.win32.isAbsolute(argv[0] ?? "") ? [exe, ...argv.slice(1)] : argv;
}

/** Match the executable as sent, never words inside a shell script or the
 * basename of a repository-relative path. Only unwrap unambiguous env forms. */
export function localOnly(inv: Invocation, names: string[]): boolean {
  const argv = remoteArgvOf(inv);
  let i = 0;
  if (argv[0] === "env" && !names.includes("env")) {
    i++;
    while (argv[i]?.startsWith("-")) {
      const flag = argv[i++];
      if (flag === "--") break;
      if (flag === "-u" || flag === "--unset") i++;
      else if (flag !== "-i" && flag !== "--ignore-environment") return false;
    }
    while (/^[A-Za-z_]\w*=/.test(argv[i] ?? "")) i++;
  }
  const bin = argv[i];
  return Boolean(bin && names.includes(path.isAbsolute(bin) ? path.basename(bin) : bin));
}

/**
 * Runs `<program> --runtime <worktree> -- <bin>` and returns the first line it prints, which names
 * the remote machine and `bin`'s version there. Undefined when the program fails or prints nothing.
 */
export function remoteRuntime({ program, worktree, bin }: { program: string; worktree: string; bin: string }): Promise<string | undefined> {
  const child = spawn(program, ["--runtime", worktree, "--", bin], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, TRACEPARENT: `00-${runId}-${randomBytes(8).toString("hex")}-01` },
  });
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
 * terminal, or to `child.stdout` and `child.stderr` when `piped`. SIGINT, SIGTERM and SIGHUP go
 * to the program until it exits.
 */
export function runRemote({
  program,
  worktree,
  cwd,
  argv,
  cacheDir,
  testCount,
  piped = false,
}: {
  program: string;
  worktree: string;
  cwd: string;
  argv: string[];
  cacheDir: string;
  /** Size of this Playwright test list, including a smaller retry list. */
  testCount?: number;
  piped?: boolean;
}): {
  child: ChildProcess;
  done: Promise<RemoteResult>;
} {
  const attemptId = randomBytes(8).toString("hex");
  const report = path.resolve(cacheDir, attemptId + ".report");
  const started = performance.now();
  const child = spawn(program, [worktree, "--", ...argv], {
    stdio: piped ? ["inherit", "pipe", "pipe"] : "inherit",
    env: {
      ...process.env, PROCTOR_REMOTE_CWD: path.relative(worktree, cwd), PROCTOR_REMOTE_CACHE: cacheDir,
      PROCTOR_REMOTE_TEST_COUNT: testCount?.toString(),
      TRACEPARENT: `00-${runId}-${attemptId}-01`, PROCTOR_REMOTE_REPORT: report,
    },
  });
  // A signal goes to the program, which stops the job on the host, and this process waits for it
  // to exit so the run is still logged. Without this, the default action ends proctor at once.
  const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of forwarded) process.on(signal, forward);
  const done = new Promise<RemoteResult>((resolve) => {
    const settle = (exit: number, signal: NodeJS.Signals | null) => {
      for (const s of forwarded) process.off(s, forward);
      const ms = Math.round(performance.now() - started);
      let remoteReport;
      try {
        remoteReport = readJson(report, RemoteReport);
        rmSync(report, { force: true });
      } catch { /* Reporting cannot change the adapter result. */ }
      resolve({ attemptId, exit, signal, ms, remoteReport });
    };
    child.on("error", (error) => {
      process.stderr.write(`[proctor] ${program}: ${error.message}\n`);
      settle(127, null);
    });
    child.on("close", (code, signal) => settle(code ?? 1, signal));
  });
  return { child, done };
}
