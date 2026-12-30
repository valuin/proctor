import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { listFiles, withoutFilesLine } from "../src/remote-files.ts";
import { hostOf, httpsUrl, planSync, pushedEdges, shallowTails, shq, snapshotTree } from "../src/remote-git.ts";

const program = path.join(import.meta.dir, "..", "scripts", "remote-git");

describe("planSync", () => {
  const last = { tree: "t1", sha: "c1" };

  test("sends nothing when the remote has the tree and HEAD", () => {
    expect(planSync({ last, tree: "t1", sha: "c1", tails: [] })).toEqual({ mode: "none", revs: "", fetch: "" });
  });

  test("sends only the tree's new objects while HEAD stays", () => {
    expect(planSync({ last, tree: "t2", sha: "c1", tails: [] })).toEqual({ mode: "loose", revs: "t2\n^t1\n", fetch: "" });
  });

  test("sends HEAD's history down to its tails when HEAD moved or nothing is known", () => {
    expect(planSync({ last, tree: "t2", sha: "c2", tails: ["c0"] })).toEqual({
      mode: "pack",
      revs: "--shallow c0\nc2\nt2\n^t1\n",
      fetch: "",
    });
    expect(planSync({ last: undefined, tree: "t2", sha: "", tails: [] })).toEqual({ mode: "pack", revs: "t2\n", fetch: "" });
  });

  test("leaves what origin has to the remote's own fetch when HEAD has a pushed ancestor", () => {
    expect(planSync({ last, tree: "t2", sha: "c2", tails: [], pushed: ["p1"] })).toEqual({
      mode: "pack",
      revs: "c2\nt2\n^p1\n^p1^{tree}\n^t1\n",
      fetch: "p1",
    });
    // HEAD that stayed still sends only the tree, whatever origin has.
    expect(planSync({ last, tree: "t2", sha: "c1", tails: [], pushed: ["c1"] }).mode).toBe("loose");
  });

  test("has the remote fetch every commit origin has that the pack builds on", () => {
    expect(planSync({ last: undefined, tree: "t2", sha: "m1", tails: [], pushed: ["p1", "b0"] })).toEqual({
      mode: "pack",
      revs: "m1\nt2\n^p1\n^p1^{tree}\n^b0\n^b0^{tree}\n",
      fetch: "p1 b0",
    });
  });
});

test("pushedEdges puts the pushed commit first, then the other commits the branch grew from", () => {
  expect(pushedEdges("m1\ns1\n-b0\n-p1\n", "p1")).toEqual(["p1", "b0"]);
  // HEAD is the pushed commit: nothing comes before it.
  expect(pushedEdges("", "p1")).toEqual(["p1"]);
});

test("shallowTails names the commits with a parent outside the list", () => {
  expect(shallowTails("c3 c2\nc2 c1 m1\nm1 c1\nc1 c0\n")).toEqual(["c1"]);
  expect(shallowTails("c1\n")).toEqual([]);
});

test("httpsUrl turns an ssh origin into https, which a token works over", () => {
  expect(httpsUrl("git@github.com:acme/app.git")).toBe("https://github.com/acme/app.git");
  expect(httpsUrl("ssh://git@github.com:22/acme/app")).toBe("https://github.com/acme/app");
  expect(httpsUrl("https://github.com/acme/app.git")).toBe("https://github.com/acme/app.git");
  expect(httpsUrl("/srv/git/app.git")).toBe("/srv/git/app.git");
});

test("shq quotes a word for the remote shell", () => {
  expect(shq("it's a; b")).toBe(`'it'\\''s a; b'`);
});

describe("remote-git", () => {
  let home: string;
  let repo: string;
  let remoteHome: string;
  let ssh: string;
  let installs: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-remote-git-")));
    repo = path.join(home, "app");
    remoteHome = path.join(home, "remote-home");
    installs = path.join(home, "installs");
    const bin = path.join(home, "bin");
    for (const dir of [repo, remoteHome, bin]) mkdirSync(dir, { recursive: true });
    // Stands in for the remote: runs the command here, with its own HOME, a flock
    // (macOS has none) and a bun that records each install. Files in `home` switch on how a
    // real link can behave: `stall` never reads them, and
    // `like-ssh` exits 255 on a signal, as ssh does. With `count-sent`, what was sent lands in sent.bin.
    // `cut` drops the link a second into the run and exits 255, leaving the remote side running.
    ssh = path.join(bin, "ssh");
    writeFileSync(
      ssh,
      `#!/bin/sh
while [ "$1" = -o ]; do shift 2; done
[ "$1" = -O ] && exit 1
shift
if [ "$1" != true ] && [ -f "${home}/drop-once" ]; then mv "${home}/drop-once" "${home}/dropped"; exit 255; fi
cd "${remoteHome}" || exit 1
export HOME="${remoteHome}" PATH="${bin}:$PATH"
if [ "$1" != true ] && [ -f "${home}/stall" ]; then sleep 6 | sh -c "$1"; exit $?; fi
if [ "$1" != true ] && [ -f "${home}/count-sent" ]; then
  # Through a fifo, not a pipe: ssh doesn't wait for its stdin to end, and a pipeline would.
  rm -f "${home}/sent.fifo"; mkfifo "${home}/sent.fifo"; exec 3<&0
  tee "${home}/sent.bin" <&3 >"${home}/sent.fifo" & sh -c "$1" <"${home}/sent.fifo" 3<&-; exit $?
fi
if [ "$1" != true ] && [ -f "${home}/cut" ]; then
  exec 3<&0
  sh -c "$1" <&3 3<&- | { while IFS= read -r line; do echo "$line"; case $line in *ok) break ;; esac; done; } &
  sleep 1; exit 255
fi
if [ -f "${home}/like-ssh" ]; then
  # A background job reads /dev/null under dash unless stdin is passed on through another fd.
  exec 3<&0
  sh -c "$1" <&3 3<&- & pid=$!
  trap 'kill $pid 2>/dev/null; exit 255' TERM INT HUP
  wait $pid; exit $?
fi
exec sh -c "$1"
`,
    );
    writeFileSync(
      path.join(bin, "flock"),
      `#!/usr/bin/perl
use Fcntl qw(:flock);
$^F = 255;
if ($ARGV[0] eq "-n") { open(my $fd, ">&=", $ARGV[1]) or exit 1; exit(flock($fd, LOCK_EX | LOCK_NB) ? 0 : 1); }
open(my $file, ">", shift @ARGV) or exit 1;
flock($file, LOCK_EX);
exec @ARGV;
`,
    );
    writeFileSync(
      path.join(bin, "bun"),
      `#!/bin/sh\nif [ "$1" = install ]; then echo install >>"${installs}"; mkdir -p node_modules; else echo 9.9.9; fi\n`,
    );
    for (const file of ["ssh", "flock", "bun"]) chmodSync(path.join(bin, file), 0o755);

    git("init", "-q");
    writeFileSync(path.join(repo, ".gitignore"), ".env\n.cache/\nnode_modules/\n");
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "a.txt"), "one\n");
    writeFileSync(path.join(repo, "gone.txt"), "old\n");
    commit("first");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const commit = (message: string) => {
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", message);
  };
  const run = (argv: string[], env: Record<string, string> = {}) =>
    spawnSync(program, argv[0] === "--runtime" ? argv : [repo, "--", ...argv], {
      encoding: "utf8",
      env: {
        ...process.env,
        PROCTOR_REMOTE_HOST: "box",
        PROCTOR_REMOTE_SSH: ssh,
        PROCTOR_REMOTE_CACHE: path.join(home, "cache"),
        PROCTOR_REMOTE_TIMING: "1",
        ...env,
      },
    });
  // ~/proctor/<repo>/<worktree name>, which are the same folder name for a repo's main worktree.
  const there = (...parts: string[]) => path.join(remoteHome, "proctor", "app", "app", ...parts);
  const gitThere = (...args: string[]) => execFileSync("git", args, { cwd: there(), encoding: "utf8" }).trim();

  test("the first run sends the working tree as it is and runs the job from the asked folder", () => {
    writeFileSync(path.join(repo, "src", "a.txt"), "edited, not committed\n");
    writeFileSync(path.join(repo, "new.txt"), "untracked\n");
    writeFileSync(path.join(repo, ".env"), "KEY=1\n");
    mkdirSync(path.join(repo, ".cache"));
    writeFileSync(path.join(repo, ".cache", "state"), "tool state\n");
    const before = readFileSync(path.join(repo, ".git", "index"));

    const res = run(["sh", "-c", "pwd; cat a.txt; echo to-err >&2; exit 7"], { PROCTOR_REMOTE_CWD: "src" });
    expect(res.status).toBe(7);
    expect(res.stdout).toBe(`${there("src")}\nedited, not committed\n`);
    expect(res.stderr).toContain("to-err");
    expect(res.stderr).toContain("sync(pack)");
    expect(readFileSync(there("new.txt"), "utf8")).toBe("untracked\n");
    expect(readFileSync(there(".env"), "utf8")).toBe("KEY=1\n");
    expect(existsSync(there(".cache"))).toBe(false);
    expect(gitThere("rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
    expect(gitThere("status", "--short")).toBe(" M src/a.txt\n?? new.txt".trim());
    // The worktree's own index is not the one the snapshot was built in.
    expect(readFileSync(path.join(repo, ".git", "index")).equals(before)).toBe(true);
  });

  test("each host of a pool gets only what it lacks, whichever host ran last", () => {
    const on = (host: string) => run(["true"], { PROCTOR_REMOTE_HOST: host }).stderr;
    expect(on("box-1")).toContain("sync(pack)");
    expect(on("box-2")).toContain("sync(pack)");
    writeFileSync(path.join(repo, "src", "a.txt"), "two\n");
    expect(on("box-1")).toContain("sync(loose)");
    expect(on("box-2")).toContain("sync(loose)");
    expect(on("box-1")).toContain("sync(none)");
  });

  test("the report separates execution, preflight and unreachable hosts without changing results", () => {
    const file = path.join(home, "report");
    const env = { PROCTOR_REMOTE_REPORT: file };
    const report = () => JSON.parse(readFileSync(file, "utf8"));
    expect(run(["sh", "-c", "sleep 0.05; exit 1"], { ...env, OSBOX_SLOT: "1", OSBOX_IDLE_MS: "900000" }).status).toBe(1);
    expect(report()).toMatchObject({ stage: "execution", mode: "pack", retries: [], osboxIdleMs: 900000 });
    expect(report().executionMs).toBeGreaterThanOrEqual(40);
    expect(report().startupMs).toBeGreaterThanOrEqual(report().connectMs);
    expect(run(["missing-binary-for-test"], env).status).toBe(75);
    expect(report()).toMatchObject({ stage: "sync", reason: "nobin", missingExecutable: true });
    expect(report().executionMs).toBeUndefined();
    expect(run(["env", "A=one", "missing-binary-for-test"], env).status).toBe(75);
    expect(report().reason).toBe("nobin");
    expect(report().missingExecutable).toBeUndefined();
    expect(run(["true"], { ...env, PROCTOR_REMOTE_SSH: "/usr/bin/false", PROCTOR_REMOTE_WAKE: "" }).status).toBe(75);
    expect(report()).toMatchObject({ stage: "connect", reason: "unreachable" });
    expect(run(["true"], { PROCTOR_REMOTE_REPORT: home }).status).toBe(0);
  });

  test("a started program exiting 75 cannot trigger local fallback", () => {
    const result = run(["sh", "-c", "exit 75"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing local replay");
  });

  test("a later run sends only what changed: an edit, a rename and a removed file", () => {
    expect(run(["true"]).status).toBe(0);
    expect(run(["true"]).stderr).toContain("sync(none)");

    writeFileSync(path.join(repo, "src", "a.txt"), "two\n");
    renameSync(path.join(repo, "gone.txt"), path.join(repo, "kept.txt"));
    const res = run(["cat", "src/a.txt", "kept.txt"]);
    expect(res.stdout).toBe("two\nold\n");
    expect(res.stderr).toContain("sync(loose)");
    expect(existsSync(there("gone.txt"))).toBe(false);
  });

  test("a snapshot sees an edit that keeps a file's size in the second the last one was taken", async () => {
    const file = path.join(repo, "src", "a.txt");
    const indexFile = path.join(home, "kept.index");
    // Early in a second, so both snapshots and the edit after them fall in that same second.
    while (Date.now() % 1000 > 150) await Bun.sleep(5);
    writeFileSync(file, "1\n");
    await snapshotTree({ worktree: repo, indexFile });
    await snapshotTree({ worktree: repo, indexFile });
    writeFileSync(file, "2\n");
    await Bun.sleep(1100);
    const tree = await snapshotTree({ worktree: repo, indexFile });
    expect(git("ls-tree", tree, "src/a.txt")).toContain(git("hash-object", "src/a.txt"));
  });

  test("a new commit moves the remote HEAD, with history cut at 30 commits", { timeout: 30_000 }, () => {
    expect(run(["true"]).status).toBe(0);
    for (let i = 0; i < 31; i++) commit(`c${i}`);
    const res = run(["git", "rev-list", "--count", "HEAD"]);
    expect(res.stderr).toContain("sync(pack)");
    expect(res.stdout).toBe("30\n");
    expect(gitThere("rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
    expect(gitThere("status", "--short")).toBe("");
  });

  test("the job's output arrives whole at a reader slower than the job", () => {
    const job = `"$0" "$1" -- sh -c "head -c 5000000 /dev/zero | tr '\\\\0' x"`;
    const res = spawnSync("sh", ["-c", `${job} | { sleep 3; wc -c; }`, program, repo], {
      encoding: "utf8",
      env: { ...process.env, PROCTOR_REMOTE_HOST: "box", PROCTOR_REMOTE_SSH: ssh, PROCTOR_REMOTE_CACHE: path.join(home, "cache") },
    });
    expect(res.stdout.trim()).toBe("5000000");
  });

  test("a file the last job left behind is gone before the next one runs", () => {
    expect(run(["sh", "-c", "echo made >left.txt; mkdir -p node_modules; echo dep >node_modules/kept"]).status).toBe(0);
    rmSync(path.join(repo, "left.txt"));
    const res = run(["sh", "-c", "ls; cat node_modules/kept"]);
    expect(res.stdout).not.toContain("left.txt");
    expect(res.stdout).toContain("dep");
  });

  test("a slot count that is no number is refused before anything is sent", () => {
    const res = run(["true"], { PROCTOR_REMOTE_SLOTS: "lots" });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("PROCTOR_REMOTE_SLOTS");
    expect(existsSync(there())).toBe(false);
  });

  test("a remote that lost the worktree gets all of it again", () => {
    expect(run(["true"]).status).toBe(0);
    rmSync(there(), { recursive: true, force: true });
    writeFileSync(path.join(repo, "src", "a.txt"), "after the loss\n");
    const res = run(["cat", "src/a.txt", "gone.txt"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("after the loss\nold\n");
  });

  test("a pack the remote refused for a resync doesn't keep the run open after the job ends", { timeout: 30_000 }, () => {
    expect(run(["true"]).status).toBe(0);
    rmSync(there(), { recursive: true, force: true });
    // More than a pipe holds, so a pack nobody reads can't finish on its own.
    writeFileSync(path.join(repo, "big.bin"), randomBytes(1_000_000));
    commit("big");
    const res = spawnSync(program, [repo, "--", "sh", "-c", "wc -c <big.bin"], {
      encoding: "utf8",
      // SIGKILL: on SIGTERM the run would end its children and exit 0, hiding the hang.
      timeout: 15_000,
      killSignal: "SIGKILL",
      env: { ...process.env, PROCTOR_REMOTE_HOST: "box", PROCTOR_REMOTE_SSH: ssh, PROCTOR_REMOTE_CACHE: path.join(home, "cache") },
    });
    expect(res.signal).toBeNull();
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("1000000");
  });

  test("a frozen install failure never counts as execution", () => {
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(home, "bin", "bun"), "#!/bin/sh\necho frozen; exit 1\n");
    const file = path.join(home, "install.report");
    const result = run(["true"], { PROCTOR_REMOTE_REPORT: file });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("frozen\n");
    const report = JSON.parse(readFileSync(file, "utf8"));
    expect(report.stage).toBe("install");
    expect(report.executionMs).toBeUndefined();
  });

  test("bun install runs again only when bun.lock or a package.json changed", () => {
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(repo, "package.json"), '{ "name": "app" }\n');
    expect(run(["true"]).status).toBe(0);
    writeFileSync(path.join(repo, "src", "a.txt"), "two\n");
    expect(run(["true"]).status).toBe(0);
    expect(readFileSync(installs, "utf8")).toBe("install\n");

    writeFileSync(path.join(repo, "package.json"), '{ "name": "app", "version": "2" }\n');
    expect(run(["true"]).status).toBe(0);
    expect(readFileSync(installs, "utf8")).toBe("install\ninstall\n");
  });

  test("the host runs only so many jobs at once, and the next one waits there for a slot", { timeout: 30_000 }, async () => {
    git("worktree", "add", "-q", "--detach", path.join(home, "other"));
    const log = path.join(home, "log");
    // Hold the first slot until the second client actually observes contention.
    const release = path.join(home, "release");
    const job = (worktree: string, name: string) =>
      new Promise<string>((resolve) => {
        const wait = name === "a" ? `i=0; while [ ! -f "${release}" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done` : ":";
        const child = spawn(program, [worktree, "--", "sh", "-c", `echo ${name}-start >>${log}; ${wait}; echo ${name}-end >>${log}`], {
          env: { ...process.env, PROCTOR_REMOTE_HOST: "box", PROCTOR_REMOTE_SSH: ssh, PROCTOR_REMOTE_CACHE: path.join(home, "cache"), PROCTOR_REMOTE_SLOTS: "1", PROCTOR_REMOTE_REPORT: path.join(home, name + ".report") },
        });
        let err = "";
        child.stderr.on("data", (chunk) => {
          err += chunk;
          if (name === "b" && err.includes("waiting for a slot")) writeFileSync(release, "");
        });
        child.on("exit", () => resolve(err));
      });
    const first = job(repo, "a");
    for (let i = 0; i < 200 && !existsSync(log); i++) await Bun.sleep(25);
    const second = await job(path.join(home, "other"), "b");
    await first;
    expect(second).toContain("waiting for a slot on box");
    expect(JSON.parse(readFileSync(path.join(home, "b.report"), "utf8")).slotWaitMs).toBeGreaterThan(0);
    expect(readFileSync(log, "utf8")).toBe("a-start\na-end\nb-start\nb-end\n");
  });

  test("waiting for a slot doesn't count toward PROCTOR_REMOTE_SILENT_LIMIT", { timeout: 30_000 }, async () => {
    git("worktree", "add", "-q", "--detach", path.join(home, "other"));
    const log = path.join(home, "log");
    const job = (worktree: string, script: string, env: Record<string, string>) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(program, [worktree, "--", "sh", "-c", script], {
          env: { ...process.env, PROCTOR_REMOTE_HOST: "box", PROCTOR_REMOTE_SSH: ssh, PROCTOR_REMOTE_CACHE: path.join(home, "cache"), PROCTOR_REMOTE_SLOTS: "1", ...env },
        });
        let err = "";
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("exit", (code) => resolve({ code, err }));
      });
    const first = job(repo, `echo a-start >>${log}; sleep 4; echo a-end >>${log}`, {});
    for (let i = 0; i < 200 && !existsSync(log); i++) await Bun.sleep(25);
    const second = await job(path.join(home, "other"), `echo b-start >>${log}; echo b-end >>${log}`, { PROCTOR_REMOTE_SILENT_LIMIT: "1" });
    await first;
    expect(second.err).toContain("waiting for a slot on box");
    expect(second.err).not.toContain("PROCTOR_REMOTE_SILENT_LIMIT");
    expect(second.code).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("a-start\na-end\nb-start\nb-end\n");
  });

  test("--runtime names the host, its OS and the tool's version there", () => {
    const res = run(["--runtime", repo, "--", "bun"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^box \S+ \S+ 9\.9\.9\n$/);
  });

  test("--runtime uses PROCTOR_REMOTE_RUNTIME_HOST when set so pooled hosts share verdicts", () => {
    const res = run(["--runtime", repo, "--", "bun"], { PROCTOR_REMOTE_RUNTIME_HOST: "pool-ci" });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^pool-ci \S+ \S+ 9\.9\.9\n$/);
  });

  test("a connection that dropped is opened again, once", () => {
    writeFileSync(path.join(home, "drop-once"), "");
    const res = run(["cat", "src/a.txt"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("one\n");
    expect(existsSync(path.join(home, "dropped"))).toBe(true);
  });

  test("a host that doesn't answer is reported, after one try at waking it", () => {
    const woke = path.join(home, "woke");
    const res = run(["true"], { PROCTOR_REMOTE_SSH: "false", PROCTOR_REMOTE_WAKE: `touch ${woke}` });
    expect(res.status).toBe(75);
    expect(res.stderr).toContain("box does not answer");
    expect(existsSync(woke)).toBe(true);
  });

  test("a program the host doesn't have ends the run as not started there, so it can run elsewhere", () => {
    const res = run(["env", "A=1", "proctor-no-such-tool", "--version"]);
    expect(res.status).toBe(75);
    expect(res.stderr).toContain("proctor-no-such-tool is not on box, so the job did not start there");
    // A program the job's folder holds counts as there.
    writeFileSync(path.join(repo, "src", "tool"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
    expect(run(["./tool"], { PROCTOR_REMOTE_CWD: "src" }).stdout).toBe("ran\n");
  });

  // A commit origin has, holding 1 MB that doesn't compress, then an edit not yet committed.
  const pushBigCommit = () => {
    execFileSync("git", ["init", "-q", "--bare", path.join(home, "origin.git")]);
    git("remote", "add", "origin", path.join(home, "origin.git"));
    writeFileSync(path.join(repo, "big.bin"), randomBytes(1_000_000));
    commit("big");
    git("push", "-q", "-u", "origin", "HEAD:main");
    git("remote", "set-head", "origin", "main");
    writeFileSync(path.join(repo, "src", "a.txt"), "not pushed\n");
    writeFileSync(path.join(home, "count-sent"), "");
  };
  const sentBytes = () => statSync(path.join(home, "sent.bin")).size;

  test("the remote fetches pushed commits from origin, so only what isn't pushed is sent", () => {
    pushBigCommit();
    const res = run(["sh", "-c", "cat src/a.txt; wc -c <big.bin"]);
    expect(res.status).toBe(0);
    expect(res.stdout.replace(/^ +/gm, "")).toBe("not pushed\n1000000\n");
    expect(sentBytes()).toBeLessThan(50_000);
    expect(gitThere("rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
    expect(gitThere("status", "--short")).toBe("M src/a.txt");

    // A commit made after the push goes from here, on top of what origin had.
    commit("local only");
    const next = run(["git", "log", "--format=%s", "-n", "2"]);
    expect(next.stdout).toBe("local only\nbig\n");
    expect(sentBytes()).toBeLessThan(50_000);
  });

  test("a merge of a branch from far below what origin has gets that branch's base from origin too", { timeout: 30_000 }, () => {
    // notes.txt is on the old base only: main drops it, and the branch edits it, so the pack sends
    // the branch's copy as a delta against the base's, 32 commits under what origin has.
    writeFileSync(path.join(repo, "notes.txt"), `${randomBytes(20_000).toString("hex").replace(/(.{80})/g, "$1\n")}\n`);
    commit("notes");
    git("checkout", "-q", "-b", "side");
    writeFileSync(path.join(repo, "notes.txt"), `${readFileSync(path.join(repo, "notes.txt"), "utf8")}one more line\n`);
    commit("side");
    git("checkout", "-q", "-");
    git("rm", "-q", "notes.txt");
    for (let i = 0; i < 31; i++) commit(`main ${i}`);
    execFileSync("git", ["init", "-q", "--bare", path.join(home, "origin.git")]);
    git("remote", "add", "origin", path.join(home, "origin.git"));
    git("push", "-q", "-u", "origin", "HEAD:main");
    git("remote", "set-head", "origin", "main");
    spawnSync("git", ["merge", "-q", "--no-edit", "side"], { cwd: repo });
    git("checkout", "side", "--", "notes.txt");
    commit("merge side");

    const res = run(["tail", "-n", "1", "notes.txt"]);
    expect(res.stderr).not.toContain("unresolved");
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("one more line\n");
    expect(gitThere("rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
  });

  test("with PROCTOR_REMOTE_FETCH=off the pushed commits are sent from here", () => {
    pushBigCommit();
    expect(run(["true"], { PROCTOR_REMOTE_FETCH: "off" }).status).toBe(0);
    expect(sentBytes()).toBeGreaterThan(1_000_000);
  });

  test("a remote that can't fetch from origin gets the commits from here, and isn't asked again for an hour", () => {
    pushBigCommit();
    git("remote", "set-url", "origin", path.join(home, "missing.git"));
    const res = run(["wc", "-c", "big.bin"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("1000000");
    expect(res.stderr).toContain("could not fetch");
    expect(sentBytes()).toBeGreaterThan(1_000_000);

    commit("next");
    // The host lacks the pushed commit, so it would fetch again if nothing held it back.
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const next = run(["true"]);
    expect(next.status).toBe(0);
    expect(next.stderr).not.toContain("could not fetch");
  });

  // A git on the remote that notes, for each fetch, its arguments and the token it was handed.
  const watchFetches = () => {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      path.join(home, "bin", "git"),
      `#!/bin/sh\ncase " $* " in *" fetch "*) printf '%s|%s\\n' "$*" "$PROCTOR_GIT_TOKEN" >>"${home}/fetches";; esac\nexec ${realGit} "$@"\n`,
    );
    chmodSync(path.join(home, "bin", "git"), 0o755);
    return () => (existsSync(path.join(home, "fetches")) ? readFileSync(path.join(home, "fetches"), "utf8") : "");
  };
  const tokenCommand = (body: string) => {
    const file = path.join(home, "token-command");
    writeFileSync(file, `#!/bin/sh\necho "$1" >"${home}/token-asked"\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  test("the remote's fetch uses the token PROCTOR_REMOTE_TOKEN prints, given through the environment", () => {
    pushBigCommit();
    const fetches = watchFetches();
    const res = run(["wc", "-c", "big.bin"], { PROCTOR_REMOTE_TOKEN: tokenCommand("echo ghs_test123") });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("1000000");
    expect(sentBytes()).toBeLessThan(50_000);
    expect(readFileSync(path.join(home, "token-asked"), "utf8").trim()).toBe(path.join(home, "origin.git"));
    const [args, token] = fetches().trim().split("|");
    expect(token).toBe("ghs_test123");
    expect(args).toContain("credential.helper=!f()");
    expect(args).not.toContain("ghs_test123");
  });

  test("a token command that prints nothing or fails leaves the remote its own credentials", { timeout: 30_000 }, () => {
    pushBigCommit();
    const fetches = watchFetches();
    expect(run(["true"], { PROCTOR_REMOTE_TOKEN: tokenCommand("true") }).status).toBe(0);
    commit("next");
    git("push", "-q", "origin", "HEAD:main");
    const failed = run(["true"], { PROCTOR_REMOTE_TOKEN: tokenCommand("echo partial; exit 3") });
    expect(failed.status).toBe(0);
    expect(failed.stderr).toContain("PROCTOR_REMOTE_TOKEN exited 3");
    const lines = fetches().trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).not.toContain("credential.helper");
    for (const line of lines) expect(line.endsWith("|")).toBe(true);
  });

  test("bun install gets the token for git dependencies, with ssh URLs for the origin's host sent over https", () => {
    writeFileSync(path.join(repo, "bun.lock"), "{}\n");
    writeFileSync(path.join(repo, "package.json"), '{ "name": "app" }\n');
    pushBigCommit();
    // origin is named by an scp-style URL, as a GitHub clone is; the remote's git reaches it through its own config.
    git("remote", "set-url", "origin", "git@example.test:acme/app.git");
    writeFileSync(path.join(remoteHome, ".gitconfig"), `[url "${home}/origin.git"]\n\tinsteadOf = https://example.test/acme/app.git\n`);
    // A bun on the remote that notes the token and git config each install was handed, and its arguments.
    writeFileSync(
      path.join(home, "bin", "bun"),
      `#!/bin/sh\nif [ "$1" = install ]; then printf '%s|%s|%s|%s|%s\\n' "$PROCTOR_GIT_TOKEN" "$GIT_CONFIG_KEY_2" "$GIT_CONFIG_VALUE_2" "$GIT_CONFIG_VALUE_3" "$*" >>"${installs}"; mkdir -p node_modules; else echo 9.9.9; fi\n`,
    );
    const env = { PROCTOR_REMOTE_TOKEN: tokenCommand("echo ghs_test123") };
    expect(run(["true"], env).status).toBe(0);
    // A changed manifest that isn't committed: nothing to fetch, but the install still needs the token.
    writeFileSync(path.join(repo, "package.json"), '{ "name": "app", "version": "2" }\n');
    expect(run(["true"], env).status).toBe(0);
    const lines = readFileSync(installs, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const [token, key, ssh, scp, args] = line.split("|");
      expect(token).toBe("ghs_test123");
      expect(key).toBe("url.https://example.test/.insteadOf");
      expect(ssh).toBe("ssh://git@example.test/");
      expect(scp).toBe("git@example.test:");
      expect(args).toBe("install --frozen-lockfile");
    }
  });

  test("hostOf names an https URL's host, and nothing for anything else", () => {
    expect(hostOf("https://github.com/acme/app.git")).toBe("github.com");
    expect(hostOf("https://ghe.example.com:8443/acme/app")).toBe("ghe.example.com");
    expect(hostOf("/srv/git/app.git")).toBe("");
  });

  test("no token is asked for when the run doesn't fetch", () => {
    pushBigCommit();
    expect(run(["true"], { PROCTOR_REMOTE_FETCH: "off", PROCTOR_REMOTE_TOKEN: tokenCommand("echo ghs_x") }).status).toBe(0);
    expect(existsSync(path.join(home, "token-asked"))).toBe(false);
  });

  test("an upload that takes too long ends the run with 75 before the job starts", { timeout: 30_000 }, () => {
    // More than any pipe or socket buffers, so the stalled link backs up to the pack itself.
    writeFileSync(path.join(repo, "big.bin"), randomBytes(16_000_000));
    writeFileSync(path.join(home, "stall"), "");
    const started = Date.now();
    const res = run(["sh", "-c", "echo ran"], { PROCTOR_REMOTE_UPLOAD_LIMIT: "2" });
    expect(res.status).toBe(75);
    expect(res.stdout).not.toContain("ran");
    expect(res.stderr).toContain("took over 2s");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test("a job whose connection dropped is reported and stopped on the remote", { timeout: 30_000 }, async () => {
    writeFileSync(path.join(home, "cut"), "");
    const log = path.join(home, "log");
    const res = run(["sh", "-c", `echo start >>${log}; sleep 3; echo end >>${log}`]);
    expect(res.status).toBe(255);
    expect(res.stderr).toMatch(/ssh exited 255 \d+s into the job: the connection to box dropped/);
    await Bun.sleep(3500);
    expect(readFileSync(log, "utf8")).toBe("start\n");
  });

  test("a job that goes silent past PROCTOR_REMOTE_SILENT_LIMIT is stopped with 124, naming its stage", { timeout: 30_000 }, () => {
    const started = Date.now();
    const res = run(["sh", "-c", "echo begun; sleep 20; echo never"], { PROCTOR_REMOTE_SILENT_LIMIT: "2" });
    expect(res.status).toBe(124);
    expect(res.stdout).toContain("begun");
    expect(res.stdout).not.toContain("never");
    expect(res.stderr).toContain("nothing from box for 2s while the job was running");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test("output on stderr alone keeps a run alive past PROCTOR_REMOTE_SILENT_LIMIT", { timeout: 30_000 }, () => {
    const res = run(["sh", "-c", "for i in 1 2 3 4 5 6; do echo tick $i >&2; sleep 0.5; done; echo done"], {
      PROCTOR_REMOTE_SILENT_LIMIT: "2",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("done");
    expect(res.stderr).toContain("tick 6");
    expect(res.stderr).not.toContain("PROCTOR_REMOTE_SILENT_LIMIT");
  });

  test("a signal ends the run and is not mistaken for a dropped connection", { timeout: 30_000 }, async () => {
    writeFileSync(path.join(home, "like-ssh"), "");
    const log = path.join(home, "log");
    const child = spawn(program, [repo, "--", "sh", "-c", `echo start >>${log}; sleep 3; echo end >>${log}`], {
      env: { ...process.env, PROCTOR_REMOTE_HOST: "box", PROCTOR_REMOTE_SSH: ssh, PROCTOR_REMOTE_CACHE: path.join(home, "cache") },
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
    for (let i = 0; i < 200 && !existsSync(log); i++) await Bun.sleep(25);
    child.kill("SIGTERM");
    expect(await exited).toBe("SIGTERM");
    await Bun.sleep(3500);
    expect(readFileSync(log, "utf8")).toBe("start\n");
  });

  describe("the branches a job compares with", () => {
    // main, pushed, then a branch with a commit of its own, as an agent's worktree has it.
    const branchOff = (behind = 0) => {
      execFileSync("git", ["init", "-q", "--bare", path.join(home, "origin.git")]);
      git("remote", "add", "origin", path.join(home, "origin.git"));
      git("branch", "-M", "main");
      git("push", "-q", "origin", "main");
      git("remote", "set-head", "origin", "main");
      git("checkout", "-q", "-b", "feature");
      writeFileSync(path.join(repo, "src", "a.txt"), "changed\n");
      commit("feature");
      if (behind) {
        git("checkout", "-q", "main");
        for (let i = 0; i < behind; i++) commit(`main ${i}`);
        git("push", "-q", "origin", "main");
        git("checkout", "-q", "feature");
      }
    };
    const DIFF = ["git", "diff", "--name-only", "origin/main...HEAD"];

    for (const fetch of ["on", "off"]) {
      test(`a diff against origin/main finds the branch's changes (PROCTOR_REMOTE_FETCH=${fetch})`, { timeout: 30_000 }, () => {
        // Further from the branch than the 30 commits the remote gets by default.
        branchOff(35);
        const res = run(DIFF, { PROCTOR_REMOTE_FETCH: fetch });
        expect(res.stdout).toBe("src/a.txt\n");
        expect(run(["git", "diff", "--name-only", "main...HEAD"], { PROCTOR_REMOTE_FETCH: fetch }).stdout).toBe("src/a.txt\n");
        expect(run(["git", "rev-parse", "--abbrev-ref", "origin/HEAD"], { PROCTOR_REMOTE_FETCH: fetch }).stdout).toBe("origin/main\n");
      });
    }

    test("a branch that moves while HEAD and the files stay moves there too", { timeout: 30_000 }, () => {
      branchOff();
      expect(run(["git", "rev-parse", "origin/main"]).stdout.trim()).toBe(git("rev-parse", "origin/main"));
      git("push", "-q", "origin", "feature:main");
      expect(run(["git", "rev-parse", "origin/main"]).stdout.trim()).toBe(git("rev-parse", "feature"));
      expect(run(DIFF).stdout).toBe("");
    });

    test("a branch the command names goes along, and one deleted here goes there", { timeout: 30_000 }, () => {
      branchOff();
      git("branch", "stacked", "feature");
      commit("on top");
      expect(run(["git", "log", "--format=%s", "stacked..HEAD"]).stdout).toBe("on top\n");
      git("branch", "-D", "stacked");
      expect(run(["git", "rev-parse", "-q", "--verify", "stacked"]).status).toBe(1);
    });

    test("a branch origin no longer has is named, and the run goes on with the rest", { timeout: 30_000 }, () => {
      branchOff();
      git("checkout", "-q", "--orphan", "lost");
      commit("lost");
      git("push", "-q", "origin", "lost");
      git("checkout", "-q", "feature");
      git("branch", "-q", "-D", "lost");
      rmSync(path.join(home, "origin.git"), { recursive: true });
      execFileSync("git", ["init", "-q", "--bare", path.join(home, "origin.git")]);
      execFileSync("git", ["push", "-q", path.join(home, "origin.git"), "main"], { cwd: repo });
      const res = run([...DIFF, "--", "src", "origin/lost"]);
      expect(res.stdout).toBe("src/a.txt\n");
      expect(res.stderr).toContain("could not get refs/remotes/origin/lost");
      expect(res.stderr).not.toContain("could not fetch");
    });
  });

  describe("the files a run makes", () => {
    test("a run that made none says nothing and copies nothing", () => {
      const res = run(["cat", "src/a.txt"]);
      expect(res.stdout).toBe("one\n");
      expect(res.stderr).not.toMatch(/copied|stayed|deleted/);
      expect(git("status", "--short")).toBe("");
    });

    const here = (...parts: string[]) => path.join(repo, ...parts);
    const read = (...parts: string[]) => readFileSync(here(...parts), "utf8");

    test("what it changed or created comes back, with its reports, and is listed", () => {
      writeFileSync(here(".gitignore"), ".env\n.cache/\nnode_modules/\n/e2e/.report\ndist/\n");
      const res = run(["sh", "-c", `echo new >src/a.txt; echo made >"src/b c.txt"; chmod +x "src/b c.txt"
        mkdir -p e2e/.report/data .cache dist; echo html >e2e/.report/index.html; echo png >e2e/.report/data/1.png
        echo x >.cache/state; echo x >dist/app.js; rm gone.txt; printf 'no newline'; exit 3`]);
      expect(res.status).toBe(3);
      expect(res.stdout).toBe("no newline");
      expect(read("src", "a.txt")).toBe("new\n");
      expect(read("src", "b c.txt")).toBe("made\n");
      expect(statSync(here("src", "b c.txt")).mode & 0o111).not.toBe(0);
      expect(read("e2e", ".report", "index.html")).toBe("html\n");
      expect(read("e2e", ".report", "data", "1.png")).toBe("png\n");
      // Caches and builds belong to the host, and nothing here is deleted.
      expect(existsSync(here(".cache"))).toBe(false);
      expect(existsSync(here("dist"))).toBe(false);
      expect(read("gone.txt")).toBe("old\n");
      expect(res.stderr).toContain("copied 4 files this run made on box into this worktree:\n  e2e/.report/data/1.png\n");
      expect(res.stderr).toContain("the run deleted 1 file on box but not in this worktree");
    });

    test("a file edited, created or deleted here during the run stays, and the run's copy is kept aside", () => {
      // The job stands in for both sides: `repo` is this machine's worktree.
      const res = run(["sh", "-c", `echo theirs >src/a.txt; echo theirs >new.txt; echo theirs >gone.txt
        echo mine >"${repo}/src/a.txt"; echo mine >"${repo}/new.txt"; rm "${repo}/gone.txt"`]);
      expect(res.status).toBe(0);
      expect(read("src", "a.txt")).toBe("mine\n");
      expect(read("new.txt")).toBe("mine\n");
      expect(existsSync(here("gone.txt"))).toBe(false);
      const kept = /the run's copies are in (\S+):/.exec(res.stderr)?.[1] ?? "";
      expect(readFileSync(path.join(kept, "src", "a.txt"), "utf8")).toBe("theirs\n");
      expect(readdirSync(kept).sort()).toEqual(["gone.txt", "new.txt", "src"]);
    });

    test("an uncommitted edit from before the run is what the run changed, so its version comes back", () => {
      writeFileSync(here("src", "a.txt"), "edited\n");
      expect(run(["sh", "-c", "cat src/a.txt; echo more >>src/a.txt"]).stdout).toBe("edited\n");
      expect(read("src", "a.txt")).toBe("edited\nmore\n");
    });

    test("a later run brings back only its own reports, over the ones an earlier run left", () => {
      writeFileSync(here(".gitignore"), "test-results/\n");
      run(["sh", "-c", "mkdir -p test-results; echo 1 >test-results/one; echo 1 >test-results/two"]);
      rmSync(here("test-results", "one"));
      const res = run(["sh", "-c", "echo 2 >test-results/two"]);
      expect(existsSync(here("test-results", "one"))).toBe(false);
      expect(read("test-results", "two")).toBe("2\n");
      expect(res.stderr).toContain("copied 1 file this run made on box into this worktree:\n  test-results/two\n");
    });

    test("a file never lands outside the worktree through a link", () => {
      const outside = path.join(home, "outside");
      mkdirSync(outside);
      writeFileSync(here(".gitignore"), "test-results\n");
      symlinkSync(outside, here("test-results"));
      run(["sh", "-c", "rm -rf test-results; mkdir test-results; echo x >test-results/a; ln -s /etc/passwd link; echo ok >made.txt"]);
      expect(read("made.txt")).toBe("ok\n");
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(here("link"))).toBe(false);
    });

    test("a package names more ignored files to bring back, and a setting leaves them all there", () => {
      writeFileSync(here(".gitignore"), "out/\nnode_modules/\n");
      writeFileSync(here("package.json"), JSON.stringify({ proctor: { artifacts: ["out/*.json"] } }));
      const job = ["sh", "-c", "mkdir -p out; echo 1 >out/a.json; echo 1 >out/b.js"];
      expect(run(job, { PROCTOR_REMOTE_FILES: "off" }).stderr).not.toContain("copied");
      expect(existsSync(here("out"))).toBe(false);
      run(job);
      expect(readdirSync(here("out"))).toEqual(["a.json"]);
    });

    describe("of 32 KB and up", () => {
      const received = () => path.join(home, "cache", "app", "received");
      const shots = (...files: [name: string, letter: string][]) =>
        ["sh", "-c", `mkdir -p test-results; ${files.map(([name, letter]) => `head -c 40000 /dev/zero | tr '\\0' ${letter} >"test-results/${name}"`).join("; ")}`];
      const letterOf = (name: string) => {
        const text = read("test-results", name);
        expect(text).toBe(text.charAt(0).repeat(40_000));
        return text.charAt(0);
      };
      beforeEach(() => writeFileSync(here(".gitignore"), "test-results/\n"));

      test("come back whole, once for each content, and are not sent again", () => {
        const made = shots(["a one.png", "a"], ["same.png", "a"], ["b.png", "b"])[2];
        const res = run(["sh", "-c", `${made}; chmod +x test-results/b.png; echo small >test-results/c.txt`]);
        expect(["a one.png", "same.png", "b.png"].map(letterOf)).toEqual(["a", "a", "b"]);
        expect(read("test-results", "c.txt")).toBe("small\n");
        expect(statSync(here("test-results", "b.png")).mode & 0o111).not.toBe(0);
        expect(statSync(here("test-results", "same.png")).mode & 0o111).toBe(0);
        expect(res.stderr).toContain("copied 4 files this run made on box");
        expect(readdirSync(received())).toHaveLength(2);

        // What is kept here is used as it is, so a mark in it shows that nothing was sent.
        const [kept = ""] = readdirSync(received()).filter((blob) => readFileSync(path.join(received(), blob), "utf8").startsWith("a"));
        writeFileSync(path.join(received(), kept), "k".repeat(40_000));
        rmSync(here("test-results"), { recursive: true });
        run(shots(["again.png", "a"], ["new.png", "n"]));
        expect(["again.png", "new.png"].map(letterOf)).toEqual(["k", "n"]);
        expect(readdirSync(received())).toHaveLength(3);
      });

      test("that arrive as something else are not copied", () => {
        const damaging = path.join(home, "damaging-ssh");
        writeFileSync(damaging, `#!/bin/sh
case "$*" in *".blobs -czf"*) for f in "${remoteHome}"/proctor/*/*/.git/proctor-files/*.blobs/*; do echo bad >"$f"; done ;; esac
exec "${ssh}" "$@"
`, { mode: 0o755 });
        const res = run(["sh", "-c", `${shots(["a.png", "a"])[2]}; echo small >test-results/c.txt`], { PROCTOR_REMOTE_SSH: damaging });
        expect(res.status).toBe(0);
        expect(res.stderr).toContain("1 file of 32 KB and up could not be fetched, so they are still on box");
        expect(readdirSync(here("test-results"))).toEqual(["c.txt"]);
        expect(readdirSync(received())).toEqual([]);
      });

      test("are dropped here a week after the last run that made them", () => {
        run(shots(["a.png", "a"], ["b.png", "b"]));
        const old = new Date(Date.now() - 8 * 24 * 3600_000);
        for (const blob of readdirSync(received())) utimesSync(path.join(received(), blob), old, old);
        run(shots(["a.png", "a"]));
        expect(readdirSync(received())).toHaveLength(1);
      });
    });

    test("reports over the limit stay there, and a changed file still comes back", () => {
      writeFileSync(here(".gitignore"), "test-results/\n");
      const res = run(["sh", "-c", "echo new >src/a.txt; mkdir test-results; head -c 3000000 /dev/zero >test-results/trace"], { PROCTOR_REMOTE_FILES_LIMIT: "1" });
      expect(read("src", "a.txt")).toBe("new\n");
      expect(existsSync(here("test-results"))).toBe(false);
      expect(res.stderr).toContain("3 MB of reports stayed on box, over PROCTOR_REMOTE_FILES_LIMIT");
    });
  });

  test("a host that can't write the worktree ends the run as not started there, so it can run elsewhere", () => {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(home, "bin", "git"), `#!/bin/sh\n[ "$1" = index-pack ] && { echo "fatal: write error: No space left on device" >&2; exit 128; }\nexec ${realGit} "$@"\n`, { mode: 0o755 });
    const report = path.join(home, "report");
    const res = run(["true"], { PROCTOR_REMOTE_REPORT: report });
    expect(res.status).toBe(75);
    expect(res.stderr).toContain("No space left on device");
    expect(res.stderr).toContain("box could not set the worktree up, so the job did not start there");
    expect(JSON.parse(readFileSync(report, "utf8")).reason).toBe("setup");
  });

  test("a host low on disk drops worktrees unused for an hour, never this one or one in use", () => {
    const other = (name: string, minutes: number) => {
      const dir = path.join(remoteHome, "proctor", "other", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, ".proctor-lock"), "");
      const at = new Date(Date.now() - minutes * 60_000);
      utimesSync(path.join(dir, ".proctor-lock"), at, at);
      return dir;
    };
    const df = (kb: number) =>
      writeFileSync(path.join(home, "bin", "df"), `#!/bin/sh\necho head; echo "disk 1 1 ${kb} 1% /"\n`, { mode: 0o755 });
    const [old, recent, busy] = [other("old", 300), other("recent", 5), other("busy", 300)];
    const unmanaged = path.join(remoteHome, "proctor", "other", "notes");
    mkdirSync(unmanaged);
    const holder = spawn("perl", ["-e", `use Fcntl qw(:flock); open(my $f, ">>", $ARGV[0]); flock($f, LOCK_EX); $| = 1; print "held\n"; sleep 60`, path.join(busy, ".proctor-lock")], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      execFileSync("sh", ["-c", `for i in $(seq 100); do perl -e 'use Fcntl qw(:flock); open(my $f, ">>", $ARGV[0]); exit(flock($f, LOCK_EX | LOCK_NB) ? 1 : 0)' "$1" && exit 0; sleep 0.05; done; exit 1`, "sh", path.join(busy, ".proctor-lock")]);
      df(50_000_000);
      expect(run(["true"]).status).toBe(0);
      expect(existsSync(old)).toBe(true);
      df(1000);
      const res = run(["true"]);
      expect(res.status).toBe(0);
      expect(res.stderr).toContain("low disk: removed other/old");
      expect([old, recent, busy, unmanaged, there()].map((dir) => existsSync(dir))).toEqual([false, true, true, true, true]);
    } finally {
      holder.kill("SIGKILL");
    }
  }, 20_000);
});

test("withoutFilesLine takes the line out wherever the chunks split it, and passes on what only looks like it", () => {
  const text = "a\x1eproctor-files other 1 2\nb\x1eproctor-files id 3 4 5\n";
  for (let cut = 0; cut <= text.length; cut++) {
    const out: Buffer[] = [];
    const filter = withoutFilesLine("id", (chunk) => out.push(Buffer.from(chunk)));
    filter.push(Buffer.from(text.slice(0, cut)));
    filter.push(Buffer.from(text.slice(cut)));
    expect(filter.end()).toEqual({ leftMb: 3, deleted: 4, offered: 5 });
    expect(Buffer.concat(out).toString()).toBe("a\x1eproctor-files other 1 2\nb");
  }
});

test("listFiles names a few files, and counts many by folder", () => {
  expect(listFiles(["a/1", "b"])).toBe("  a/1\n  b\n");
  const many = Array.from({ length: 20 }, (_, i) => `e2e/.report/data/${i}`);
  expect(listFiles([...many, "e2e/__snapshots__/x.yml"])).toBe("  e2e/.report/data/ (20 files)\n  e2e/__snapshots__/ (1 file)\n");
});
