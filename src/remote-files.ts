// Brings back the files a remote run made: the shell that collects them on the host, and the
// rules for putting them in the worktree here without touching anything edited since.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { git } from "./hash.ts";
import { writeAtomic } from "./store.ts";

const MARK = "\x1eproctor-files ";
/** How long fetching the files may take before they are left on the host. */
const FETCH_LIMIT_MS = 180_000;
/** How long a received file stays here after the last run that made it again. */
const KEEP_MS = 7 * 24 * 3600_000;
/** More names than this don't fit in one SSH command. */
const MOST_NAMES = 2_000;

/** What the host says it collected. */
export type Collected = {
  /** Megabytes of ignored report files left there, over the limit; 0 when all came along. */
  leftMb: number;
  /** Files of the snapshot the run deleted there. */
  deleted: number;
  /** Larger files held there by content, for this end to fetch those it lacks. */
  offered: number;
};

/**
 * Shell functions for the host, in the worktree there with the snapshot's index at
 * `.git/proctor-index`: `files_start` before the job, `files_collect <id> <limit MB> <pathspecs>`
 * after it. Collected are the files the run changed or created that .gitignore doesn't cover, and,
 * of those it does cover, only what the run wrote in a test report folder (`playwright-report`,
 * `test-results`, `.report`...) or under a declared pathspec. The rest of what is ignored is
 * installs, caches and builds, which belong to the host. They go in one archive in `.git`, which
 * the next run can't clean away, and a line on stdout names it.
 *
 * Runs often make the same large files again, such as screenshots of pages that didn't change. So
 * files of 32 KB and up stay out of the archive: `<id>.offer` lists the blob id, mode and path of
 * each, and `<id>.blobs` holds a copy under its blob id.
 */
export const COLLECT = `
# File times move in ticks of a few milliseconds: the job starts on the tick after the marker's.
files_start() {
  : >.git/proctor-start
  until : >.git/proctor-tick; [ -n "$(find .git/proctor-tick -cnewer .git/proctor-start)" ]; do :; done
}
files_collect() {
  dir=.git/proctor-files id=$1 limit=$2 specs=$3
  mkdir -p "$dir" && find "$dir" -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} +
  GIT_INDEX_FILE=.git/proctor-index; export GIT_INDEX_FILE
  g() { git -c core.quotepath=off "$@"; }
  changed() { g diff --name-only --no-ext-diff --no-renames --ignore-submodules "--diff-filter=$1" >"$dir/$id.seen"
    g check-ignore --no-index --stdin <"$dir/$id.seen" >"$dir/$id.skip"
    grep -vxF -f "$dir/$id.skip" "$dir/$id.seen"; }
  deleted=$(changed D | wc -l | tr -d ' ')
  { changed AMT; g ls-files -o --exclude-standard; } | grep -v '^"' >"$dir/$id.list"
  { g ls-files -o -i --exclude-standard --directory | grep -E '(^|/)\\.?([A-Za-z0-9]+-)*(reports?|results)/$'
    set -f; [ -z "$specs" ] || g ls-files -o -i --exclude-standard -- $specs; set +f
  } | grep -v '^"' | sort -u | while IFS= read -r at; do find "$at" -type f -cnewer .git/proctor-start; done >"$dir/$id.reports"
  left=0
  if [ -s "$dir/$id.reports" ]; then
    left=$(tr '\\n' '\\0' <"$dir/$id.reports" | xargs -0 du -k 2>/dev/null | awk '{ kb += $1 } END { print int((kb + 1023) / 1024) }')
  fi
  if [ "$left" -le "$limit" ]; then sort -u "$dir/$id.reports" >>"$dir/$id.list"; left=0; fi
  sed 's|^|./|' "$dir/$id.list" | tr '\\n' '\\0' | xargs -0 sh -c '[ $# = 0 ] || find "$@" -prune -type f -size +31k' sh | sed 's|^\\./||' >"$dir/$id.large"
  offered=0
  if [ -s "$dir/$id.large" ] && git hash-object --no-filters --stdin-paths <"$dir/$id.large" >"$dir/$id.ids" && mkdir "$dir/$id.blobs"; then
    paste -d ' ' "$dir/$id.ids" "$dir/$id.large" | while read -r blob at; do
      [ -e "$dir/$id.blobs/$blob" ] || cp "$at" "$dir/$id.blobs/$blob"
      if [ -x "$at" ]; then echo "$blob x $at"; else echo "$blob - $at"; fi
    done >"$dir/$id.offer"
    offered=$(wc -l <"$dir/$id.offer" | tr -d ' ')
    grep -vxF -f "$dir/$id.large" "$dir/$id.list" >"$dir/$id.small"; mv "$dir/$id.small" "$dir/$id.list"
  fi
  if [ -s "$dir/$id.list" ]; then tr '\\n' '\\0' <"$dir/$id.list" | tar --null -czf "$dir/$id.tgz" -T - 2>/dev/null; fi
  rm -f "$dir/$id.seen" "$dir/$id.skip" "$dir/$id.list" "$dir/$id.reports" "$dir/$id.large" "$dir/$id.ids"
  if [ -f "$dir/$id.tgz" ] || [ "$left" -gt 0 ] || [ "$deleted" -gt 0 ] || [ "$offered" -gt 0 ]; then printf '\\036proctor-files %s %s %s %s\\n' "$id" "$left" "$deleted" "$offered"; fi
}
`;

/**
 * Passes a job's stdout to `write`, taking out the line `files_collect` ends it with. Bytes that
 * could begin that line are held until the next chunk or `end` settles it.
 */
export function withoutFilesLine(id: string, write: (chunk: Buffer) => void): { push: (chunk: Buffer) => void; end: () => Collected | undefined } {
  const mark = Buffer.from(`${MARK}${id} `);
  let held: Buffer = Buffer.alloc(0);
  let collected: Collected | undefined;
  const push = (chunk: Buffer): void => {
    const buf = held.length > 0 ? Buffer.concat([held, chunk]) : chunk;
    const at = buf.indexOf(mark);
    if (at !== -1) {
      const end = buf.indexOf(10, at);
      if (at > 0) write(buf.subarray(0, at));
      held = end === -1 ? buf.subarray(at) : Buffer.alloc(0);
      if (end === -1) return;
      const [leftMb = 0, deleted = 0, offered = 0] = buf.subarray(at + mark.length, end).toString("utf8").split(" ").map(Number);
      collected = { leftMb, deleted, offered };
      if (end + 1 < buf.length) push(buf.subarray(end + 1));
      return;
    }
    let keep = Math.min(mark.length - 1, buf.length);
    while (keep > 0 && !buf.subarray(buf.length - keep).equals(mark.subarray(0, keep))) keep--;
    if (keep < buf.length) write(buf.subarray(0, buf.length - keep));
    held = buf.subarray(buf.length - keep);
  };
  return {
    push,
    end: () => {
      if (held.length > 0) write(held);
      held = Buffer.alloc(0);
      return collected;
    },
  };
}

/** Runs `argv` with stdout to the file `out`; resolves with whether it exited 0 in time. */
function runToFile(argv: string[], out: string, children: Set<ChildProcess>): Promise<boolean> {
  const fd = openSync(out, "w", 0o600);
  const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", fd, "ignore"], timeout: FETCH_LIMIT_MS });
  closeSync(fd);
  children.add(child);
  return new Promise((resolve) => {
    const settle = (ok: boolean) => {
      children.delete(child);
      resolve(ok);
    };
    child.on("error", () => settle(false));
    child.on("close", (code) => settle(code === 0));
  });
}

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

/** Whether `rel` names a place inside `worktree` that no symlink leads out of, and outside any `.git`. */
function isInside(worktree: string, rel: string): boolean {
  const parts = rel.split(path.sep);
  if (path.isAbsolute(rel) || parts.some((part) => part === ".." || part.toLowerCase() === ".git")) return false;
  return parts.slice(0, -1).every((_, i) => {
    const dir = stat(path.join(worktree, ...parts.slice(0, i + 1)));
    return !dir || dir.isDirectory();
  });
}

/** The regular files under `dir`, relative to it. Links and devices are left out. */
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();

/** The blob each path has in `tree`, and the blob its file here would be added as. */
async function blobsOf(worktree: string, tree: string, rels: string[]): Promise<{ sent: Map<string, string>; here: Map<string, string> }> {
  const sent = new Map<string, string>();
  for (const row of (await git(worktree, ["ls-tree", "-r", "-z", tree])).split("\0")) {
    const tab = row.indexOf("\t");
    if (tab > 0) sent.set(row.slice(tab + 1), row.slice(0, tab).split(" ")[2]!);
  }
  const present = rels.filter((rel) => sent.has(rel) && !rel.includes("\n") && stat(path.join(worktree, rel))?.isFile());
  const out = present.length > 0 ? await git(worktree, ["hash-object", "--stdin-paths"], undefined, `${present.join("\n")}\n`) : "";
  const hashes = out.split("\n");
  return { sent, here: new Map(present.map((rel, i) => [rel, hashes[i]!])) };
}

/**
 * Puts the files under `from` in `worktree`, where each is still as the snapshot `tree`, taken at
 * `since`, had it. One changed, created or deleted here since then stays as it is, and the run's
 * copy goes to `keptDir` instead.
 */
export async function putBack({
  from, worktree, tree, since, keptDir,
}: { from: string; worktree: string; tree: string; since: number; keptDir: string }): Promise<{ copied: string[]; kept: string[] }> {
  const rels = filesIn(from);
  const { sent, here } = await blobsOf(worktree, tree, rels);
  const copied: string[] = [];
  const kept: string[] = [];
  for (const rel of rels) {
    if (!isInside(worktree, rel)) continue;
    const source = path.join(from, rel);
    const target = path.join(worktree, rel);
    const bytes = readFileSync(source);
    const now = stat(target);
    if (now?.isFile() && now.size === bytes.length && readFileSync(target).equals(bytes)) continue;
    const blob = sent.get(rel);
    const untouched = blob !== undefined
      ? here.get(rel) === blob
      // Not in the snapshot: new here since, or an ignored report an earlier run left.
      : !now || (now.isFile() && Math.max(now.mtimeMs, now.ctimeMs) < since);
    if (untouched) {
      writeAtomic(target, bytes, { mode: lstatSync(source).mode & 0o111 ? 0o755 : 0o644 });
      copied.push(rel);
    } else {
      mkdirSync(path.dirname(path.join(keptDir, rel)), { recursive: true });
      cpSync(source, path.join(keptDir, rel));
      kept.push(rel);
    }
  }
  return { copied, kept };
}

/**
 * Puts the files the host offers under `from`, fetching only the contents no earlier run brought
 * to `received`, where every one fetched is kept. False when they could not be fetched or what
 * arrived is not what was offered.
 */
async function fetchOffered({
  run, there, worktree, from, temp, received,
}: {
  /** Runs a command on the host with its stdout to a file. */
  run: (command: string, out: string) => Promise<boolean>;
  /** What the offer and its blobs are named on the host, before their endings. */
  there: string;
  worktree: string;
  from: string;
  temp: string;
  received: string;
}): Promise<boolean> {
  const list = path.join(temp, "offer");
  if (!(await run(`cat ${there}.offer`, list))) return false;
  const offers = readFileSync(list, "utf8").split("\n").flatMap((line) => {
    const [, blob, mode, rel] = /^([0-9a-f]{40,64}) ([x-]) (.+)$/.exec(line) ?? [];
    return blob && rel && isInside(from, rel) ? [{ blob, executable: mode === "x", rel }] : [];
  });
  mkdirSync(received, { recursive: true });
  const kept = (blob: string) => path.join(received, blob);
  const lacking = [...new Set(offers.map(({ blob }) => blob))].filter((blob) => !existsSync(kept(blob)));
  if (lacking.length > 0) {
    const archive = path.join(temp, "blobs.tgz");
    const blobs = path.join(temp, "blobs");
    mkdirSync(blobs);
    const names = lacking.length > MOST_NAMES ? "." : lacking.join(" ");
    if (!(await run(`tar -C ${there}.blobs -czf - ${names} && rm -rf ${there}.blobs`, archive))) return false;
    if (spawnSync("tar", ["-xzf", archive, "-C", blobs], { stdio: "ignore" }).status !== 0) return false;
    const files = lacking.map((blob) => path.join(blobs, blob));
    if (!files.every((file) => stat(file)?.isFile())) return false;
    // In the worktree, whose object format the host's ids have.
    const ids = await git(worktree, ["hash-object", "--no-filters", "--stdin-paths"], undefined, `${files.join("\n")}\n`);
    if (ids.trim() !== lacking.join("\n")) return false;
    for (const blob of lacking) writeAtomic(kept(blob), readFileSync(path.join(blobs, blob)));
  }
  const now = new Date();
  for (const { blob, executable, rel } of offers) {
    mkdirSync(path.dirname(path.join(from, rel)), { recursive: true });
    writeAtomic(path.join(from, rel), readFileSync(kept(blob)), { mode: executable ? 0o755 : 0o644 });
    utimesSync(kept(blob), now, now);
  }
  for (const name of readdirSync(received)) {
    const age = now.getTime() - (stat(path.join(received, name))?.mtimeMs ?? now.getTime());
    if (age > KEEP_MS) rmSync(path.join(received, name), { force: true });
  }
  return true;
}

/** The paths one by one while they are few, else how many each folder got. */
export function listFiles(rels: string[], most = 8): string {
  if (rels.length <= most) return rels.map((rel) => `  ${rel}\n`).join("");
  // The deepest level that still fits in `most` lines.
  const at = (depth: number) => {
    const counts = new Map<string, number>();
    for (const rel of rels) {
      const key = path.dirname(rel).split(path.sep).slice(0, depth).join(path.sep);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  let counts = at(1);
  for (let depth = 2; depth <= 6; depth++) {
    const next = at(depth);
    if (next.size > most) break;
    counts = next;
  }
  return [...counts].map(([dir, n]) => `  ${dir}${path.sep} (${n} ${n === 1 ? "file" : "files"})\n`).join("");
}

/**
 * Fetches what `files_collect` made ready and puts its files in the worktree, saying on stderr
 * what was copied and what was not. A failure here is reported and never changes the run's result.
 */
export async function bringBack({
  ssh, host, dir, id, collected, worktree, tree, since, keptDir, received, children,
}: {
  /** The ssh command and its options, before the host. */
  ssh: string[];
  host: string;
  /** The worktree's folder on the host, as a shell word. */
  dir: string;
  id: string;
  collected: Collected;
  worktree: string;
  tree: string;
  since: number;
  keptDir: string;
  /** Where the contents of larger files stay for later runs, by blob id. */
  received: string;
  children: Set<ChildProcess>;
}): Promise<void> {
  const count = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;
  const say = (text: string) => process.stderr.write(`[proctor remote] ${text}`);
  const temp = mkdtempSync(path.join(tmpdir(), "proctor-files-"));
  try {
    const archive = path.join(temp, "files.tgz");
    const from = path.join(temp, "files");
    mkdirSync(from);
    const there = `${dir}/.git/proctor-files/${id}`;
    const run = (command: string, out: string) => runToFile([...ssh, host, command], out, children);
    const [archived, fetched] = await Promise.all([
      run(`[ ! -f ${there}.tgz ] || { cat ${there}.tgz && rm -f ${there}.tgz; }`, archive),
      collected.offered === 0 || fetchOffered({ run, there, worktree, from, temp, received }),
    ]);
    if (!archived) return void say(`the files this run made could not be fetched, so they are still on ${host}\n`);
    if (!fetched) say(`${count(collected.offered)} of 32 KB and up could not be fetched, so they are still on ${host}\n`);
    if (lstatSync(archive).size > 0 && !(await runToFile(["tar", "-xzf", archive, "-C", from], path.join(temp, "log"), children))) {
      return void say(`the files this run made arrived damaged from ${host}, so none were copied\n`);
    }
    const { copied, kept } = await putBack({ from, worktree, tree, since, keptDir });
    if (copied.length > 0) say(`copied ${count(copied.length)} this run made on ${host} into this worktree:\n${listFiles(copied)}`);
    if (kept.length > 0) {
      say(`did not overwrite ${count(kept.length)} that changed here during the run; the run's copies are in ${keptDir}:\n${listFiles(kept)}`);
    }
    if (collected.deleted > 0) say(`the run deleted ${count(collected.deleted)} on ${host} but not in this worktree\n`);
    if (collected.leftMb > 0) say(`${collected.leftMb} MB of reports stayed on ${host}, over PROCTOR_REMOTE_FILES_LIMIT\n`);
  } catch (error) {
    say(`the files this run made on ${host} could not be copied: ${(error as Error).message}\n`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
