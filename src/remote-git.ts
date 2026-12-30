#!/usr/bin/env node
// A PROCTOR_REMOTE program: runs a job on another machine over one shared SSH connection.
//
//   remote-git <worktree> -- <command...>
//   remote-git --runtime <worktree> -- <bin>
//
// The worktree travels as git objects. Each run snapshots the working tree as a tree object
// (tracked and untracked files, plus the gitignored inputs proctor-cas keys on), sends only the
// objects the remote lacks since the last run, and checks that tree out in
// ~/proctor/<repo>/<worktree name> on PROCTOR_REMOTE_HOST. When HEAD moved, the remote fetches the
// newest commit origin has from origin itself (history cut at 30 commits, or deeper to reach where
// HEAD left a sent branch), along with any older commit HEAD's own commits branch off from, such as
// the base of a branch merged in, and only the commits after those go from here.
// It fetches, and installs dependencies from git, with the token
// PROCTOR_REMOTE_TOKEN prints, when that is set, or else with its own credentials; a remote that can't fetch gets HEAD and its
// last 30 commits from here instead. `bun install` runs only when bun.lock or a package.json
// changed. All of it and the command share one SSH command on a connection kept open between runs,
// so a run costs one round trip on top of the job, and one to three more when it made files to copy
// back (src/remote-files.ts). The remote also gets the refs a job may compare HEAD with (`branchRefs`),
// with the history between them. One job at a time runs in each remote worktree,
// and only so many at once on the host: a job past that waits there for a slot.
//
// The job reads no input: its stdin carries the objects, then a line every few seconds while this
// end is alive. When that input ends, or goes quiet for 30s, the remote stops the job and
// everything it started, so a dropped connection leaves nothing running there to hold the worktree.
// Exits with the command's exit code, or 75 when the job never started there: the host did not
// answer or could not set the worktree up, the upload took too long, the link went silent before the
// job started, or the program the job runs is not on the host. A link that goes silent while the job
// runs ends the run with 124, naming the stage it went silent in.
// With --runtime it syncs nothing and prints one line naming the host, its OS and <bin>'s
// version there, which proctor keys the run's cached pass on.
//
//   PROCTOR_REMOTE_HOST          SSH host to run on (required); the remote needs git and flock
//   PROCTOR_REMOTE_RUNTIME_HOST  host label printed by --runtime (default: PROCTOR_REMOTE_HOST), for pooled hosts sharing verdicts
//   PROCTOR_REMOTE_SSH           SSH command (default: ssh); must take OpenSSH's -o options
//   PROCTOR_REMOTE_WAKE          command to run once when the host doesn't answer, e.g. to resume a paused VM
//   PROCTOR_REMOTE_PERSIST       how long the shared connection stays open after its last run (default: 10m)
//   PROCTOR_REMOTE_SLOTS         jobs the host runs at once: a whole number, off (or 0), or auto (default: a quarter of its cores)
//   PROCTOR_REMOTE_FETCH=off     send pushed commits from here too, instead of the remote fetching them
//   PROCTOR_REMOTE_TOKEN         command run here as `<command> <origin url>` that prints a token for
//                                the remote's fetch and for `bun install`'s git dependencies (ssh URLs
//                                for the origin's host go over https), e.g. scripts/github-app-token;
//                                empty output means the remote's own credentials. The token reaches the
//                                remote over the SSH connection and is never written there.
//   PROCTOR_REMOTE_UPLOAD_LIMIT  seconds the upload may take once the remote reads it (default: 60; 0 for no limit)
//   PROCTOR_REMOTE_SILENT_LIMIT  seconds a run may go without a byte from the host, outside the wait for a slot,
//                                before it is stopped (default: 900; 0 or off for no limit)
//   PROCTOR_REMOTE_FILES=off     leave the files a run changed or created on the host, instead of copying them back
//   PROCTOR_REMOTE_FILES_LIMIT   megabytes of report files that come back; over it they stay there (default: 100)
//   PROCTOR_REMOTE_TIMING=1      print how long connecting, the snapshot, the sync and the job took
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as v from "valibot";

import { type Config, configOf } from "./config.ts";
import { readPackage } from "./command.ts";
import { git as gitRaw, ignoredInputs } from "./hash.ts";
import { bringBack, COLLECT, type Collected, withoutFilesLine } from "./remote-files.ts";
import { proctorBuild } from "./runs.ts";
import { NOT_STARTED, type RemoteReport } from "./remote.ts";
import { readJson, writeAtomic } from "./store.ts";

const HISTORY_DEPTH = 30;
/** A ref further from HEAD than this many commits is not sent: its history would outweigh the job. */
const REF_DEPTH = 500;
const HEADER = "PROCTOR-LINK ";
/** Once the job runs, this end writes a line this often; the remote stops a job whose lines stop for QUIET_S. */
const BEAT_MS = 5000;
const QUIET_S = 30;

/** The remote script's exit code when git failed there before the job, on a full disk for one. */
const SETUP_FAILED = 97;
/** Below this much free disk, the remote removes worktrees nobody uses before it takes a run: 2 GiB. */
const LOW_DISK_KB = 2 * 1024 * 1024;

/** What the remote confirmed it holds after the last run. */
type Synced = { tree: string; sha: string; refs?: string };

/** A branch the remote gets beside HEAD. `base` is where HEAD left it; `pushed` when origin has its commit. */
type BranchRef = { name: string; sha: string; base: string; pushed: boolean };

/** Quotes one word for a POSIX shell. */
export const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The SSH command with the options that keep one connection per host open between runs
 * (`PROCTOR_REMOTE_SSH`, default `ssh`; `PROCTOR_REMOTE_PERSIST`, default `10m`).
 */
function sshArgv({ PROCTOR_REMOTE_SSH, PROCTOR_REMOTE_PERSIST }: Config): string[] {
  // Under /tmp, not the cache folder: a unix socket path holds about 100 bytes, and ssh adds 17 of its own.
  const muxDir = `/tmp/proctor-${process.getuid?.() ?? "mux"}`;
  mkdirSync(muxDir, { recursive: true, mode: 0o700 });
  return [
    ...PROCTOR_REMOTE_SSH.split(/\s+/).filter(Boolean),
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${muxDir}/%C`,
    "-o", `ControlPersist=${PROCTOR_REMOTE_PERSIST}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=2",
  ];
}

/**
 * The commits among `sha`'s newest `HISTORY_DEPTH` that have a parent outside them. The remote
 * lists them in `.git/shallow`, so its history ends there.
 */
export function shallowTails(revListParents: string): string[] {
  const rows = revListParents.split("\n").filter(Boolean).map((row) => row.split(" "));
  const inside = new Set(rows.map((row) => row[0]));
  return rows.filter((row) => row.slice(1).some((parent) => !inside.has(parent))).map((row) => row[0]!);
}

/**
 * The commits origin has that a pack of `sha` without `pushed`'s history builds on: `pushed`, then
 * each other commit HEAD's own commits have as a parent. A merge of a branch made from an older
 * base has that base among them, which can lie deeper under `pushed` than the remote fetches.
 */
export function pushedEdges(revListBoundary: string, pushed: string): string[] {
  const edges = revListBoundary.split("\n").filter((line) => line.startsWith("-")).map((line) => line.slice(1));
  return [pushed, ...edges.filter((edge) => edge !== pushed)];
}

/**
 * What to send for a snapshot, given what the remote confirmed last time.
 * `none`: it has the tree already. `loose`: HEAD stayed, so the tree's new objects go as a thin
 * pack against the last tree. `pack`: HEAD moved or nothing is known, so HEAD's history goes too.
 * `refs` names the branches that go along and `tips` those of their commits origin lacks; a branch
 * that moved counts like HEAD moving. With `pushed` (commits origin has, from `pushedEdges`), the
 * remote fetches those from origin itself and only the commits after them go, with `fetch` naming
 * them; without, HEAD's history down to `tails` goes too. `revs` is the input for
 * `git pack-objects --revs`.
 */
export function planSync({
  last,
  tree,
  sha,
  tails,
  pushed = [],
  refs = "",
  tips = [],
}: {
  last: Synced | undefined;
  tree: string;
  sha: string;
  tails: string[];
  pushed?: string[];
  refs?: string;
  tips?: string[];
}): { mode: "none" | "loose" | "pack"; revs: string; fetch: string } {
  const still = last?.sha === sha && (last.refs ?? "") === refs;
  if (last && still && last.tree === tree) return { mode: "none", revs: "", fetch: "" };
  if (last && still) return { mode: "loose", revs: `${tree}\n^${last.tree}\n`, fetch: "" };
  const known = last ? [`^${last.tree}`] : [];
  // The remote fetches `pushed` from origin itself, so only the commits after them and the tree go.
  // Their trees are named too: a commit that is also HEAD is no edge, so its tree would go otherwise.
  if (pushed.length > 0) {
    const have = pushed.flatMap((commit) => [`^${commit}`, `^${commit}^{tree}`]);
    return { mode: "pack", revs: `${[sha, ...tips, tree, ...have, ...known].join("\n")}\n`, fetch: pushed.join(" ") };
  }
  const lines = [...tails.map((tail) => `--shallow ${tail}`), ...(sha ? [sha] : []), ...tips, tree, ...known];
  return { mode: "pack", revs: `${lines.join("\n")}\n`, fetch: "" };
}

/**
 * The newest commit in HEAD's history that origin has (through HEAD's upstream there, or
 * origin's default branch), and origin's URL. Empty when there is none.
 */
async function pushedBase(worktree: string): Promise<{ sha: string; url: string }> {
  const run = (args: string[]) => git(worktree, args).catch(() => "");
  const url = await run(["remote", "get-url", "origin"]);
  if (!url) return { sha: "", url: "" };
  const upstream = await run(["rev-parse", "--symbolic-full-name", "@{upstream}"]);
  const refs = [...(upstream.startsWith("refs/remotes/origin/") ? [upstream] : []), "refs/remotes/origin/HEAD"];
  const bases = [...new Set((await Promise.all(refs.map((ref) => run(["merge-base", "HEAD", ref])))).filter(Boolean))];
  const [a = "", b] = bases;
  if (!b) return { sha: a, url };
  const aBeforeB = await git(worktree, ["merge-base", "--is-ancestor", a, b]).then(() => true, () => false);
  return { sha: aBeforeB ? b : a, url };
}

/**
 * The branches a job may compare HEAD with: origin's default branch, HEAD's upstream, the local
 * copy of the default branch, and any branch `argv` names (`origin/dev`, `main...HEAD`, `--base=dev`).
 * `head` is the branch origin's HEAD names, if any.
 */
async function branchRefs(worktree: string, argv: string[]): Promise<{ refs: Omit<BranchRef, "base" | "pushed">[]; head: string }> {
  const [listed, upstream] = await Promise.all([
    git(worktree, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/heads", "refs/remotes/origin"]).catch(() => ""),
    git(worktree, ["rev-parse", "--symbolic-full-name", "@{upstream}"]).catch(() => ""),
  ]);
  const shaOf = new Map<string, string>();
  let head = "";
  for (const row of listed.split("\n")) {
    const [name = "", sha = "", target = ""] = row.split(" ");
    if (name === "refs/remotes/origin/HEAD") head = target;
    else if (sha) shaOf.set(name, sha);
  }
  if (!shaOf.has(head)) head = "";
  const main = head || ["main", "master"].map((name) => `refs/remotes/origin/${name}`).find((name) => shaOf.has(name)) || "";
  const locals = main ? [main.replace("refs/remotes/origin/", "refs/heads/")] : ["refs/heads/main", "refs/heads/master"];
  const words = argv.flatMap((word) => word.split(/\.{2,3}|=|\s+/)).flatMap((word) => [word, `refs/remotes/${word}`, `refs/heads/${word}`]);
  const names = [...new Set([main, upstream, ...locals, ...words])].filter((name) => shaOf.has(name));
  return { refs: names.map((name) => ({ name, sha: shaOf.get(name)! })), head };
}

/** Where HEAD left each branch, and how many commits a history has to hold to reach all of those places. */
async function measureRefs(worktree: string, sha: string, found: Omit<BranchRef, "base" | "pushed">[]): Promise<{ refs: BranchRef[]; depth: number }> {
  const run = (args: string[]) => git(worktree, args).catch(() => "");
  const main = found.find((ref) => ref.name.startsWith("refs/remotes/origin/"))?.sha;
  const measured = await Promise.all(
    found.map(async (ref) => {
      const [base, onMain] = await Promise.all([
        run(["merge-base", ref.sha, sha]),
        main ? git(worktree, ["merge-base", "--is-ancestor", ref.sha, main]).then(() => true, () => false) : false,
      ]);
      const counts = await Promise.all([ref.sha, sha].map((tip) => run(["rev-list", "--count", tip, ...(base ? [`^${base}`] : [])])));
      return { ref: { ...ref, base, pushed: onMain || ref.name.startsWith("refs/remotes/origin/") }, depth: 1 + Math.max(...counts.map(Number)) };
    }),
  );
  const near = measured.filter(({ ref, depth }) => {
    if (depth <= REF_DEPTH) return true;
    // A local copy left far behind is no loss when origin's own goes.
    if (!main || !ref.name.startsWith("refs/heads/")) {
      process.stderr.write(`[proctor remote] ${ref.name} is ${depth} commits from HEAD, so the host does not get it\n`);
    }
    return false;
  });
  return { refs: near.map(({ ref }) => ref), depth: Math.max(HISTORY_DEPTH, ...near.map(({ depth }) => depth)) };
}

/**
 * The commits to send, as `git rev-list --parents` rows, when origin can't supply any: HEAD's newest
 * ones, and for each branch everything between it and HEAD with the commits that grew from.
 */
async function historyRows(worktree: string, sha: string, refs: BranchRef[]): Promise<string> {
  const lists = await Promise.all([
    git(worktree, ["rev-list", "--parents", "-n", String(HISTORY_DEPTH), sha]),
    ...refs.map((ref) => git(worktree, ["rev-list", "--parents", "--boundary", sha, ref.sha, ...(ref.base ? [`^${ref.base}`] : [])])),
  ]);
  return [...new Set(lists.flatMap((list) => list.split("\n")).map((row) => row.replace(/^-/, "")).filter(Boolean))].join("\n");
}

/**
 * The shell command the remote runs. It reads the pack from stdin, checks `tree` out, moves HEAD
 * to `sha`, runs `bun install` when
 * bun.lock or a package.json changed, prints `PROCTOR-LINK ok` and runs `argv` from `cwd`. With
 * `slots` a number or `auto` (a quarter of the host's cores), it first waits for one of that many
 * host-wide slots, printing `PROCTOR-LINK wait` each second. While another job holds this
 * worktree it prints `PROCTOR-LINK held` each second. The job runs in the background, watched: the
 * end of stdin, or no line on it for QUIET_S seconds, stops the job and every process under it.
 * It prints `PROCTOR-LINK resync` and exits 96 when it lacks the tree `base` the pack builds on.
 * With `fetch`, it first reads one line from stdin, a token to fetch with (empty for the remote's
 * own credentials), then fetches the commits `fetch` names (space-separated) that it lacks from
 * `url` (history `depth` commits deep), and prints `PROCTOR-LINK nofetch` and exits 95 when that
 * fails. It prints `PROCTOR-LINK recv` just before it reads the pack. It prints
 * `PROCTOR-LINK nobin <program>` and exits 94 when the program `argv` runs (past `env` and its
 * NAME=value words) is not on the host's PATH from `cwd`.
 * `refs` (`<name>:<commit>:<merge base with HEAD>`, space-separated) become the only branches there,
 * and `originHead` what origin/HEAD names. `extra` names their commits origin has: fetched with
 * `fetch`, `depth` commits deep, but unlike those the run goes on without them, saying so.
 * With `files` (an id), what the job made is collected under that id (see `COLLECT`).
 */
function remoteCommand({
  dir,
  base,
  tree,
  sha,
  mode,
  tails,
  slots,
  cwd,
  fetch,
  url,
  tokenHost,
  refs,
  originHead,
  extra,
  depth,
  files,
  filesLimitMb,
  artifacts,
  argv,
}: {
  dir: string;
  base: string | undefined;
  tree: string;
  sha: string;
  mode: "none" | "loose" | "pack";
  tails: string[];
  slots: string;
  cwd: string;
  fetch: string;
  url: string;
  tokenHost: string;
  refs: string;
  originHead: string;
  extra: string;
  depth: number;
  files: string;
  filesLimitMb: number;
  artifacts: string;
  argv: string[];
}): string {
  const script = `${COLLECT}
base=$1 tree=$2 sha=$3 mode=$4 shallow=$5 slots=$6 cwd=$7 fetch=$8 url=$9; shift 9
token_host=$1 refs=$2 origin_head=$3 extra=$4 depth=$5 files=$6 files_limit=$7 artifacts=$8; shift 8
exec 9>.proctor-lock
until flock -n 9; do echo "${HEADER}held" || exit 98; sleep 1; done
free_kb() { df -Pk . | awk 'NR == 2 { print $4 }'; }
# A full disk would fail this run and every one after it. Worktrees no run used for an hour go,
# oldest first; a later run from one of them sends it again.
if [ "$(free_kb)" -lt ${LOW_DISK_KB} ]; then
  ls -tr ../../*/*/.proctor-lock 2>/dev/null | while read -r lock; do
    [ "$(free_kb)" -lt ${LOW_DISK_KB} ] || break
    old=\${lock%/.proctor-lock}
    [ "$(cd "$old" && pwd -P)" != "$(pwd -P)" ] && [ -n "$(find "$lock" -mmin +60)" ] || continue
    (flock -n 7 && rm -rf "$old" && echo "[proctor remote] low disk: removed \${old#../../}, unused for over an hour" >&2) 7>>"$lock"
  done
fi
[ -d .git ] || { git init -q . && echo ".proctor-*" >>.git/info/exclude; } || exit 97
if [ "$base" != - ] && ! git cat-file -e "$base^{tree}" 2>/dev/null; then echo "${HEADER}resync"; exit 96; fi
# Pushed history comes from origin on this machine's own link; stdin stays for the pack.
# With a token, the first line of stdin is that token; token_host is the git host it is for, or . when the origin names none.
token=
[ "$token_host" = - ] || IFS= read -r token || exit 97
helper='!f() { echo username=x-access-token; echo "password=$PROCTOR_GIT_TOKEN"; }; f'
# Its own function, so its "$@" is not the job's. The token goes in through the environment, not argv.
from_origin() {
  if [ -n "$token" ]; then set -- -c credential.helper= -c "credential.helper=$helper"; else set --; fi
  PROCTOR_GIT_TOKEN=$token GIT_TERMINAL_PROMPT=0 git "$@" fetch -q --no-tags "--depth=$depth" "$url" $wanted </dev/null >.proctor-fetch.log 2>&1
}
lacking() { for c in "$@"; do [ "$c" = - ] || git cat-file -e "$c^{commit}" 2>/dev/null || printf ' %s' "$c"; done; }
missing=$(lacking $fetch)
wanted="$missing$(lacking $extra)"
if [ "$fetch" != - ] && [ -n "$wanted" ]; then
  # A branch origin no longer has must not cost the commits the run can't do without.
  from_origin || { wanted=$missing; [ -z "$missing" ] || from_origin; } ||
    { cat .proctor-fetch.log >&2; echo "${HEADER}nofetch"; exit 95; }
fi
echo "${HEADER}recv"
case $mode in
  loose) git unpack-objects -q || exit 97 ;;
  pack) git index-pack --stdin --fix-thin >/dev/null || exit 97 ;;
esac
# After a fetch, git has written .git/shallow itself.
if [ "$mode" = pack ] && [ "$sha" != - ] && [ "$fetch" = - ]; then
  if [ "$shallow" = - ]; then rm -f .git/shallow; else printf "%s\\n" $shallow >.git/shallow; fi
fi
if [ "$sha" != - ] && [ "$(git rev-parse -q --verify HEAD 2>/dev/null)" != "$sha" ]; then
  git update-ref --no-deref HEAD "$sha" && git read-tree "$sha" || exit 97
fi
if [ "$mode" = pack ]; then
  git for-each-ref --format='delete %(refname)' refs/heads refs/remotes | git update-ref --no-deref --stdin
  # Whether the commit is here and HEAD left it where it did on the machine that sent it.
  joined() { git cat-file -e "$c^{commit}" 2>/dev/null && { [ -z "$from" ] || [ "$(git merge-base "$c" "$sha" 2>/dev/null)" = "$from" ]; }; }
  deepened=
  [ "$refs" = - ] || for ref in $refs; do
    name=\${ref%%:*} c=\${ref#*:}; from=\${c#*:} c=\${c%%:*}
    # An earlier fetch may have stopped short of where they part.
    if ! joined && [ -z "$deepened" ] && [ "$fetch" != - ]; then deepened=1; wanted="$fetch $(printf '%s ' $extra)"; from_origin; fi
    if joined; then git update-ref "$name" "$c"; else echo "[proctor remote] the host could not get $name, so a command that compares with it will fail or find no changes" >&2; fi
  done
  [ "$origin_head" = - ] || git symbolic-ref refs/remotes/origin/HEAD "$origin_head"
fi
GIT_INDEX_FILE=.git/proctor-index git read-tree --reset -u "$tree" || exit 97
# What an earlier job wrote goes, unless the tree's own .gitignore keeps it (node_modules, build output).
GIT_INDEX_FILE=.git/proctor-index git clean -fdq || exit 97
git update-ref refs/proctor/tree "$tree"
if [ -f bun.lock ]; then
  deps=$(GIT_INDEX_FILE=.git/proctor-index git ls-files -s -- bun.lock package.json "*/package.json" | git hash-object --stdin)
  if [ "$deps" != "$(cat .git/proctor-deps 2>/dev/null)" ] || [ ! -d node_modules ]; then
    if [ -n "$token" ] && [ "$token_host" != . ]; then
      # Dependencies from git use the token too: ssh and scp-style URLs for its host become https,
      # which a token works over. Through the environment, so it is in neither argv nor the log.
      PROCTOR_GIT_TOKEN=$token GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=4 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1=$helper GIT_CONFIG_KEY_2="url.https://$token_host/.insteadOf" GIT_CONFIG_VALUE_2="ssh://git@$token_host/" GIT_CONFIG_KEY_3="url.https://$token_host/.insteadOf" GIT_CONFIG_VALUE_3="git@$token_host:" bun install --frozen-lockfile >.proctor-install.log 2>&1
    else
      bun install --frozen-lockfile >.proctor-install.log 2>&1
    fi || { echo "${HEADER}install"; cat .proctor-install.log; exit 1; }
    echo "$deps" >.git/proctor-deps
  fi
fi
# A program missing here is the host's gap, not the job's failure: the job can still run elsewhere.
bin=
for word in "$@"; do case $word in env | -* | *=*) ;; *) bin=$word; break ;; esac; done
if [ -n "$bin" ] && ! (cd "$cwd" 2>/dev/null && command -v "$bin" >/dev/null 2>&1); then echo "${HEADER}nobin $bin"; exit 94; fi
if [ "$slots" != off ]; then
  if [ "$slots" = auto ]; then slots=$(($(getconf _NPROCESSORS_ONLN) / 4)); [ "$slots" -ge 1 ] || slots=1; fi
  mkdir -p "$HOME/proctor/.slots"
  # Each wait line is also a write that fails once the connection is gone, which ends this wait.
  until
    n=1 held=
    while [ "$n" -le "$slots" ]; do
      exec 8>"$HOME/proctor/.slots/$n"
      if flock -n 8; then held=1; break; fi
      n=$((n + 1))
    done
    [ -n "$held" ]
  do echo "${HEADER}wait" || exit 98; sleep 1; done
fi
[ "$files" = - ] || files_start
echo "${HEADER}ok"
root=$PWD
beat=$PWD/.git/proctor-beat
cd "$cwd" || exit 1
# Nothing on the host ends a job whose connection dropped, so stdin is watched instead. The job
# and the watchers don't hold the worktree lock or the slot: what they leave behind can't block the next job.
exec 3<&0
"$@" </dev/null 3<&- 8>&- 9>&- & job=$!
stop() {
  pids=$(ps -A -o pid= -o ppid= | awk -v root=$job '{ up[$1] = $2 } END { for (p in up) { q = p; while (q in up && q != root) q = up[q]; if (q == root) print p } }')
  kill -TERM $pids 2>/dev/null
  (sleep 5; kill -KILL $pids 2>/dev/null) &
}
echo 0 >"$beat"
{ n=0; while read -r _; do n=$((n + 1)); echo $n >"$beat"; done; stop; } <&3 3<&- >/dev/null 2>&1 8>&- 9>&- &
reader=$!
{ last=; while sleep ${QUIET_S}; now=$(cat "$beat"); [ "$now" != "$last" ]; do last=$now; done; stop; } </dev/null 3<&- >/dev/null 2>&1 8>&- 9>&- &
quiet=$!
wait $job; code=$?
kill $reader $quiet 2>/dev/null
# Still under the worktree's lock, so the next job can't change the files first.
[ "$files" = - ] || { cd "$root" && files_collect "$files" "$files_limit" "\${artifacts#-}"; }
exit $code
`;
  const args = [base ?? "-", tree, sha || "-", mode, tails.join(" ") || "-", slots, cwd || ".", fetch || "-", url || "-", tokenHost || "-",
    refs || "-", originHead || "-", extra || "-", String(depth), files || "-", String(filesLimitMb), `-${artifacts}`, ...argv];
  return `mkdir -p ${shq(dir)} && cd ${shq(dir)} && exec sh -c ${shq(script)} proctor-link ${args.map(shq).join(" ")}`;
}

const runtimeCommand = (label: string, bin: string) =>
  `v=$(${shq(bin)} --version 2>/dev/null | head -n 1); echo ${shq(label)} "$(uname -sm) \${v:-unknown}"`;

const git = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> =>
  (await gitRaw(cwd, args, env, input)).trim();

/**
 * Copies a git index file and keeps its modification time so Git's racy-git check still sees
 * edits made in the same second the index was written.
 */
function copyIndex(from: string, to: string): void {
  copyFileSync(from, to);
  const { atime, mtimeMs } = statSync(from);
  utimesSync(to, atime, Math.floor(mtimeMs) / 1000);
}

/**
 * Writes the working tree as a tree object without touching the worktree's own index: tracked
 * and untracked files, plus the gitignored inputs. The index it builds is kept in `indexFile`,
 * so the next snapshot hashes only the files that changed. Returns the tree's id.
 */
export async function snapshotTree({ worktree, indexFile }: { worktree: string; indexFile: string }): Promise<string> {
  const tmp = `${indexFile}.${process.pid}`;
  try {
    if (existsSync(indexFile)) copyIndex(indexFile, tmp);
    else {
      const own = path.join(await git(worktree, ["rev-parse", "--absolute-git-dir"]), "index");
      if (existsSync(own)) copyIndex(own, tmp);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmp, GIT_LITERAL_PATHSPECS: "1" };
    const [, ignored] = await Promise.all([git(worktree, ["add", "-A"], env), ignoredInputs(worktree)]);
    if (ignored.files.length > 0) {
      await git(worktree, ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], env, ignored.files.join("\0"));
    }
    const tree = await git(worktree, ["write-tree"], env);
    renameSync(tmp, indexFile);
    return tree;
  } finally {
    rmSync(tmp, { force: true });
  }
}

const sshOk = (ssh: string[], host: string, extra: string[]) => spawnSync(ssh[0]!, [...ssh.slice(1), ...extra, host, "true"], { stdio: "ignore" }).status === 0;

/** Sends the shared connection a control command (`check`, `stop`, `exit`). */
const master = (ssh: string[], host: string, order: string) => spawnSync(ssh[0]!, [...ssh.slice(1), "-O", order, host], { stdio: "ignore" }).status === 0;

/**
 * Makes sure the shared connection is up, waking the host once when it doesn't answer.
 */
function connect(ssh: string[], host: string, wake: string | undefined): boolean {
  if (master(ssh, host, "check")) return true;
  // A connection left from before the host paused refuses new sessions, so it goes first.
  master(ssh, host, "exit");
  if (sshOk(ssh, host, ["-o", "ConnectTimeout=8"])) return true;
  if (!wake) return false;
  spawnSync("sh", ["-c", wake], { stdio: ["ignore", 2, 2] });
  return sshOk(ssh, host, ["-o", "ConnectTimeout=20"]);
}

/** What the remote last received from this worktree. */
const LastSync = v.object({ host: v.string(), tree: v.string(), sha: v.string(), refs: v.optional(v.string()) });
/** When fetching from origin last failed for a host, so it is not tried again for a while. */
const FetchFailed = v.object({ host: v.string(), at: v.number() });

/**
 * Sends the snapshot and runs the job in one SSH command. Resolves with the job's exit code, or
 * with why it should go again: `resync` when the remote no longer has the objects the pack was
 * built against, `nofetch` when it could not fetch the pushed commits from origin, `nobin` when
 * the program the job runs is not on the host, `lost` when
 * the connection failed before the remote answered, and `slow` when the remote was reading the
 * pack but it had not all gone after `limitMs`. `children` holds the running processes, so a signal
 * can reach them. Nothing at all from the host for `silentMs`, outside the wait for a slot, stops the
 * run: 75 when the job had not started, 124 once it had.
 */
function runOnce({
  ssh,
  host,
  worktree,
  command,
  executable,
  plan,
  token,
  limitMs,
  silentMs,
  children,
  report,
  filesId,
  onSynced,
}: {
  ssh: string[];
  host: string;
  worktree: string;
  command: string;
  executable: string;
  plan: { mode: string; revs: string; fetch: string };
  token: string;
  limitMs: number;
  silentMs: number;
  children: Set<ChildProcess>;
  report: RemoteReport;
  filesId: string;
  onSynced: () => void;
}): Promise<
  | { again: "resync" | "nofetch" | "nobin" | "lost" | "slow" }
  | { again: undefined; code: number; signal: NodeJS.Signals | null; collected?: Collected }
> {
  const jobOut = withoutFilesLine(filesId, (chunk) => void process.stdout.write(chunk));
  const child = spawn(ssh[0]!, [...ssh.slice(1), host, command], { stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.stdin.on("error", () => {});
  let pack: ChildProcess | undefined;
  // stdin stays open until ssh exits: once the job runs, its end tells the remote this side is gone.
  let sent = plan.mode === "none";
  // The remote reads this line first when it has a token (see remoteCommand).
  if (token) child.stdin.write(`${token}\n`);
  if (!sent) {
    pack = spawn("git", ["pack-objects", "--revs", "--thin", "--stdout", "-q"], { cwd: worktree, stdio: ["pipe", "pipe", "inherit"] });
    children.add(pack);
    pack.stdin?.end(plan.revs);
    pack.stdout?.on("end", () => (sent = true));
    pack.stdout?.pipe(child.stdin, { end: false });
    pack.on("close", () => children.delete(pack!));
  }
  let started: number | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;

  let again: "resync" | "nofetch" | "nobin" | "slow" | undefined;
  let waiting = false;
  // Measure observed waits on the client clock. Repeated heartbeat lines extend one interval.
  let waitSince: number | undefined;
  function finishWait() {
    if (waitSince === undefined) return;
    const key = report.stage === "slot" ? "slotWaitMs" : "worktreeWaitMs";
    report[key] += Math.round(performance.now() - waitSince);
    waitSince = undefined;
  }
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // What the run was doing when the host last sent anything: the job's stderr and stdout both count,
  // since a test runner may print only to stderr. Waiting for a slot is left out, as it can rightly
  // last as long as the job ahead of this one.
  let stage = sent ? "starting the job" : "sending the files";
  let heard = Date.now();
  let silent = false;
  const watch =
    silentMs > 0
      ? setInterval(() => {
          if (waiting && started === undefined) return void (heard = Date.now());
          if (Date.now() - heard < silentMs) return;
          silent = true;
          report.reason = "silent";
          process.stderr.write(
            `proctor remote: nothing from ${host} for ${Math.round(silentMs / 1000)}s while ${stage}, so the run was stopped (PROCTOR_REMOTE_SILENT_LIMIT)\n`,
          );
          pack?.kill();
          child.kill();
        }, Math.min(5000, silentMs / 2))
      : undefined;
  child.stderr.on("data", (chunk: Buffer) => {
    heard = Date.now();
    process.stderr.write(chunk);
  });
  // Header lines come before anything the job prints; output without them is an error passing through.
  let head: Buffer | undefined = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    heard = Date.now();
    if (head === undefined) return jobOut.push(chunk);
    head = Buffer.concat([head, chunk]);
    for (;;) {
      const end = head.indexOf(10);
      if (end === -1 && head.length < 4096) return;
      const line = end === -1 ? "" : head.subarray(0, end).toString("utf8");
      const waitStage = line === `${HEADER}wait` ? "slot" : line === `${HEADER}held` ? "worktree" : undefined;
      if (waitStage !== report.stage) finishWait();
      if (line === `${HEADER}recv`) {
        report.stage = "sync";
        stage = "the host was receiving the files";
        // The remote reads the pack from here on: on a link too slow to send it in time, the
        // job would wait longer for its files than it takes to run anywhere.
        if (!sent && limitMs > 0) {
          deadline = setTimeout(() => {
            if (sent) return;
            again = "slow";
            pack?.kill();
            child.kill();
          }, limitMs);
        }
        head = head.subarray(end + 1);
        continue;
      }
      if (waitStage) {
        if (!waiting) {
          const what = line === `${HEADER}wait` ? "a slot" : "the job before this one in the same worktree";
          process.stderr.write(`[proctor remote] waiting for ${what} on ${host}\n`);
        }
        report.stage = waitStage;
        waitSince ??= performance.now();
        waiting = true;
        head = head.subarray(end + 1);
        continue;
      }
      const rest = line.startsWith(HEADER) ? head.subarray(end + 1) : head;
      head = undefined;
      if (line === `${HEADER}install`) {
        report.stage = "install";
        report.reason = "install";
      } else if (line === `${HEADER}resync`) again = "resync";
      else if (line === `${HEADER}nofetch`) again = "nofetch";
      else if (line.startsWith(`${HEADER}nobin `)) {
        again = "nobin";
        const missing = line.slice(`${HEADER}nobin `.length);
        if (missing === executable) report.missingExecutable = true;
        process.stderr.write(`proctor remote: ${missing} is not on ${host}, so the job did not start there\n`);
      }
      else if (line === `${HEADER}ok`) {
        started = Date.now();
        stage = "the job was running";
        beat = setInterval(() => child.stdin.write("\n"), BEAT_MS);
        onSynced();
      }
      if (rest.length > 0) jobOut.push(rest);
      return;
    }
  });
  return new Promise<Awaited<ReturnType<typeof runOnce>>>((resolve) => {
    child.on("error", (error) => {
      clearTimeout(deadline);
      clearInterval(beat);
      clearInterval(watch);
      pack?.kill();
      process.stderr.write(`proctor remote: ${ssh[0]}: ${error.message}\n`);
      resolve({ again: undefined, code: 255, signal: null });
    });
    child.on("close", (code, signal) => {
      finishWait();
      clearTimeout(deadline);
      clearInterval(beat);
      clearInterval(watch);
      // A remote that answered `resync` or failed early never read the pack: with nobody reading,
      // pack-objects blocks on a full pipe and keeps this process from exiting.
      pack?.kill();
      child.stdin.destroy();
      children.delete(child);
      if (head?.length) process.stdout.write(head);
      const collected = jobOut.end();
      if (silent) resolve({ again: undefined, code: started === undefined ? NOT_STARTED : 124, signal: null });
      else if (again) resolve({ again });
      // ssh itself exits 255, and nothing came back: the connection is gone, not the job.
      else if (code === 255 && head !== undefined && !waiting) resolve({ again: "lost" });
      else {
        if (code === 255 && started !== undefined) {
          const s = Math.round((Date.now() - started) / 1000);
          process.stderr.write(
            `proctor remote: ssh exited 255 ${s}s into the job: the connection to ${host} dropped (${host} stops the job within ${QUIET_S}s), or the job itself exited 255\n`,
          );
        }
        // 75 is reserved by the adapter for jobs that provably never started.
        // A program that actually ran (e.g. a load timeout) must not be run twice.
        if (code === NOT_STARTED && started !== undefined) {
          process.stderr.write("proctor remote: job exited 75 after starting, refusing local replay\n");
          resolve({ again: undefined, code: 1, signal, collected });
        } else if (code === SETUP_FAILED && started === undefined) {
          report.reason = "setup";
          process.stderr.write(`proctor remote: ${host} could not set the worktree up, so the job did not start there\n`);
          resolve({ again: undefined, code: NOT_STARTED, signal });
        } else resolve({ again: undefined, code: code ?? 1, signal, collected });
      }
    });
  });
}

/** The https form of an ssh or scp-style URL (`git@host:owner/repo`), and any other URL as it is. */
export function httpsUrl(url: string): string {
  const match = /^(?:ssh:\/\/)?[^@/]+@([^/:]+)(?::\d+\/|:|\/)(.+)$/.exec(url);
  return match ? `https://${match[1]}/${match[2]}` : url;
}

/** The host of an https URL; empty for anything else. */
export function hostOf(url: string): string {
  return /^https:\/\/([^/:]+)/.exec(url)?.[1] ?? "";
}

/**
 * Runs `<command> <url>` here and returns the first line it prints: a token the remote fetches
 * `url` with. Empty when the command fails or prints nothing, so the remote uses its own credentials.
 */
function tokenFor(command: string, url: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", `${command} "$1"`, "sh", url], { stdio: ["ignore", "pipe", "inherit"], timeout: 15_000 });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", () => resolve(""));
    child.on("close", (code) => {
      const token = Buffer.concat(out).toString("utf8").split("\n")[0]?.trim() ?? "";
      if (code !== 0) process.stderr.write(`proctor remote: PROCTOR_REMOTE_TOKEN exited ${code}, so the remote uses its own credentials\n`);
      // One line of printable characters, since it travels as the first line of the remote's stdin.
      resolve(code === 0 && /^[\x21-\x7e]+$/.test(token) ? token : "");
    });
  });
}

/** After a failed fetch, the remote is not asked to fetch again for this long. */
const FETCH_RETRY_MS = 60 * 60 * 1000;

async function main(raw: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const probe = raw[0] === "--runtime";
  const [worktreeArg, dashes, ...argv] = probe ? raw.slice(1) : raw;
  if (!worktreeArg || dashes !== "--" || argv.length === 0) {
    process.stderr.write("usage: remote-git [--runtime] <worktree> -- <command...>\n");
    return 2;
  }
  let config: Config;
  try {
    config = configOf(env);
  } catch (error) {
    process.stderr.write(`proctor remote: ${(error as Error).message}\n`);
    return 2;
  }
  const host = config.PROCTOR_REMOTE_HOST;
  if (!host) {
    process.stderr.write("proctor remote: set PROCTOR_REMOTE_HOST\n");
    return 2;
  }
  const report: RemoteReport = {
    stage: "connect", connectMs: 0, snapshotMs: 0, startupMs: 0, retries: [], slotWaitMs: 0, worktreeWaitMs: 0,
    adapterDigest: !probe && config.PROCTOR_REMOTE_REPORT ? proctorBuild()?.digest : undefined,
    // A lease wrapper can set a timeout the calling CLI never saw.
    osboxIdleMs: env.OSBOX_SLOT && env.OSBOX_IDLE_MS ? Number(env.OSBOX_IDLE_MS) : undefined,
  };
  const start = performance.now();
  try {
    return await execute(worktreeArg, argv, config, host, probe, report, start);
  } finally {
    const elapsed = Math.round(performance.now() - start);
    if (report.stage === "execution") {
      report.executionMs = elapsed - report.startupMs;
      if (config.PROCTOR_REMOTE_TIMING) {
        const { connectMs, snapshotMs, startupMs, mode, executionMs } = report;
        const syncMs = Math.max(0, startupMs - connectMs - snapshotMs);
        process.stderr.write(`[proctor remote] connect ${connectMs}ms snapshot ${snapshotMs}ms sync(${mode}) ${syncMs}ms job ${executionMs}ms\n`);
      }
    } else report.startupMs = elapsed;
    if (!probe && config.PROCTOR_REMOTE_REPORT) {
      try { writeAtomic(config.PROCTOR_REMOTE_REPORT, JSON.stringify(report), { mode: 0o600 }); }
      catch { /* Optional telemetry must never change fallback or exit status. */ }
    }
  }
}

async function execute(worktreeArg: string, argv: string[], config: Config, host: string, probe: boolean, report: RemoteReport, start: number) {
  const ssh = sshArgv(config);
  const establish = () => {
    report.stage = "connect";
    const t = performance.now();
    const ok = connect(ssh, host, config.PROCTOR_REMOTE_WAKE);
    report.connectMs += Math.round(performance.now() - t);
    if (!ok) {
      report.reason = "unreachable";
      process.stderr.write(`proctor remote: ${host} does not answer\n`);
    }
    return ok;
  };
  if (!establish()) return NOT_STARTED;
  if (probe) {
    const label = config.PROCTOR_REMOTE_RUNTIME_HOST ?? host;
    return spawnSync(ssh[0]!, [...ssh.slice(1), host, runtimeCommand(label, argv[0] ?? "")], { stdio: "inherit" }).status ?? 255;
  }
  const slots = config.PROCTOR_REMOTE_SLOTS === 0 ? "off" : String(config.PROCTOR_REMOTE_SLOTS);
  const limit = config.PROCTOR_REMOTE_UPLOAD_LIMIT;
  report.stage = "snapshot";
  const worktree = realpathSync(worktreeArg);
  const common = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const repo = path.basename(path.dirname(common));
  const name = path.basename(worktree);
  const stateDir = path.join(config.PROCTOR_REMOTE_CACHE ?? path.join(tmpdir(), "proctor-remote"), repo);
  mkdirSync(stateDir, { recursive: true });
  // One per host: runs of a worktree on a pool's hosts take turns or go at once, each from what its host has.
  const stateFile = path.join(stateDir, `${name}@${host.replace(/[^\w.-]/g, "_")}.json`);

  let last = readJson(stateFile, LastSync);
  const fetchFile = path.join(stateDir, "fetch-failed.json");
  const failed = readJson(fetchFile, FetchFailed);
  let fetching = config.PROCTOR_REMOTE_FETCH && !(failed?.host === host && Date.now() - failed.at < FETCH_RETRY_MS);

  // A signal ends the run: it goes to the children and is raised again here once they are gone,
  // never mistaken for a dropped connection and retried.
  const children = new Set<ChildProcess>();
  let stopped: NodeJS.Signals | undefined;
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (signal: NodeJS.Signals) => {
    stopped = signal;
    for (const child of children) child.kill(signal);
  };
  for (const signal of signals) process.on(signal, onSignal);
  const reraise = (signal: NodeJS.Signals) => {
    for (const s of signals) process.off(s, onSignal);
    process.kill(process.pid, signal);
  };

  const files = config.PROCTOR_REMOTE_FILES ? randomBytes(8).toString("hex") : "";
  const artifacts = readPackage(worktree)?.proctor?.artifacts?.join(" ") ?? "";
  const tried = new Set<string>();
  for (;;) {
    report.stage = "snapshot";
    const snapshot = performance.now();
    const since = Date.now();
    const asking = fetching ? pushedBase(worktree) : Promise.resolve({ sha: "", url: "" });
    // The token is asked for alongside the snapshot. The remote fetches with it and installs
    // dependencies from git with it, so a run that doesn't fetch still needs it.
    const tokenCommand = config.PROCTOR_REMOTE_TOKEN;
    const minting = tokenCommand && fetching ? asking.then((p) => (p.sha ? tokenFor(tokenCommand, p.url) : "")) : Promise.resolve("");
    const [tree, sha, pushed, found] = await Promise.all([
      snapshotTree({ worktree, indexFile: path.join(stateDir, `${name}.index`) }),
      git(worktree, ["rev-parse", "-q", "--verify", "HEAD"]).catch(() => ""),
      asking,
      branchRefs(worktree, argv),
    ]);
    if (stopped) return reraise(stopped), 128;
    // A pack is thin against the last tree, so that tree has to be here still (git prunes loose objects in time).
    if (last && !(await git(worktree, ["cat-file", "-e", `${last.tree}^{tree}`]).then(() => true, () => false))) last = undefined;
    const refsKey = [found.head, ...found.refs.map((ref) => `${ref.name}:${ref.sha}`)].join(" ");
    const moved = Boolean(sha) && (!last || last.sha !== sha || (last.refs ?? "") !== refsKey);
    const { refs, depth } = moved ? await measureRefs(worktree, sha, found.refs) : { refs: [], depth: HISTORY_DEPTH };
    const onOrigin = pushed.sha ? [...new Set(refs.filter((ref) => ref.pushed).map((ref) => ref.sha))] : [];
    const tips = [...new Set(refs.map((ref) => ref.sha))].filter((tip) => !onOrigin.includes(tip));
    const tails = moved && !pushed.sha ? shallowTails(await historyRows(worktree, sha, refs)) : [];
    const edges = moved && pushed.sha
      ? pushedEdges(await git(worktree, ["rev-list", "--boundary", sha, ...tips, `^${pushed.sha}`, ...onOrigin.map((tip) => `^${tip}`)]), pushed.sha)
      : [];
    const plan = planSync({ last, tree, sha, tails, pushed: edges, refs: refsKey, tips });
    const token = await minting;
    report.snapshotMs += Math.round(performance.now() - snapshot);
    report.mode = plan.mode;
    report.stage = "sync";
    const command = remoteCommand({
      dir: `proctor/${repo}/${name}`,
      base: last?.tree,
      tree,
      sha,
      mode: plan.mode,
      tails,
      slots,
      cwd: config.PROCTOR_REMOTE_CWD,
      fetch: plan.fetch,
      // A token is a password, which git sends only over https.
      url: !plan.fetch ? "" : token ? httpsUrl(pushed.url) : pushed.url,
      tokenHost: token ? hostOf(httpsUrl(pushed.url)) || "." : "",
      refs: refs.map((ref) => `${ref.name}:${ref.sha}:${ref.base}`).join(" "),
      originHead: refs.some((ref) => ref.name === found.head) ? found.head : "",
      extra: plan.fetch ? onOrigin.join(" ") : "",
      depth,
      files,
      filesLimitMb: config.PROCTOR_REMOTE_FILES_LIMIT,
      artifacts,
      argv,
    });
    const result = await runOnce({
      ssh,
      host,
      worktree,
      command,
      executable: argv[0]!,
      plan,
      token,
      limitMs: limit * 1000,
      silentMs: config.PROCTOR_REMOTE_SILENT_LIMIT * 1000,
      children,
      report,
      filesId: files,
      onSynced: () => {
        report.stage = "execution";
        report.startupMs = Math.round(performance.now() - start);
        writeAtomic(stateFile, JSON.stringify({ host, tree, sha, refs: refsKey }));
      },
    });
    if (stopped) return reraise(stopped), 128;
    if (result.again) report.reason = result.again;
    if (result.again === "slow") {
      process.stderr.write(`proctor remote: the upload to ${host} took over ${limit}s, so the job did not start there\n`);
      return NOT_STARTED;
    }
    if (result.again === "nobin") return NOT_STARTED;
    if (result.again) {
      // Each is tried once: send everything, send the pushed commits too, or open the connection
      // anew (a paused host keeps the old one).
      if (tried.has(result.again)) return NOT_STARTED;
      tried.add(result.again);
      report.retries.push(result.again);
      delete report.reason;
      if (result.again === "resync") {
        last = undefined;
        rmSync(stateFile, { force: true });
      } else if (result.again === "nofetch") {
        process.stderr.write(`proctor remote: ${host} could not fetch ${pushed.url}, so the commits go from here (fetching is tried again in an hour)\n`);
        fetching = false;
        writeAtomic(fetchFile, JSON.stringify({ host, at: Date.now() }));
      } else {
        // `stop`, not `exit`: other runs' jobs on the old connection keep going, new ones get a new one.
        master(ssh, host, "stop");
        if (!establish()) return NOT_STARTED;
      }
      continue;
    }
    if (result.signal) return reraise(result.signal), 128;
    if (result.collected) {
      const keptDir = path.join(stateDir, `${name}.kept`, files);
      await bringBack({ ssh, host, dir: shq(`proctor/${repo}/${name}`), id: files, collected: result.collected, worktree, tree, since, keptDir, received: path.join(stateDir, "received"), children });
      if (stopped) return reraise(stopped), 128;
    }
    return result.code;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Not process.exit: output still queued for a slow reader would be dropped.
  process.exitCode = await main(process.argv.slice(2), process.env);
}
