// How proctor reads a command: the words of a package.json script, the packages of a
// workspace, and which of them a `--filter` workspace run reaches. The bun test and
// Vitest adapters build on this; neither parses a script or a filter itself.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { Lane } from "./config.ts";
import { inFamily, type Invocation, invocationOf, isFilter, plainScript } from "./invocation.ts";
import { readJson } from "./store.ts";

/** `text` without its ANSI colour and cursor codes. */
export const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** A field of the wrong shape reads as absent, as package managers treat it. */
export const lenient = <T extends v.GenericSchema>(schema: T) => v.fallback(v.optional(schema), undefined);
/** How a test script may be split over hosts (see split.ts). A Playwright one passes its arguments on to Playwright. */
const SplitScript = v.object({
  /** Patterns of listed tests (`[project] › spec:1:2 › title`). All tests that match one run on one host. */
  together: lenient(v.array(v.string())),
  /** An ignored folder for each host's part of the report, named so that a remote run brings it back. */
  reports: lenient(v.string()),
  /** The repo's own command for one part of a `bun test` script, with `{shard}` where `<i>/<N>` goes. */
  shard: lenient(v.string()),
});
export type SplitScript = v.InferOutput<typeof SplitScript>;
const PackageJson = v.looseObject({
  name: lenient(v.string()),
  scripts: lenient(v.record(v.string(), v.unknown())),
  workspaces: v.optional(v.unknown()),
  dependencies: lenient(v.record(v.string(), v.unknown())),
  devDependencies: lenient(v.record(v.string(), v.unknown())),
  peerDependencies: lenient(v.record(v.string(), v.unknown())),
  optionalDependencies: lenient(v.record(v.string(), v.unknown())),
  /** What a repository says about its own scripts (README: "Repo config"). */
  proctor: lenient(
    v.looseObject({
      /** Optional five-minute host load ceiling per core, enforced before taking a browser slot. */
      e2eMaxLoadPerCore: lenient(v.pipe(v.number(), v.gtValue(0))),
      testRunner: lenient(v.looseObject({ command: v.string(), inputs: lenient(v.array(v.string())) })),
      /** A lane per script name, which wins over the name and the run history. */
      lanes: lenient(v.record(v.string(), lenient(Lane))),
      /** Git pathspecs of ignored files a remote run brings back, beside test reports (see remote-files.ts). */
      artifacts: lenient(v.array(v.string())),
      /** A command per script that says what a run of it would do (see plan.ts). */
      plan: lenient(v.record(v.string(), lenient(v.string()))),
      /** Test scripts that PROCTOR_REMOTE_SPLIT may spread over several hosts. */
      split: lenient(v.record(v.string(), lenient(SplitScript))),
      /** Services kept running between runs and stopped once idle (see warm.ts). */
      warm: lenient(v.record(v.string(), v.unknown())),
    }),
  ),
});
export type PackageJson = v.InferOutput<typeof PackageJson>;

/** The `package.json` in `dir`, or undefined when it is missing or not a package file. */
export const readPackage = (dir: string): PackageJson | undefined => readJson(path.join(dir, "package.json"), PackageJson);

/** Whether the package manager runs a `pre<name>` or `post<name>` script around `name`. */
export const hasHooks = (pkg: PackageJson, name: string) => pkg.scripts?.[`pre${name}`] !== undefined || pkg.scripts?.[`post${name}`] !== undefined;

const isTestScript = (name: string) => inFamily(name, "test");

/** The arguments given after a script name, with one leading `--` dropped. */
export const forwardedAfter = (argv: string[], at: number) => (argv[at] === "--" ? argv.slice(at + 1) : argv.slice(at));

/**
 * Tokenizes a simple single-command package.json script (no shell pipelines,
 * subshells, redirections, or command chaining). Returns undefined if complex.
 */
export function tokenizeSimpleCommand(script: string): string[] | undefined {
  const s = script.trim();
  if (!s || /[\n\r|&;<>`$()]/.test(s)) return undefined;
  const tokens: string[] = [];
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

/** A command's words split into the leading `NAME=value` assignments and the rest. */
export function splitEnvWords(tokens: string[]): { env: Record<string, string>; argv: string[] } {
  const env: Record<string, string> = {};
  let idx = 0;
  for (; /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? ""); idx++) {
    const tok = tokens[idx] ?? "";
    const eq = tok.indexOf("=");
    env[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return { env, argv: tokens.slice(idx) };
}

/**
 * A test script of the package in `dir`: its leading `NAME=value` words and the command after them.
 * Undefined when it has a pre or post hook, which only the package manager runs.
 */
export function testScriptOf(dir: string, name: string): { pkg: PackageJson; env: Record<string, string>; inv: Invocation } | undefined {
  if (!isTestScript(name)) return undefined;
  const pkg = readPackage(dir);
  const script = pkg?.scripts?.[name];
  const tokens = typeof script === "string" ? tokenizeSimpleCommand(script) : undefined;
  if (!pkg || !tokens || hasHooks(pkg, name)) return undefined;
  const { env, argv } = splitEnvWords(tokens);
  return { pkg, env, inv: invocationOf(argv) };
}

/**
 * Converts a glob pattern (supporting `**`, `*`, `?`) to a RegExp matching POSIX relative paths.
 */
export function globToRegExp(glob: string): RegExp {
  let pat = glob.replace(/\\/g, "/");
  if (pat.startsWith("./")) pat = pat.slice(2);
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i] ?? "";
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

export type WorkspacePackageInfo = {
  name: string;
  relDir: string;
  absDir: string;
  scripts: Record<string, unknown>;
};

export const toPosix = (p: string): string => p.split(path.sep).join("/");

/**
 * The packages of the workspace rooted at `rootDir`, from its `package.json` `workspaces`
 * patterns (`apps/*`, `packages/*`, or explicit relative paths).
 */
export function workspacePackages(rootDir: string): WorkspacePackageInfo[] {
  const field = readPackage(rootDir)?.workspaces;
  const nested = typeof field === "object" && field !== null && "packages" in field ? field.packages : undefined;
  const patterns: unknown[] = Array.isArray(field) ? field : Array.isArray(nested) ? nested : [];

  const candidateDirs: string[] = [];
  for (const rawPat of patterns) {
    if (typeof rawPat !== "string" || !rawPat || rawPat.startsWith("!")) continue;
    const pat = rawPat.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!pat.includes("*")) {
      const abs = path.join(rootDir, pat);
      if (existsSync(path.join(abs, "package.json"))) candidateDirs.push(abs);
      continue;
    }
    // Common single-wildcard workspace patterns like `packages/*` or `apps/*`.
    if (pat.indexOf("*") !== pat.length - 1 || !pat.endsWith("/*")) continue;
    const parent = path.join(rootDir, pat.slice(0, -2));
    let entries: import("node:fs").Dirent[];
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

  const pkgs: WorkspacePackageInfo[] = [];
  const seen = new Set<string>();
  for (const absDir of candidateDirs.sort()) {
    const real = realpathSync(absDir);
    if (seen.has(real)) continue;
    seen.add(real);
    const pkg = readPackage(real);
    if (!pkg) continue;
    pkgs.push({
      name: pkg.name ?? path.basename(real),
      relDir: toPosix(path.relative(realpathSync(rootDir), real)),
      absDir: real,
      scripts: pkg.scripts ?? {},
    });
  }
  return pkgs;
}

/** Whether a `--filter` pattern selects `pkg`: a path pattern matches its folder, any other its name. */
function filterMatches(pat: string, pkg: WorkspacePackageInfo): boolean {
  const isPath = pat.startsWith("./") || (pat.includes("/") && !pat.startsWith("@"));
  if (isPath) return globToRegExp(pat.replace(/^\.\//, "")).test(pkg.relDir);
  // Package-name globs (like `--filter '*'`) match scoped `@scope/name` packages too.
  const re = `^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  return new RegExp(re).test(pkg.name);
}

type WorkspaceScript = {
  /** The package manager that runs each package's script (`bun` or `pnpm`, as written). */
  runnerBin: string;
  script: string;
  /** Arguments for each package's script. */
  forwarded: string[];
  /** `NAME=value` words of the root script that delegated to the filtered run. */
  rootEnv: Record<string, string>;
  /** The selected packages that have the script, in `--filter` order. */
  packages: WorkspacePackageInfo[];
};

/**
 * Reads a workspace test run: `bun run --filter <pat>... <test*>` (or `pnpm --filter ...`
 * when `pnpm` is allowed), given directly or as a root `test*` script. Undefined for any
 * other command, for dependency-graph selectors (`...`) and unknown flags, which need the
 * package manager's own reading.
 */
export function workspaceScriptOf({ inv, cwd, pnpm }: { inv: Invocation; cwd: string; pnpm: boolean }): WorkspaceScript | undefined {
  const { argv, tool, sub } = inv;
  let tokens: string[];
  let rootEnv: Record<string, string> = {};
  let forwarded: string[] = [];
  let runner = inv;
  if (tool === "bun" && sub === "run" && isFilter(argv[2] ?? "")) {
    tokens = argv.slice(2);
  } else if (pnpm && tool === "pnpm" && isFilter(sub)) {
    tokens = argv.slice(1);
  } else if (tool === "bun" || (pnpm && tool === "pnpm")) {
    const name = plainScript(inv);
    const root = name === undefined ? undefined : testScriptOf(cwd, name);
    if (!root) return undefined;
    if (root.inv.tool === "bun" && root.inv.sub === "run") tokens = root.inv.argv.slice(2);
    else if (pnpm && root.inv.tool === "pnpm") tokens = root.inv.argv.slice(1);
    else return undefined;
    runner = root.inv;
    rootEnv = root.env;
    forwarded = forwardedAfter(argv, 3);
  } else {
    return undefined;
  }

  const includes: string[] = [];
  const excludes: string[] = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const tok = tokens[i] ?? "";
    if (isFilter(tok)) {
      const pat = tok.startsWith("--filter=") ? tok.slice("--filter=".length) : tokens[++i];
      if (!pat || pat.includes("...")) return undefined; // Dependency-graph selectors need the package manager's topology.
      (pat.startsWith("!") ? excludes : includes).push(pat.replace(/^!/, ""));
      continue;
    }
    if (tok === "run" && runner.tool === "pnpm") {
      i++;
      break;
    }
    if (tok.startsWith("-")) return undefined; // Unknown flags (e.g. --parallel, --workspaces).
    break;
  }
  if (includes.length === 0 && excludes.length === 0) return undefined;
  const script = tokens[i] ?? "";
  if (!isTestScript(script)) return undefined;

  const all = workspacePackages(cwd);
  const kept = (p: WorkspacePackageInfo) => !excludes.some((pat) => filterMatches(pat, p));
  // Explicit includes keep their order; a package is taken once.
  const selected =
    includes.length === 0 ? all.filter(kept) : [...new Set(includes.flatMap((inc) => all.filter((p) => filterMatches(inc, p) && kept(p))))];
  const packages = selected.filter((p) => typeof p.scripts[script] === "string");
  if (packages.length === 0) return undefined;
  return { runnerBin: runner.argv[0] ?? "", script, forwarded: [...forwardedAfter(tokens, i + 1), ...forwarded], rootEnv, packages };
}
