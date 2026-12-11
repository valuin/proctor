// Remote lane: decides when a job leaves this machine (asked for with --remote, or a heavy job
// that would wait here), and hands it to the user's remote program as `<program> <worktree> -- <argv...>`.
// How the program reaches its machine and keeps the worktree there in sync is its own business.
// `<program> --runtime <worktree> -- <bin>` asks it to name that machine and `<bin>`'s version there,
// which is what a remote verdict is keyed on.

import { spawn } from "node:child_process";
import path from "node:path";

import { countHeldSlots, hasQueuedWaiters } from "./slots.js";

/** A remote program's exit code for "the job never started there": proctor may run it here instead. */
export const NOT_STARTED = 75;

/** @type {import("./remote.d.ts").remoteReasonOf} */
export function remoteReasonOf({ repo, lane, asked = false, brief = false, heavyRoot, cap, env = process.env }) {
  if (!env.PROCTOR_REMOTE) return undefined;
  // PROCTOR_REMOTE_REPOS narrows the lane to those repos; unset, every repo can use it.
  const repos = env.PROCTOR_REMOTE_REPOS?.split(",").map((r) => r.trim());
  if (repos && !repos.includes(repo)) return undefined;
  if (asked) return "asked";
  if (lane !== "heavy") return undefined;
  if (env.PROCTOR_REMOTE_FORCE === "1") return "forced";
  if (brief) return undefined;
  if (hasQueuedWaiters(heavyRoot)) return "queued";
  const n = cap();
  return n !== undefined && countHeldSlots(heavyRoot) >= n ? "full" : undefined;
}

/** @type {import("./remote.d.ts").remoteArgvOf} */
export function remoteArgvOf(argv) {
  const bin = argv[0] ?? "";
  return path.isAbsolute(bin) ? [path.basename(bin), ...argv.slice(1)] : argv;
}

/** @type {import("./remote.d.ts").remoteRuntime} */
export function remoteRuntime({ program, worktree, bin }) {
  const child = spawn(program, ["--runtime", worktree, "--", bin], { stdio: ["ignore", "pipe", "inherit"] });
  /** @type {Buffer[]} */
  const out = [];
  child.stdout.on("data", (/** @type {Buffer} */ chunk) => out.push(chunk));
  return new Promise((resolve) => {
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      const line = Buffer.concat(out).toString("utf8").split("\n")[0]?.trim();
      resolve(code === 0 && line ? line : undefined);
    });
  });
}

/** @type {import("./remote.d.ts").runRemote} */
export function runRemote({ program, worktree, cwd, argv, cacheDir, piped = false }) {
  const started = Date.now();
  const child = spawn(program, [worktree, "--", ...argv], {
    stdio: piped ? ["inherit", "pipe", "pipe"] : "inherit",
    env: { ...process.env, PROCTOR_REMOTE_CWD: path.relative(worktree, cwd), PROCTOR_REMOTE_CACHE: cacheDir },
  });
  const done = new Promise((resolve) => {
    child.on("error", (error) => {
      process.stderr.write(`[proctor] ${program}: ${error.message}\n`);
      resolve({ exit: 127, signal: null, ms: Date.now() - started });
    });
    child.on("close", (code, signal) => resolve({ exit: code ?? 1, signal, ms: Date.now() - started }));
  });
  return { child, done };
}
