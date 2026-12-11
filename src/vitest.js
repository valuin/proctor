// Vitest adapter for proctor: detects `vitest run` (direct, npx/bunx/pnpm exec,
// package.json test scripts, and workspace `--filter` commands), tracks per-worktree
// passing baselines, and delegates test selection to Vitest's native `vitest related`
// + per-worktree `--experimental.fsModuleCache` + dynamic `--maxWorkers`.
//
// Plain JS (Node + Bun compatible); types live in vitest.d.ts.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { discoverWorkspacePackages, globToRegExp, tokenizeSimpleCommand } from "./bun-test.js";
import { envForKey, ignoredInputsHash } from "./cas.js";

const execFileAsync = promisify(execFile);

/** @param {string} p */
const toPosix = (p) => p.split(path.sep).join("/");

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less)$/i;
const DOC_FILE_RE = /(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE|AUTHORS|CODE_OF_CONDUCT|SECURITY)(?:\.[^/]+)?$|\.(?:md|mdx)$/i;
const TEST_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|__snapshots__|testdata)\//i;
const CONFIG_FILE_RE =
  /(^|\/)(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|vitest\.config\.[^/]+|vite\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|\.env(?:\.[^/]+)?)$/i;

const REJECT_FLAGS = new Set([
  "--watch",
  "-w",
  "--ui",
  "--open",
  "--standalone",
  "--help",
  "-h",
  "--version",
  "--clearCache",
  "--listTags",
]);

const NO_SELECT_FLAGS = new Set([
  "--changed",
  "--coverage",
  "--bail",
  "--shard",
  "--only",
  "-u",
  "--update",
  "-t",
  "--testNamePattern",
  "--reporter",
  "--outputFile",
  "--mergeReports",
  "--typecheck",
  "--browser",
  "--inspect",
  "--inspectBrk",
  "--tagsFilter",
  "--project",
]);

const VALUE_FLAGS = new Set([
  "-r",
  "--root",
  "-c",
  "--config",
  "-u",
  "--update",
  "-t",
  "--testNamePattern",
  "--dir",
  "--api",
  "--silent",
  "--reporter",
  "--outputFile",
  "--mode",
  "--browser",
  "--pool",
  "--execArgv",
  "--vmMemoryLimit",
  "--maxWorkers",
  "--max-workers",
  "--environment",
  "--shard",
  "--changed",
  "--testTimeout",
  "--hookTimeout",
  "--bail",
  "--retry",
  "--diff",
  "--exclude",
  "--project",
  "--slowTestThreshold",
  "--teardownTimeout",
  "--maxConcurrency",
  "--attachmentsDir",
  "--configLoader",
  "--mergeReports",
  "--tagsFilter",
  "--experimental.fsModuleCachePath",
  "--experimental.vcsProvider",
]);

/** @type {Map<string, { raw: string, major: number }>} */
const versionCache = new Map();

/**
 * Walks up from `cwd` to locate a local `node_modules/.bin/vitest`.
 * @param {string} cwd
 * @returns {string | undefined}
 */
export function resolveLocalVitestBin(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, "node_modules", ".bin", "vitest");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Parses `tokens` starting at a vitest invocation (`vitest`, `bunx vitest`, `npx vitest`,
 * `bun x vitest`, `pnpm exec vitest`, `yarn vitest`).
 * Returns `{ binPrefix, rawArgs }` or `undefined` if not a vitest run command.
 * @param {string[]} tokens
 * @param {string} cwd
 * @returns {{ binPrefix: string[], rawArgs: string[] } | undefined}
 */
function parseVitestTokens(tokens, cwd) {
  if (tokens.length === 0) return undefined;
  const bin = path.basename(tokens[0] ?? "");
  let vitestIdx = -1;
  /** @type {string[]} */
  let fallbackPrefix = [];

  if (bin === "vitest") {
    vitestIdx = 0;
    fallbackPrefix = [tokens[0] ?? "vitest"];
  } else if (bin === "npx" || bin === "bunx") {
    let i = 1;
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) i++;
    if (path.basename(tokens[i] ?? "") === "vitest") {
      vitestIdx = i;
      fallbackPrefix = tokens.slice(0, i + 1);
    }
  } else if ((bin === "bun" || bin === "pnpm" || bin === "npm") && (tokens[1] === "x" || tokens[1] === "exec")) {
    if (path.basename(tokens[2] ?? "") === "vitest") {
      vitestIdx = 2;
      fallbackPrefix = tokens.slice(0, 3);
    }
  } else if (bin === "yarn" && path.basename(tokens[1] ?? "") === "vitest") {
    vitestIdx = 1;
    fallbackPrefix = tokens.slice(0, 2);
  }

  if (vitestIdx < 0) return undefined;
  const afterBin = tokens.slice(vitestIdx + 1);
  const sub = afterBin[0] ?? "";
  /** @type {string[]} */
  let rawArgs;
  if (sub === "run") {
    rawArgs = afterBin.slice(1);
  } else if (["watch", "dev", "bench", "init", "list", "complete", "related"].includes(sub)) {
    return undefined;
  } else if (afterBin.includes("--run")) {
    rawArgs = afterBin.filter((a) => a !== "--run");
  } else {
    return undefined;
  }

  const localBin = resolveLocalVitestBin(cwd);
  const binPrefix = localBin ? [localBin] : fallbackPrefix;
  return { binPrefix, rawArgs };
}

/** @type {import("./vitest.d.ts").expandVitestCommand} */
export function expandVitestCommand({ argv, cwd }) {
  if (argv.length === 0) return undefined;
  const bin = path.basename(argv[0] ?? "");
  const sub = argv[1] ?? "";

  /** @type {Record<string, string>} */
  const scriptEnv = {};
  /** @type {string | undefined} */
  let expandedFromScript;
  /** @type {{ binPrefix: string[], rawArgs: string[] } | undefined} */
  let parsed;

  if ((bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn") && (sub === "run" || sub === "test")) {
    const scriptName = sub === "test" ? "test" : (argv[2] ?? "");
    if (!(scriptName === "test" || scriptName.startsWith("test:"))) return undefined;
    const pkgPath = path.join(cwd, "package.json");
    if (!existsSync(pkgPath)) return undefined;
    let script;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      script = pkg?.scripts?.[scriptName];
    } catch {
      return undefined;
    }
    if (typeof script !== "string") return undefined;
    const tokens = tokenizeSimpleCommand(script);
    if (!tokens) return undefined;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) {
      const tok = tokens[idx] ?? "";
      const eq = tok.indexOf("=");
      scriptEnv[tok.slice(0, eq)] = tok.slice(eq + 1);
      idx++;
    }
    const baseParsed = parseVitestTokens(tokens.slice(idx), cwd);
    if (!baseParsed) return undefined;
    const argStart = sub === "test" ? 2 : 3;
    const forwarded = argv[argStart] === "--" ? argv.slice(argStart + 1) : argv.slice(argStart);
    parsed = { binPrefix: baseParsed.binPrefix, rawArgs: [...baseParsed.rawArgs, ...forwarded] };
    expandedFromScript = scriptName;
  } else {
    parsed = parseVitestTokens(argv, cwd);
  }

  if (!parsed) return undefined;

  /** @type {string[]} */
  const passThroughFlags = [];
  /** @type {string[]} */
  const keyFlags = [];
  /** @type {string[]} */
  const positionals = [];
  /** @type {string | undefined} */
  let requestedMaxWorkers;
  let hasCustomCache = false;
  let canSelect = true;

  const { rawArgs } = parsed;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i] ?? "";
    if (a === "--") {
      positionals.push(...rawArgs.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined;

    if (REJECT_FLAGS.has(flag)) return undefined;
    if (NO_SELECT_FLAGS.has(flag) || flag.startsWith("--outputFile.") || flag.startsWith("--coverage.")) {
      canSelect = false;
    }
    if (
      flag === "--no-cache" ||
      flag === "--cache" ||
      flag === "--experimental.fsModuleCache" ||
      flag === "--experimental.fsModuleCachePath"
    ) {
      hasCustomCache = true;
    }

    if (flag === "--maxWorkers" || flag === "--max-workers") {
      const val = inlineVal ?? rawArgs[++i];
      if (!val) return undefined;
      requestedMaxWorkers = val;
      passThroughFlags.push(`${flag}=${val}`);
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineVal !== undefined) {
        passThroughFlags.push(a);
        keyFlags.push(`${flag}=${inlineVal}`);
      } else {
        // Optional-value flags like `--changed` or `--silent` might not have a following value.
        const next = rawArgs[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          passThroughFlags.push(flag, next);
          keyFlags.push(`${flag}=${next}`);
          i++;
        } else {
          passThroughFlags.push(flag);
          keyFlags.push(flag);
        }
      }
      continue;
    }

    passThroughFlags.push(a);
    keyFlags.push(a);
  }

  // Never narrow a command already aimed at specific files or filters.
  if (positionals.length > 0) canSelect = false;

  return {
    binPrefix: parsed.binPrefix,
    expandedFromScript,
    scriptEnv,
    passThroughFlags,
    keyFlags: keyFlags.sort(),
    positionals,
    requestedMaxWorkers,
    hasCustomCache,
    canSelect,
  };
}

/** @type {import("./vitest.d.ts").expandVitestWorkspaceCommand} */
export function expandVitestWorkspaceCommand({ argv, cwd }) {
  const bin = path.basename(argv[0] ?? "");
  if (bin !== "bun" && bin !== "pnpm") return undefined;

  const pkgPath = path.join(cwd, "package.json");
  if (!existsSync(pkgPath)) return undefined;
  let rootPkg;
  try {
    rootPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return undefined;
  }

  /** @type {string[]} */
  let tokens;
  /** @type {Record<string, string>} */
  const rootScriptEnv = {};
  /** @type {string[]} */
  let forwarded = [];
  let runnerBin = argv[0] ?? bin;

  const sub = argv[1] ?? "";
  if (bin === "bun" && sub === "run" && (argv[2] === "--filter" || argv[2] === "-F" || (argv[2] ?? "").startsWith("--filter="))) {
    tokens = argv.slice(2);
  } else if (bin === "pnpm" && (sub === "--filter" || sub === "-F" || sub.startsWith("--filter="))) {
    tokens = argv.slice(1);
  } else if (sub === "run") {
    const scriptName = argv[2] ?? "";
    if (!(scriptName === "test" || scriptName.startsWith("test:"))) return undefined;
    const script = rootPkg?.scripts?.[scriptName];
    if (typeof script !== "string") return undefined;
    const parsed = tokenizeSimpleCommand(script);
    if (!parsed) return undefined;
    let idx = 0;
    while (idx < parsed.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parsed[idx] ?? "")) {
      const tok = parsed[idx] ?? "";
      const eq = tok.indexOf("=");
      rootScriptEnv[tok.slice(0, eq)] = tok.slice(eq + 1);
      idx++;
    }
    const innerBin = path.basename(parsed[idx] ?? "");
    if (innerBin === "bun" && parsed[idx + 1] === "run") {
      runnerBin = parsed[idx] ?? "bun";
      tokens = parsed.slice(idx + 2);
    } else if (innerBin === "pnpm") {
      runnerBin = parsed[idx] ?? "pnpm";
      tokens = parsed.slice(idx + 1);
    } else {
      return undefined;
    }
    forwarded = argv[3] === "--" ? argv.slice(4) : argv.slice(3);
  } else {
    return undefined;
  }

  /** @type {string[]} */
  const includes = [];
  /** @type {string[]} */
  const excludes = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (tok === "--filter" || tok === "-F") {
      const pat = tokens[++i];
      if (!pat || pat.includes("...")) return undefined;
      if (pat.startsWith("!")) excludes.push(pat.slice(1));
      else includes.push(pat);
      i++;
      continue;
    }
    if (tok.startsWith("--filter=")) {
      const pat = tok.slice("--filter=".length);
      if (!pat || pat.includes("...")) return undefined;
      if (pat.startsWith("!")) excludes.push(pat.slice(1));
      else includes.push(pat);
      i++;
      continue;
    }
    if (tok === "run" && bin === "pnpm") {
      i++;
      break;
    }
    if (tok.startsWith("-")) return undefined;
    break;
  }

  if (includes.length === 0 && excludes.length === 0) return undefined;
  const subScript = tokens[i];
  if (!subScript || !(subScript === "test" || subScript.startsWith("test:"))) return undefined;
  const scriptRest = tokens.slice(i + 1);
  const subForwarded = scriptRest[0] === "--" ? [...scriptRest.slice(1), ...forwarded] : [...scriptRest, ...forwarded];

  const allPkgs = discoverWorkspacePackages(cwd, rootPkg?.workspaces);
  if (allPkgs.length === 0) return undefined;

  /** @param {string} pat @param {{ name: string, relDir: string }} pkg */
  const matchesFilter = (pat, pkg) => {
    const isPath = pat.startsWith("./") || (pat.includes("/") && !pat.startsWith("@"));
    const target = isPath ? pkg.relDir : pkg.name;
    const normPat = isPath ? pat.replace(/^\.\//, "") : pat;
    if (!isPath) {
      // Package-name globs (like `--filter '*'`) match scoped `@scope/name` packages too.
      const re = `^${normPat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
      return new RegExp(re).test(target);
    }
    return globToRegExp(normPat).test(target);
  };

  /** @type {typeof allPkgs} */
  const matched = [];
  const added = new Set();
  if (includes.length === 0) {
    for (const p of allPkgs) {
      if (!excludes.some((pat) => matchesFilter(pat, p))) matched.push(p);
    }
  } else {
    for (const inc of includes) {
      for (const p of allPkgs) {
        if (added.has(p.absDir)) continue;
        if (!matchesFilter(inc, p)) continue;
        if (excludes.some((pat) => matchesFilter(pat, p))) continue;
        added.add(p.absDir);
        matched.push(p);
      }
    }
  }

  const withScript = matched.filter((p) => typeof p.scripts[subScript] === "string");
  if (withScript.length === 0) return undefined;

  /** @type {import("./vitest.d.ts").WorkspaceVitestTarget[]} */
  const targets = [];
  let vitestCount = 0;
  for (const pkg of withScript) {
    const pkgArgv = [runnerBin, "run", subScript, ...subForwarded];
    const expanded = expandVitestCommand({ argv: pkgArgv, cwd: pkg.absDir });
    if (expanded) {
      vitestCount++;
      targets.push({
        kind: "vitest",
        name: pkg.name,
        cwd: pkg.absDir,
        pkgArgv,
        expanded: {
          ...expanded,
          scriptEnv: { ...rootScriptEnv, ...expanded.scriptEnv },
        },
      });
    } else {
      targets.push({
        kind: "passthrough",
        name: pkg.name,
        cwd: pkg.absDir,
        pkgArgv,
        scriptEnv: { ...rootScriptEnv },
      });
    }
  }

  return vitestCount > 0 ? targets : undefined;
}

/**
 * Returns `{ raw, major }` for the given vitest binary prefix.
 * @param {string[]} binPrefix
 * @param {string} cwd
 * @returns {Promise<{ raw: string, major: number }>}
 */
export async function vitestVersionOf(binPrefix, cwd) {
  const cacheKey = `${binPrefix.join("\0")}`;
  const cached = versionCache.get(cacheKey);
  if (cached) return cached;
  try {
    const { stdout } = await execFileAsync(binPrefix[0] ?? "vitest", [...binPrefix.slice(1), "--version"], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
    });
    const raw = stdout.trim().split("\n")[0] ?? "unknown";
    const m = raw.match(/vitest\/(\d+)\./i) ?? raw.match(/(\d+)\.\d+/);
    const major = m ? Number(m[1]) : 0;
    const res = { raw, major };
    versionCache.set(cacheKey, res);
    return res;
  } catch {
    const res = { raw: "unknown", major: 0 };
    versionCache.set(cacheKey, res);
    return res;
  }
}

/**
 * Per-worktree, per-package Vitest filesystem module cache directory.
 * @param {string} home
 * @param {string} worktree
 * @param {string} relCwd
 */
export function vitestCacheDir(home, worktree, relCwd) {
  const id = createHash("sha256").update(`${worktree}\0${relCwd}`).digest("hex").slice(0, 16);
  return path.join(home, "vitest-cache", id);
}

/**
 * Per-worktree, per-package passing baseline state file path.
 * @param {string} home
 * @param {string} worktree
 * @param {string} relCwd
 * @param {string[]} keyFlags
 */
export function vitestStatePath(home, worktree, relCwd, keyFlags) {
  const id = createHash("sha256")
    .update(`${worktree}\0${relCwd}\0${JSON.stringify(keyFlags)}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `${id}.json`);
}

/**
 * Repo-level clean-HEAD passing baseline path so any worktree checked out at a
 * commit that already passed in another worktree gets `vitest related` on its
 * very first edited run (provided configHash matches).
 * @param {string} home
 * @param {string} repo
 * @param {string} relCwd
 * @param {string[]} keyFlags
 * @param {string} head
 */
export function vitestHeadStatePath(home, repo, relCwd, keyFlags, head) {
  const id = createHash("sha256")
    .update(`${repo}\0${relCwd}\0${JSON.stringify(keyFlags)}\0${head}`)
    .digest("hex")
    .slice(0, 20);
  return path.join(home, "vitest-state", `head-${id}.json`);
}

/** @param {string} file */
function sha256File(file) {
  try {
    const st = statSync(file);
    if (!st.isFile()) return undefined;
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

/** @param {string} worktree @param {string[]} args */
async function gitOut(worktree, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 10_000,
  });
  return stdout;
}

/**
 * Collects current git HEAD and content hashes of all dirty/untracked files.
 * @param {string} worktree
 * @returns {Promise<{ head: string, dirtyFiles: Record<string, string> } | undefined>}
 */
async function snapshotGitState(worktree) {
  let head = "-";
  try {
    head = (await gitOut(worktree, ["rev-parse", "-q", "--verify", "HEAD"])).trim();
  } catch {
    return undefined;
  }
  let rawStatus;
  try {
    rawStatus = await gitOut(worktree, ["status", "--porcelain=v1", "-z", "-uall"]);
  } catch {
    return undefined;
  }
  /** @type {Record<string, string>} */
  const dirtyFiles = {};
  const parts = rawStatus.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    // For renames/copies (`R` or `C`), the next NUL-delimited token is the old path.
    if (xy.includes("R") || xy.includes("C")) {
      const oldRel = parts[++i];
      if (oldRel) dirtyFiles[oldRel] = "DELETED";
    }
    const full = path.join(worktree, rel);
    const hash = sha256File(full);
    dirtyFiles[rel] = hash ?? "DELETED";
  }
  return { head, dirtyFiles };
}

/**
 * Creates a shared per-workspace-invocation context so multiple Vitest packages
 * in one `bun run --filter ... test` reuse a single git status & ignored-inputs scan.
 * @param {string} worktree
 */
export function createVitestWorkspaceContext(worktree) {
  const realWorktree = realpathSync(worktree);
  /** @type {Promise<{ head: string, dirtyFiles: Record<string, string> } | undefined> | undefined} */
  let gitStatePromise;
  /** @type {Promise<string> | undefined} */
  let ignoredHashPromise;
  /** @type {ReturnType<typeof discoverWorkspacePackages> | undefined} */
  let allPkgs;
  return {
    worktree: realWorktree,
    getGitState() {
      if (!gitStatePromise) gitStatePromise = snapshotGitState(realWorktree);
      return gitStatePromise;
    },
    getIgnoredHash() {
      if (!ignoredHashPromise) {
        ignoredHashPromise = ignoredInputsHash(realWorktree).catch(() => "err");
      }
      return ignoredHashPromise;
    },
    getAllPackages() {
      if (!allPkgs) {
        const rootPkgPath = path.join(realWorktree, "package.json");
        try {
          const rootPkg = existsSync(rootPkgPath) ? JSON.parse(readFileSync(rootPkgPath, "utf8")) : undefined;
          allPkgs = discoverWorkspacePackages(realWorktree, rootPkg?.workspaces);
        } catch {
          allPkgs = [];
        }
      }
      return allPkgs;
    },
  };
}

/**
 * Computes a config/lockfile/env fingerprint for a package inside a worktree.
 * Any change here invalidates narrowed Vitest selection and forces a full run.
 * @param {{ worktree: string, cwd: string, vitestVersion: string, env: NodeJS.ProcessEnv, workspaceCtx?: ReturnType<typeof createVitestWorkspaceContext> }} args
 */
async function computeConfigHash({ worktree, cwd, vitestVersion, env, workspaceCtx }) {
  const h = createHash("sha256");
  h.update("proctor-vitest-cfg:v1\n");
  h.update(`ver:${vitestVersion}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);
  try {
    h.update(`ignored:${workspaceCtx ? await workspaceCtx.getIgnoredHash() : await ignoredInputsHash(worktree)}\n`);
  } catch {
    h.update("ignored:err\n");
  }

  const dirs = worktree === cwd ? [worktree] : [worktree, cwd];
  const candidateNames = [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.cts",
    "vitest.config.js",
    "vitest.config.mjs",
    "vitest.config.cjs",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    "vite.config.mjs",
  ];
  for (const dir of dirs) {
    const relDir = toPosix(path.relative(worktree, dir)) || ".";
    for (const name of candidateNames) {
      const full = path.join(dir, name);
      const hash = sha256File(full);
      if (hash) h.update(`${relDir}/${name}:${hash}\n`);
    }
  }
  return h.digest("hex");
}

/**
 * Returns the POSIX relative directories (from `worktree`) of all transitive
 * `workspace:*` dependencies declared by the package at `cwd`.
 * @param {string} worktree
 * @param {string} cwd
 * @param {ReturnType<typeof createVitestWorkspaceContext>} [workspaceCtx]
 * @returns {string[]}
 */
function resolveWorkspaceDepDirs(worktree, cwd, workspaceCtx) {
  let allPkgs;
  if (workspaceCtx) {
    allPkgs = workspaceCtx.getAllPackages();
  } else {
    const rootPkgPath = path.join(worktree, "package.json");
    if (!existsSync(rootPkgPath)) return [];
    let rootPkg;
    try {
      rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
    } catch {
      return [];
    }
    allPkgs = discoverWorkspacePackages(worktree, rootPkg?.workspaces);
  }
  if (allPkgs.length === 0) return [];
  const byName = new Map(allPkgs.map((p) => [p.name, p]));
  const realCwd = realpathSync(cwd);
  const startPkg = allPkgs.find((p) => p.absDir === realCwd);
  if (!startPkg) return [];

  /** @type {Set<string>} */
  const visited = new Set([startPkg.name]);
  /** @type {string[]} */
  const queue = [startPkg.absDir];
  /** @type {string[]} */
  const depDirs = [];

  while (queue.length > 0) {
    const dir = queue.shift();
    if (!dir) break;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.peerDependencies, ...pkg?.optionalDependencies };
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec !== "string" || !spec.startsWith("workspace:")) continue;
      if (visited.has(depName)) continue;
      visited.add(depName);
      const target = byName.get(depName);
      if (target) {
        depDirs.push(target.relDir);
        queue.push(target.absDir);
      }
    }
  }
  return depDirs;
}

/** @type {import("./vitest.d.ts").computeVitestPackageKey} */
export async function computeVitestPackageKey({ worktree, cwd, repo, expanded, env, vitestVersion, workspaceCtx }) {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = toPosix(path.relative(realWorktree, realCwd)) || ".";
  // Only scope to package+workspace-deps when running inside a workspace subdirectory;
  // root-level suites keep whole-worktree keying.
  if (relCwd === ".") return undefined;

  const gitState = workspaceCtx ? await workspaceCtx.getGitState() : await snapshotGitState(realWorktree);
  if (!gitState) return undefined;

  const depDirs = resolveWorkspaceDepDirs(realWorktree, realCwd, workspaceCtx);
  const scopeDirs = [relCwd, ...depDirs].sort();

  let stageOut;
  try {
    stageOut = await gitOut(realWorktree, ["ls-files", "--stage", "-z", "--", ...scopeDirs]);
  } catch {
    return undefined;
  }

  const h = createHash("sha256");
  h.update("proctor-vitest-pkg:v1\n");
  h.update(`repo:${repo ?? ""}\n`);
  h.update(`cwd:${relCwd}\n`);
  h.update(`ver:${vitestVersion}\n`);
  h.update(`flags:${JSON.stringify(expanded.keyFlags)}\n`);
  h.update(`pos:${JSON.stringify(expanded.positionals)}\n`);
  h.update(`env:${createHash("sha256").update(envForKey(env)).digest("hex")}\n`);

  // Root config & lockfiles affect every workspace package.
  const rootConfigs = [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "tsconfig.json",
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.js",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.js",
    ".env",
    ".env.test",
  ];
  for (const name of rootConfigs) {
    const hash = sha256File(path.join(realWorktree, name));
    if (hash) h.update(`root:${name}:${hash}\n`);
  }

  // Tracked files in package + transitive workspace deps (blob SHA from git index).
  h.update(`stage:${createHash("sha256").update(stageOut).digest("hex")}\n`);

  // Dirty / untracked / deleted overrides inside scopeDirs.
  const inScope = (/** @type {string} */ rel) => scopeDirs.some((d) => rel === d || rel.startsWith(`${d}/`));
  const scopedDirty = Object.keys(gitState.dirtyFiles).filter(inScope).sort();
  for (const rel of scopedDirty) {
    h.update(`dirty:${rel}:${gitState.dirtyFiles[rel]}\n`);
  }

  // Gitignored build outputs (e.g. dist/, generated/, .env) inside scopeDirs, hashed by content.
  try {
    const ignoredDirs = (
      await gitOut(realWorktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ...scopeDirs])
    ).split("\0");
    /** @type {string[]} */
    const expand = [];
    /** @type {string[]} */
    const stamps = [];
    const IGNORED_NOISE = /(^|\/)(\.DS_Store|\.eslintcache|[^/]*\.tsbuildinfo|[^/]*\.log|[^/]*\.sw[po])$/;
    const CACHE_DIRS = new Set(["coverage", "_", "tmp", "playwright-report", "test-results"]);
    for (const rel of ignoredDirs) {
      if (!rel || IGNORED_NOISE.test(rel)) continue;
      const parts = rel.replace(/\/$/, "").split("/");
      if (parts.slice(0, -1).includes("node_modules")) continue;
      if (!rel.endsWith("/")) {
        const hash = sha256File(path.join(realWorktree, rel));
        if (hash) stamps.push(`${rel}:${hash}`);
        continue;
      }
      const base = parts.at(-1) ?? "";
      if (base === "node_modules") {
        stamps.push(`${rel}:installed`);
      } else if (!base.startsWith(".") && !CACHE_DIRS.has(base)) {
        expand.push(rel);
      }
    }
    if (expand.length > 0) {
      const files = (
        await gitOut(realWorktree, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...expand])
      ).split("\0");
      for (const rel of files) {
        if (!rel || rel.endsWith("/") || IGNORED_NOISE.test(rel) || rel.split("/").includes("node_modules")) continue;
        const full = path.join(realWorktree, rel);
        try {
          const st = statSync(full, { bigint: true });
          const stamp =
            st.isFile() && st.size <= 2n * 1024n * 1024n
              ? `${st.size}:${createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 16)}`
              : `${st.size}:${st.mtimeNs}`;
          stamps.push(`${rel}:${stamp}`);
        } catch {
          // Skip transient file.
        }
      }
    }
    h.update(`ignored:${stamps.sort().join("\n")}\n`);
  } catch {
    return undefined;
  }

  return h.digest("hex").slice(0, 32);
}

/** @type {import("./vitest.d.ts").computeVitestSelection} */
export async function computeVitestSelection({ home, worktree, cwd, repo, expanded, env, vitestVersion, tier = "inner", workspaceCtx }) {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const relCwd = toPosix(path.relative(realWorktree, realCwd)) || ".";
  const statePath = vitestStatePath(home, realWorktree, relCwd, expanded.keyFlags);

  const [gitState, configHash] = await Promise.all([
    workspaceCtx ? workspaceCtx.getGitState() : snapshotGitState(realWorktree),
    computeConfigHash({ worktree: realWorktree, cwd: realCwd, vitestVersion, env, workspaceCtx }),
  ]);

  if (!gitState) {
    return { mode: "full", reason: "git-snapshot-failed", statePath, snapshot: undefined };
  }

  const headStatePath =
    repo && gitState.head && gitState.head !== "-"
      ? vitestHeadStatePath(home, repo, relCwd, expanded.keyFlags, gitState.head)
      : undefined;

  /** @type {import("./vitest.d.ts").VitestBaseline} */
  const snapshot = {
    v: 1,
    head: gitState.head,
    configHash,
    dirtyFiles: gitState.dirtyFiles,
  };

  if (tier === "gate") {
    return { mode: "full", reason: "merge-gate", statePath, headStatePath, snapshot };
  }
  if (!expanded.canSelect) {
    return {
      mode: "full",
      reason: expanded.positionals.length > 0 ? "targeted" : "ineligible-flags",
      statePath,
      headStatePath,
      snapshot,
    };
  }

  /** @param {string | undefined} p */
  const readBaseline = (p) => {
    if (!p || !existsSync(p)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (parsed?.v === 1 && typeof parsed.head === "string" && typeof parsed.configHash === "string") {
        return /** @type {import("./vitest.d.ts").VitestBaseline} */ (parsed);
      }
    } catch {
      // Ignore corrupt baseline.
    }
    return undefined;
  };

  const prev = readBaseline(statePath) ?? readBaseline(headStatePath);

  if (!prev) {
    return { mode: "full", reason: "no-baseline", statePath, headStatePath, snapshot };
  }
  if (prev.configHash !== snapshot.configHash) {
    return { mode: "full", reason: "config-or-env-changed", statePath, headStatePath, snapshot };
  }

  /** @type {Set<string>} */
  const changed = new Set();

  if (prev.head !== snapshot.head) {
    let diffOut;
    try {
      diffOut = await gitOut(realWorktree, ["diff", "--name-status", "-z", prev.head, snapshot.head]);
    } catch {
      return { mode: "full", reason: "git-diff-failed", statePath, snapshot };
    }
    const tokens = diffOut.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (!status) continue;
      if (status.startsWith("R") || status.startsWith("C")) {
        // Rename/copy can invalidate imports; fall back to full run.
        return { mode: "full", reason: "file-renamed", statePath, snapshot };
      }
      const filePath = tokens[++i];
      if (!filePath) continue;
      if (status.startsWith("D")) {
        return { mode: "full", reason: "file-deleted", statePath, snapshot };
      }
      changed.add(filePath);
    }
  }

  const allDirtyKeys = new Set([...Object.keys(prev.dirtyFiles ?? {}), ...Object.keys(snapshot.dirtyFiles)]);
  for (const rel of allDirtyKeys) {
    const before = prev.dirtyFiles?.[rel];
    const after = snapshot.dirtyFiles[rel];
    if (before === after) continue;
    if (after === "DELETED") {
      return { mode: "full", reason: "file-deleted", statePath, snapshot };
    }
    changed.add(rel);
  }

  if (changed.size === 0) {
    return { mode: "full", reason: "no-changed-files", statePath, snapshot };
  }

  const pkgPrefix = relCwd === "." ? "" : `${relCwd}/`;
  const workspaceDepDirs = resolveWorkspaceDepDirs(realWorktree, realCwd, workspaceCtx);

  for (const rel of changed) {
    if (CONFIG_FILE_RE.test(rel)) {
      return { mode: "full", reason: "config-file-changed", statePath, snapshot };
    }
    for (const depDir of workspaceDepDirs) {
      if (rel === depDir || rel.startsWith(`${depDir}/`)) {
        return { mode: "full", reason: "workspace-dep-changed", statePath, snapshot };
      }
    }
    const inPkg = pkgPrefix === "" || rel.startsWith(pkgPrefix);
    const isSafeDoc = DOC_FILE_RE.test(rel) && !TEST_OR_FIXTURE_DIR_RE.test(rel);
    if (inPkg && !CODE_EXT_RE.test(rel) && !isSafeDoc) {
      return { mode: "full", reason: "non-code-pkg-file", statePath, snapshot };
    }
  }

  const changedFiles = [...changed].sort();
  return { mode: "related", reason: "since-last-pass", changedFiles, statePath, headStatePath, snapshot };
}

/**
 * Atomically saves a passing Vitest baseline snapshot for a worktree+package,
 * and also records a clean-HEAD repo baseline when the tree has no dirty files.
 * @param {string} statePath
 * @param {import("./vitest.d.ts").VitestBaseline} snapshot
 * @param {string} [headStatePath]
 */
export function saveVitestState(statePath, snapshot, headStatePath) {
  const writeOne = (/** @type {string} */ target, /** @type {import("./vitest.d.ts").VitestBaseline} */ data) => {
    try {
      mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, target);
    } catch {
      // Best-effort baseline persistence.
    }
  };
  writeOne(statePath, snapshot);
  if (headStatePath && Object.keys(snapshot.dirtyFiles).length === 0) {
    writeOne(headStatePath, snapshot);
  }
}

/**
 * Checks whether the worktree's git state is unchanged since `snapshot` was taken
 * (so a file edited mid-run never poisons the saved baseline).
 * @param {string} worktree
 * @param {import("./vitest.d.ts").VitestBaseline} snapshot
 */
export async function vitestSnapshotStable(worktree, snapshot) {
  const post = await snapshotGitState(realpathSync(worktree));
  if (!post || post.head !== snapshot.head) return false;
  const aKeys = Object.keys(snapshot.dirtyFiles);
  const bKeys = Object.keys(post.dirtyFiles);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (snapshot.dirtyFiles[k] !== post.dirtyFiles[k]) return false;
  }
  return true;
}

/** @type {import("./vitest.d.ts").buildVitestArgv} */
export function buildVitestArgv({ expanded, selection, worktree, maxWorkers, cacheDir, vitestMajor }) {
  const realWorktree = realpathSync(worktree);
  const hasMinWorkers = expanded.passThroughFlags.some(
    (f) => f === "--minWorkers" || f.startsWith("--minWorkers=") || f === "--min-workers" || f.startsWith("--min-workers="),
  );
  const workerFlags =
    maxWorkers && !expanded.requestedMaxWorkers
      ? [
          ...(vitestMajor > 0 && vitestMajor < 4 && !hasMinWorkers ? ["--minWorkers=1"] : []),
          `--maxWorkers=${maxWorkers}`,
        ]
      : [];
  const cacheFlags =
    vitestMajor >= 4 && cacheDir && !expanded.hasCustomCache
      ? ["--experimental.fsModuleCache", `--experimental.fsModuleCachePath=${cacheDir}`]
      : [];

  if (selection.mode === "related" && selection.changedFiles && selection.changedFiles.length > 0) {
    const absChanged = selection.changedFiles.map((rel) => path.join(realWorktree, rel));
    const hasPassWithNoTests = expanded.passThroughFlags.includes("--passWithNoTests");
    return [
      ...expanded.binPrefix,
      "related",
      ...absChanged,
      "--run",
      ...(hasPassWithNoTests ? [] : ["--passWithNoTests"]),
      ...workerFlags,
      ...cacheFlags,
      ...expanded.passThroughFlags,
    ];
  }

  return [
    ...expanded.binPrefix,
    "run",
    ...workerFlags,
    ...cacheFlags,
    ...expanded.passThroughFlags,
    ...expanded.positionals,
  ];
}
