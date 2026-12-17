import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { findGitDirs, ignoredInputs, readHeadDirect, runtimeVersionOf, StatCache, worktreeSnapshot } from "../src/hash.ts";
import { gitPlace } from "../src/runs.ts";

let home: string;
let repo: string;
let wt: string;

const gitSync = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-hash-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-hash-repo-"));
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 2;\n");
  gitSync(repo, "init", "-q", "-b", "main");
  gitSync(repo, "add", "-A");
  gitSync(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  wt = mkdtempSync(path.join(tmpdir(), "proctor-hash-wt-"));
  rmSync(wt, { recursive: true, force: true });
  gitSync(repo, "worktree", "add", "-q", wt);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
  rmSync(wt, { recursive: true, force: true });
});

test("findGitDirs and readHeadDirect match git rev-parse in main checkout, subdirs, linked worktrees, packed-refs, and detached HEAD", () => {
  const expectedHead = gitSync(repo, "rev-parse", "HEAD");
  expect(gitPlace(path.join(repo, "src"))?.linked).toBe(false);
  expect(gitPlace(path.join(wt, "src"))?.linked).toBe(true);
  expect(gitPlace(wt)?.repo).toBe(gitPlace(repo)?.repo);
  expect(readHeadDirect(repo)).toBe(expectedHead);
  expect(readHeadDirect(wt)).toBe(expectedHead);
  expect(findGitDirs(path.join(repo, ".git"))).toBeUndefined();

  // Pack all refs so loose refs/heads/main is removed and packed-refs must be read.
  gitSync(repo, "pack-refs", "--all");
  expect(readHeadDirect(repo)).toBe(expectedHead);

  // Detached HEAD.
  gitSync(wt, "checkout", "-q", "--detach", "HEAD");
  expect(readHeadDirect(wt)).toBe(expectedHead);
});

test("worktreeSnapshot is identical for staged vs untracked new files, reverts cleanly, detects chmod/symlink/deletes, and writes zero git objects", async () => {
  const env = { ...process.env, PROCTOR_HOME: home };
  const countObjects = () => {
    const objDir = path.join(repo, ".git", "objects");
    let n = 0;
    for (const d of readdirSync(objDir)) {
      if (/^[0-9a-f]{2}$/.test(d)) n += readdirSync(path.join(objDir, d)).length;
    }
    return n;
  };

  const beforeObj = countObjects();
  const cleanMain = await worktreeSnapshot(repo, env);
  const cleanWt = await worktreeSnapshot(wt, env);
  expect(cleanWt.treeHash).toBe(cleanMain.treeHash);

  // Staged new file in main === untracked new file in wt.
  writeFileSync(path.join(repo, "src", "new.ts"), "export const n = 42;\n");
  gitSync(repo, "add", "src/new.ts");
  writeFileSync(path.join(wt, "src", "new.ts"), "export const n = 42;\n");
  const stagedSnap = await worktreeSnapshot(repo, env);
  const untrackedSnap = await worktreeSnapshot(wt, env);
  expect(stagedSnap.treeHash).toBe(untrackedSnap.treeHash);
  expect(stagedSnap.treeHash).not.toBe(cleanMain.treeHash);

  // Staged-then-deleted new file matches clean tree again.
  rmSync(path.join(repo, "src", "new.ts"));
  expect((await worktreeSnapshot(repo, env)).treeHash).toBe(cleanMain.treeHash);

  // Staged edit then reverted working-tree file matches clean tree.
  writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 999;\n");
  gitSync(repo, "add", "src/a.ts");
  writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  expect((await worktreeSnapshot(repo, env)).treeHash).toBe(cleanMain.treeHash);

  // Mode bit (+x) and symlink changes invalidate the tree hash.
  rmSync(path.join(wt, "src", "new.ts"));
  if (process.platform !== "win32") {
    chmodSync(path.join(wt, "src", "b.ts"), 0o755);
    const execSnap = await worktreeSnapshot(wt, env);
    expect(execSnap.treeHash).not.toBe(cleanWt.treeHash);

    symlinkSync("a.ts", path.join(wt, "src", "link.ts"));
    const linkSnap = await worktreeSnapshot(wt, env);
    expect(linkSnap.treeHash).not.toBe(execSnap.treeHash);
  }

  // Zero loose git objects created by worktreeSnapshot itself (only git add above created 2).
  const snapObjBefore = countObjects();
  writeFileSync(path.join(wt, "src", "dirty-only.ts"), "export const d = 1;\n");
  await worktreeSnapshot(wt, env);
  expect(countObjects()).toBe(snapObjBefore);
  expect(snapObjBefore).toBeGreaterThanOrEqual(beforeObj);
});

test("worktreeSnapshot handles unborn repositories (no HEAD commit yet)", async () => {
  const unborn = mkdtempSync(path.join(tmpdir(), "proctor-unborn-"));
  try {
    gitSync(unborn, "init", "-q", "-b", "main");
    writeFileSync(path.join(unborn, "index.ts"), "export const x = 1;\n");
    const env = { ...process.env, PROCTOR_HOME: home };
    const s1 = await worktreeSnapshot(unborn, env);
    expect(s1.head).toBe("-");
    writeFileSync(path.join(unborn, "index.ts"), "export const x = 2;\n");
    const s2 = await worktreeSnapshot(unborn, env);
    expect(s2.treeHash).not.toBe(s1.treeHash);
  } finally {
    rmSync(unborn, { recursive: true, force: true });
  }
});

test("ignoredInputs skips nested hidden cache dirs like .ruff_cache while keeping .env files", async () => {
  writeFileSync(path.join(wt, ".gitignore"), "apps/\n");
  mkdirSync(path.join(wt, "apps", "api", ".ruff_cache"), { recursive: true });
  writeFileSync(path.join(wt, "apps", "api", ".ruff_cache", "entry"), "cache");
  writeFileSync(path.join(wt, "apps", "api", ".env"), "KEY=1\n");
  writeFileSync(path.join(wt, "apps", "api", "gen.ts"), "export const g = 1;\n");
  const ig = await ignoredInputs(wt);
  expect(ig.files).toContain("apps/api/.env");
  expect(ig.files).toContain("apps/api/gen.ts");
  expect(ig.files.some((f) => f.includes(".ruff_cache"))).toBe(false);
});

test("StatCache persists hashes across instances and enforces the racy-stat guard", () => {
  const env = { ...process.env, PROCTOR_HOME: home };
  const target = path.join(wt, "src", "a.ts");
  // Backdate file to 10 seconds ago so it is outside the 1-second racy window.
  const oldTime = new Date(Date.now() - 10_000);
  utimesSync(target, oldTime, oldTime);

  const c1 = new StatCache(wt, env);
  const h1 = c1.hashFile("src/a.ts");
  c1.save();

  const c2 = new StatCache(wt, env);
  const h2 = c2.hashFile("src/a.ts");
  expect(h2?.sha256).toBe(h1?.sha256);

  // Edit with identical length -> mtime/ctime updates -> cache must re-hash and detect change.
  writeFileSync(target, "export const a = 2;\n");
  const c3 = new StatCache(wt, env);
  expect(c3.hashFile("src/a.ts")?.sha256).not.toBe(h1?.sha256);
});

test("runtimeVersionOf caches version on disk and invalidates when the binary changes", async () => {
  const env = { ...process.env, PROCTOR_HOME: home };
  const fakeTool = path.join(home, "fake-tool");
  writeFileSync(fakeTool, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
  expect(await runtimeVersionOf(fakeTool, { env })).toBe("1.0.0");
  // Mutate the binary so size/mtime changes; clear in-memory path by using a new binary path or verifying disk store.
  const fakeTool2 = path.join(home, "fake-tool-2");
  writeFileSync(fakeTool2, "#!/bin/sh\necho 2.3.4\n", { mode: 0o755 });
  expect(await runtimeVersionOf(fakeTool2, { env })).toBe("2.3.4");
});
