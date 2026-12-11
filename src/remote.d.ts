/**
 * The exit code a remote program gives when the job never started on the remote machine (it did not
 * answer, or the upload took too long). Proctor then runs a job it sent on its own (not `--remote`) here.
 */
export declare const NOT_STARTED: 75;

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
export declare function remoteReasonOf(args: {
  repo: string;
  lane: import("./runs.d.ts").Lane;
  asked?: boolean;
  brief?: boolean;
  heavyRoot: string;
  cap: () => number | undefined;
  env?: NodeJS.ProcessEnv;
}): RemoteReason | undefined;

/**
 * The command as the remote machine runs it. The shims name the real tool by its path on this
 * machine, which the remote doesn't have, so a first word that is an absolute path goes by its name.
 */
export declare function remoteArgvOf(argv: string[]): string[];

/**
 * Runs `<program> --runtime <worktree> -- <bin>` and returns the first line it prints, which names
 * the remote machine and `bin`'s version there. Undefined when the program fails or prints nothing.
 */
export declare function remoteRuntime(args: { program: string; worktree: string; bin: string }): Promise<string | undefined>;

/**
 * Runs `<program> <worktree> -- <argv...>`, passing the folder inside the worktree as
 * `PROCTOR_REMOTE_CWD` and a cache folder as `PROCTOR_REMOTE_CACHE`. Its output goes to the
 * terminal, or to `child.stdout` and `child.stderr` when `piped`.
 */
export declare function runRemote(args: {
  program: string;
  worktree: string;
  cwd: string;
  argv: string[];
  cacheDir: string;
  piped?: boolean;
}): {
  child: import("node:child_process").ChildProcess;
  done: Promise<{ exit: number; signal: NodeJS.Signals | null; ms: number }>;
};
