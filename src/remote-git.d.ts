/** Quotes one word for a POSIX shell. */
export declare function shq(s: string): string;

/**
 * The SSH command with the options that keep one connection per host open between runs
 * (`PROCTOR_REMOTE_SSH`, default `ssh`; `PROCTOR_REMOTE_PERSIST`, default `10m`).
 */
export declare function sshArgv(env?: NodeJS.ProcessEnv): string[];

/**
 * Given `git rev-list --parents` output for the commits to send, the commits that have a parent
 * outside that set: where the remote's history ends.
 */
export declare function shallowTails(revListParents: string): string[];

/** What the remote confirmed it holds after the last run. */
export type Synced = { tree: string; sha: string };

/**
 * What to send for a snapshot. `none`: the remote has the tree. `loose`: HEAD stayed, so only the
 * tree's new objects go, as a thin pack against the last tree. `pack`: HEAD moved or nothing is
 * known. With `pushed` (a commit origin has), the remote fetches that from origin itself and only
 * the commits after it go, with `fetch` set to it; without, HEAD's history down to `tails` goes too.
 * `revs` is the input for `git pack-objects --revs`.
 */
export declare function planSync(args: { last: Synced | undefined; tree: string; sha: string; tails: string[]; pushed?: string }): {
  mode: "none" | "loose" | "pack";
  revs: string;
  fetch: string;
};

/**
 * The newest commit in HEAD's history that origin has, judged by HEAD's upstream on origin and
 * origin's default branch, with origin's URL. Both empty when there is no origin or no such commit.
 */
export declare function pushedBase(worktree: string): Promise<{ sha: string; url: string }>;

/**
 * The shell command the remote runs in `dir`. It reads the pack from stdin, checks `tree` out,
 * moves HEAD to `sha`, runs `bun install` when bun.lock or a package.json changed, prints
 * `PROCTOR-LINK ok` and runs `argv` from `cwd`. With `slots` a number or `auto` (a quarter of
 * the host's cores), it first waits for one of that many host-wide slots, printing
 * `PROCTOR-LINK wait` each second.
 * It prints `PROCTOR-LINK resync` and exits 96 when it lacks the tree `base` the pack builds on.
 * With `fetch`, it first fetches that commit from `url` (history cut at 30 commits) unless it has
 * it, and prints `PROCTOR-LINK nofetch` and exits 95 when that fails. It prints `PROCTOR-LINK recv`
 * just before it reads the pack.
 */
export declare function remoteCommand(args: {
  dir: string;
  base: string | undefined;
  tree: string;
  sha: string;
  mode: "none" | "loose" | "pack";
  tails: string[];
  slots: string;
  cwd: string;
  fetch?: string;
  url?: string;
  argv: string[];
}): string;

/**
 * Writes the working tree of `worktree` as a git tree object and returns its id: tracked and
 * untracked files plus the gitignored inputs (`ignoredInputs` in cas.js). The worktree's own
 * index is left alone; the one built here is kept in `indexFile` for the next call.
 */
export declare function snapshotTree(args: { worktree: string; indexFile: string }): Promise<string>;
