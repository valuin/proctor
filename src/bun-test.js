// Expands `bun test` and simple `bun run test*` scripts into structured test
// invocations and discovers matching test files for per-file Ekstazi RTS.
//
// Plain JS (Node + Bun compatible); types live in bun-test.d.ts.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const TEST_FILE_RE = /(^|\/)(?:[^/]+\.(?:test|spec)|[^/]+_(?:test|spec)|(?:test|spec))\.(?:[cm]?[jt]sx?)$/;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  ".output",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".tanstack",
  ".vite",
  ".afk",
  ".vercel",
]);

const INELIGIBLE_FLAGS = new Set([
  "--watch",
  "--hot",
  "--only",
  "--bail",
  "--coverage",
  "--update-snapshots",
  "-u",
  "--rerun-each",
  "--dots",
  "--todo",
  "--help",
  "-h",
  "--version",
  "--reporter",
  "--reporter-outfile",
  "--randomize",
  "--seed",
  "-t",
  "--test-name-pattern",
  "--only-failures",
]);

const VALUE_FLAGS = new Set([
  "--parallel",
  "--timings",
  "--path-ignore-patterns",
  "--timeout",
  "--preload",
  "-r",
  "--max-concurrency",
  "--tsconfig-override",
  "--env-file",
  "--cwd",
  "--define",
  "--conditions",
  "--bail",
  "--rerun-each",
  "--reporter",
  "--reporter-outfile",
  "--seed",
  "-t",
  "--test-name-pattern",
]);

/**
 * Tokenizes a simple single-command package.json script (no shell pipelines,
 * subshells, redirections, or command chaining). Returns undefined if complex.
 * @param {string} script
 * @returns {string[] | undefined}
 */
export function tokenizeSimpleCommand(script) {
  const s = script.trim();
  if (!s || /[\n\r|&;<>`$()]/.test(s)) return undefined;
  /** @type {string[]} */
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] ?? "";
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else if (ch === "\\" && i + 1 < s.length) {
      cur += s[++i];
    } else {
      cur += ch;
    }
  }
  if (quote) return undefined;
  if (cur.length > 0) tokens.push(cur);
  return tokens.length > 0 ? tokens : undefined;
}

/**
 * Converts a glob pattern (supporting `**`, `*`, `?`) to a RegExp matching POSIX relative paths.
 * @param {string} glob
 */
export function globToRegExp(glob) {
  let pat = glob.replace(/\\/g, "/");
  if (pat.startsWith("./")) pat = pat.slice(2);
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*" && pat[i + 1] === "*") {
      if (pat[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re);
}

/** @type {import("./bun-test.d.ts").expandBunTestCommand} */
export function expandBunTestCommand({ argv, cwd }) {
  const bin = path.basename(argv[0] ?? "");
  if (bin !== "bun") return undefined;
  const sub = argv[1] ?? "";

  /** @type {string[]} */
  let rawArgs;
  /** @type {Record<string, string>} */
  const scriptEnv = {};
  /** @type {import("./bun-test.d.ts").TestRunner | undefined} */
  let runner;

  if (sub === "test") {
    rawArgs = argv.slice(2);
  } else if (sub === "run") {
    const scriptName = argv[2] ?? "";
    if (!(scriptName === "test" || scriptName.startsWith("test:"))) return undefined;
    const pkgPath = path.join(cwd, "package.json");
    if (!existsSync(pkgPath)) return undefined;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    } catch {
      return undefined;
    }
    const script = pkg?.scripts?.[scriptName];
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
    const command = tokens.slice(idx);
    runner = testRunnerOf(pkg, command);
    const prefix = runner ? runner.command.length : 2;
    if (!runner && (path.basename(command[0] ?? "") !== "bun" || command[1] !== "test")) return undefined;
    const forwarded = argv[3] === "--" ? argv.slice(4) : argv.slice(3);
    rawArgs = [...command.slice(prefix), ...forwarded];
  } else {
    return undefined;
  }

  /** @type {string[]} */
  const passThroughFlags = [];
  /** @type {string[]} */
  const keyFlags = [];
  /** @type {string[]} */
  const ignorePatterns = [];
  /** @type {string[]} */
  const positionals = [];
  /** @type {number | undefined} */
  let requestedParallel;
  /** @type {string | undefined} */
  let timingsPath;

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

    if (INELIGIBLE_FLAGS.has(flag)) return undefined;

    if (flag === "--parallel") {
      const val = inlineVal ?? (rawArgs[i + 1] && /^\d+$/.test(rawArgs[i + 1]) ? rawArgs[++i] : undefined);
      if (val && /^\d+$/.test(val)) requestedParallel = Number(val);
      continue;
    }
    if (flag === "--timings") {
      const val = inlineVal ?? (rawArgs[i + 1] && !rawArgs[i + 1].startsWith("-") ? rawArgs[++i] : undefined);
      if (val) timingsPath = val;
      continue;
    }
    if (flag === "--update-timings") {
      return undefined;
    }
    if (flag === "--path-ignore-patterns") {
      const val = inlineVal ?? rawArgs[++i];
      if (!val) return undefined;
      ignorePatterns.push(val);
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineVal !== undefined) {
        passThroughFlags.push(a);
        keyFlags.push(`${flag}=${inlineVal}`);
      } else {
        const val = rawArgs[++i];
        if (val === undefined) return undefined;
        // A runner reads every bare word as a test path, so long flags carry their value inline.
        if (flag.startsWith("--")) passThroughFlags.push(`${flag}=${val}`);
        else passThroughFlags.push(flag, val);
        keyFlags.push(`${flag}=${val}`);
      }
      continue;
    }

    // Unknown boolean or `flag=value` flag: preserve in both pass-through and cache key.
    passThroughFlags.push(a);
    keyFlags.push(a);
  }

  // With no paths, a runner picks its own suites (and processes), which proctor cannot split per file.
  if (runner && positionals.length === 0) return undefined;

  return {
    bunBin: argv[0],
    runner,
    expandedFromScript: sub === "run" ? argv[2] : undefined,
    scriptEnv,
    passThroughFlags,
    keyFlags: keyFlags.sort(),
    ignorePatterns,
    positionals,
    requestedParallel,
    timingsPath,
  };
}

/**
 * The repo's own test runner from package.json `proctor.testRunner`, when `command` starts with it.
 * The runner takes `bun test` flags and paths after its own words and runs them with `bun test`
 * (for example a script that starts a test database first).
 * @param {any} pkg
 * @param {string[]} command
 * @returns {import("./bun-test.d.ts").TestRunner | undefined}
 */
function testRunnerOf(pkg, command) {
  const declared = pkg?.proctor?.testRunner;
  if (typeof declared?.command !== "string") return undefined;
  const words = tokenizeSimpleCommand(declared.command);
  if (!words || words.some((w, i) => w !== command[i])) return undefined;
  const inputs = Array.isArray(declared.inputs) ? declared.inputs.filter((i) => typeof i === "string") : [];
  return { command: words, inputs };
}

/**
 * Resolves workspace package directories from root `package.json`'s `workspaces` patterns
 * (e.g. `apps/*`, `packages/*`, or explicit relative paths).
 * @param {string} rootDir
 * @param {unknown} workspacesField
 * @returns {{ name: string, relDir: string, absDir: string, scripts: Record<string, string> }[]}
 */
export function discoverWorkspacePackages(rootDir, workspacesField) {
  const patterns = Array.isArray(workspacesField)
    ? workspacesField
    : workspacesField && typeof workspacesField === "object" && Array.isArray(/** @type {any} */ (workspacesField).packages)
      ? /** @type {any} */ (workspacesField).packages
      : [];
  if (patterns.length === 0) return [];

  /** @type {string[]} */
  const candidateDirs = [];
  for (const rawPat of patterns) {
    if (typeof rawPat !== "string" || !rawPat || rawPat.startsWith("!")) continue;
    const pat = rawPat.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!pat.includes("*")) {
      const abs = path.join(rootDir, pat);
      if (existsSync(path.join(abs, "package.json"))) candidateDirs.push(abs);
      continue;
    }
    // Common single-wildcard workspace patterns like `packages/*` or `apps/*`.
    const starIdx = pat.indexOf("*");
    if (pat.indexOf("*", starIdx + 1) === -1 && pat.endsWith("/*")) {
      const parent = path.join(rootDir, pat.slice(0, -2));
      let entries;
      try {
        entries = readdirSync(parent, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const abs = path.join(parent, entry.name);
        if (existsSync(path.join(abs, "package.json"))) candidateDirs.push(abs);
      }
    }
  }

  /** @type {{ name: string, relDir: string, absDir: string, scripts: Record<string, string> }[]} */
  const pkgs = [];
  const seen = new Set();
  for (const absDir of candidateDirs.sort()) {
    const real = realpathSync(absDir);
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      const pkg = JSON.parse(readFileSync(path.join(real, "package.json"), "utf8"));
      const relDir = toPosix(path.relative(realpathSync(rootDir), real));
      pkgs.push({
        name: typeof pkg?.name === "string" ? pkg.name : path.basename(real),
        relDir,
        absDir: real,
        scripts: pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {},
      });
    } catch {
      // Skip unreadable workspace package.json.
    }
  }
  return pkgs;
}

/**
 * Expands `bun run --filter <pat>... <test*>` (or a root `package.json` `test*` script
 * that delegates to `bun run --filter ... <script>`) into per-package `ExpandedBunTest`
 * targets so each workspace package gets full per-file Ekstazi RTS and shares verdicts
 * with package-local runs.
 * @type {import("./bun-test.d.ts").expandBunWorkspaceTestCommand}
 */
export function expandBunWorkspaceTestCommand({ argv, cwd }) {
  const bin = path.basename(argv[0] ?? "");
  if (bin !== "bun" || argv[1] !== "run") return undefined;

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

  if (argv[2] === "--filter" || argv[2] === "-F" || (argv[2] ?? "").startsWith("--filter=")) {
    tokens = argv.slice(2);
  } else {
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
    if (path.basename(parsed[idx] ?? "") !== "bun" || parsed[idx + 1] !== "run") return undefined;
    tokens = parsed.slice(idx + 2);
    forwarded = argv[3] === "--" ? argv.slice(4) : argv.slice(3);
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
      if (!pat) return undefined;
      if (pat.includes("...")) return undefined; // Dependency-graph selectors need full Bun topology.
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
    if (tok.startsWith("-")) return undefined; // Bail out on unknown `bun run` flags (e.g. --parallel, --workspaces).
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
    // Preserve explicit --filter order while deduplicating.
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

  /** @type {import("./bun-test.d.ts").WorkspaceTestTarget[]} */
  const targets = [];
  for (const pkg of withScript) {
    const expanded = expandBunTestCommand({
      argv: [argv[0], "run", subScript, ...subForwarded],
      cwd: pkg.absDir,
    });
    if (!expanded) return undefined; // Any non-RTS package script falls back safely to plain Bun.
    targets.push({
      name: pkg.name,
      cwd: pkg.absDir,
      expanded: {
        ...expanded,
        scriptEnv: { ...rootScriptEnv, ...expanded.scriptEnv },
      },
    });
  }
  return targets;
}

/** @param {string} p */
const toPosix = (p) => p.split(path.sep).join("/");

/**
 * Walks `dir` collecting files matching Bun's test filename convention.
 * @param {string} dir
 * @param {string} root
 * @param {RegExp[]} ignoreRes
 * @param {string[]} out
 */
function walkTests(dir, root, ignoreRes, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      const rel = toPosix(path.relative(root, full));
      if (ignoreRes.some((re) => re.test(rel) || re.test(`${rel}/`))) continue;
      walkTests(full, root, ignoreRes, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const full = path.join(dir, name);
      const rel = toPosix(path.relative(root, full));
      if (!TEST_FILE_RE.test(rel)) continue;
      if (ignoreRes.some((re) => re.test(rel))) continue;
      out.push(rel);
    }
  }
}

/**
 * Filters out gitignored files via a single `git check-ignore` call.
 * @param {string} worktree
 * @param {string[]} relFiles
 * @returns {string[]}
 */
function filterGitIgnored(worktree, relFiles) {
  if (relFiles.length === 0) return relFiles;
  try {
    const out = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: worktree,
      input: `${relFiles.join("\0")}\0`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5_000,
    });
    const ignored = new Set(out.split("\0").filter(Boolean));
    if (ignored.size === 0) return relFiles;
    return relFiles.filter((f) => !ignored.has(f));
  } catch (error) {
    // git check-ignore exits with 1 when NO files are ignored.
    const status = /** @type {{ status?: number }} */ (error).status;
    if (status === 1) return relFiles;
    return relFiles;
  }
}

/** @type {import("./bun-test.d.ts").discoverTestFiles} */
export function discoverTestFiles({ worktree, cwd, positionals = [], ignorePatterns = [] }) {
  const realWorktree = realpathSync(worktree);
  const realCwd = realpathSync(cwd);
  const ignoreRes = ignorePatterns.map(globToRegExp);

  // Fast path: every positional argument points directly to an existing file inside the worktree.
  if (positionals.length > 0) {
    /** @type {string[]} */
    const directFiles = [];
    let allDirect = true;
    for (const pos of positionals) {
      const candidate = path.resolve(realCwd, pos);
      let st;
      try {
        st = statSync(candidate);
      } catch {
        allDirect = false;
        break;
      }
      if (!st.isFile()) {
        allDirect = false;
        break;
      }
      const realFile = realpathSync(candidate);
      const rel = toPosix(path.relative(realWorktree, realFile));
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        allDirect = false;
        break;
      }
      if (!ignoreRes.some((re) => re.test(rel))) directFiles.push(rel);
    }
    if (allDirect) return [...new Set(directFiles)].sort();
  }

  // Separate directory positionals from substring filters (matching `bun test <filter>`).
  /** @type {string[]} */
  const searchDirs = [];
  /** @type {string[]} */
  const explicitFiles = [];
  /** @type {string[]} */
  const filters = [];

  for (const pos of positionals) {
    const candidate = path.resolve(realCwd, pos);
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isDirectory()) searchDirs.push(realpathSync(candidate));
    else if (st?.isFile()) {
      const rel = toPosix(path.relative(realWorktree, realpathSync(candidate)));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) explicitFiles.push(rel);
    } else {
      filters.push(pos.replace(/\\/g, "/"));
    }
  }

  const roots = searchDirs.length > 0 ? searchDirs : [realCwd];
  /** @type {string[]} */
  const found = [...explicitFiles];
  if (positionals.length === 0 || searchDirs.length > 0 || filters.length > 0) {
    for (const r of roots) walkTests(r, realWorktree, ignoreRes, found);
  }

  let unique = [...new Set(found)];
  if (filters.length > 0) {
    unique = unique.filter((rel) => {
      const fromCwd = toPosix(path.relative(realCwd, path.join(realWorktree, rel)));
      return filters.some((f) => fromCwd.includes(f) || rel.includes(f));
    });
  }

  return filterGitIgnored(realWorktree, unique).sort();
}
