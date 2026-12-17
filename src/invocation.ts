// What a command line means to proctor: which tool it starts, the package script it runs
// and the lane its name implies. `invocationOf` reads the words once; everything after
// reads the fields. The tables below are the only list of the tools and scripts proctor
// knows by name, and the `bun` shim routes exactly what `routes` says (test/shim.test.ts
// runs the shim against them).
//
// Lanes go by `tool`, the same name on every OS (`tsc.cmd` is `tsc`). Routing and the pass
// cache go by `exe`, the file the OS runs: only Windows ignores case and extension.
import path from "node:path";

import type { Lane } from "./config.ts";

export type Invocation = {
  /** The words as given. `argv[0]` is the path to spawn, unchanged. */
  argv: string[];
  /** `argv[0]`'s name: its last path segment, lowercased, without `.exe`, `.cmd`, `.bat` or `.ps1`. */
  tool: string;
  /** The file `argv[0]` names, as the OS tells files apart: `tool` on Windows, the exact file name elsewhere. */
  exe: string;
  /** `argv[1]`, or "". */
  sub: string;
  /** The package script `bun|npm|pnpm|yarn [--filter x] run [--filter x] <script>` runs, and its index in `argv`. */
  script: { name: string; at: number } | undefined;
  /**
   * The tool the command starts, as `tool` and `exe` name it, and its index in `argv`: `argv[0]`
   * itself, the first word after the flags of `bunx`, `npx` or `bun|npm|pnpm|yarn x|exec`, or
   * `yarn <tool>`. Undefined for a package manager's own commands.
   */
  launches: { tool: string; exe: string; at: number } | undefined;
  /** The lane the command's name implies, before `PROCTOR_LANE`, the repository's lanes and run history. */
  namedLane: Lane;
  /** An end-to-end suite: an `e2e` or `e2e:*` script (not `*:serve`, which only starts servers), or `playwright test`. */
  e2e: boolean;
};

type ToolRule = {
  lane: Lane;
  /** The subcommand the tool must be given for the shim to route it; any when unset. */
  routedWith?: string;
};

/** Tools proctor gives a lane to. The shim routes them when started directly or through a launcher. */
export const TOOLS: ReadonlyMap<string, ToolRule> = new Map<string, ToolRule>([
  ["tsc", { lane: "fast" }],
  ["tsgo", { lane: "fast" }],
  ["tsrs", { lane: "fast" }],
  ["oxlint", { lane: "fast" }],
  ["eslint", { lane: "fast" }],
  ["biome", { lane: "fast" }],
  ["prettier", { lane: "fast" }],
  ["knip", { lane: "fast" }],
  ["vitest", { lane: "heavy" }],
  ["jest", { lane: "heavy" }],
  // Its other commands install browsers or serve a report.
  ["playwright", { lane: "heavy", routedWith: "test" }],
]);

type ScriptRule = {
  lane: Lane;
  /** Also covers `<name>:*` scripts. */
  family: boolean;
  /** `bun run <script>` goes through the shim to proctor. */
  routed: boolean;
};

/** Package scripts proctor knows by name. */
export const SCRIPTS: ReadonlyMap<string, ScriptRule> = new Map<string, ScriptRule>([
  ["check", { lane: "fast", family: true, routed: true }],
  ["lint", { lane: "fast", family: true, routed: true }],
  ["typecheck", { lane: "fast", family: true, routed: true }],
  ["knip", { lane: "fast", family: false, routed: true }],
  ["format", { lane: "fast", family: false, routed: false }],
  ["oxlint", { lane: "fast", family: false, routed: false }],
  ["tsrs", { lane: "fast", family: false, routed: false }],
  ["tsgo", { lane: "fast", family: false, routed: false }],
  ["tsc", { lane: "fast", family: false, routed: false }],
  ["test", { lane: "heavy", family: true, routed: true }],
  ["e2e", { lane: "heavy", family: true, routed: true }],
  ["build", { lane: "heavy", family: true, routed: true }],
]);

/**
 * A script ending in one of these watches files or runs a service (`test:pg:up`), not a check:
 * caching its exit or running it on a remote machine would skip the real work.
 */
export const SERVICE_SUFFIXES: readonly string[] = [":watch", ":up", ":down", ":status", ":start", ":stop"];

/** Watch mode and UIs never finish, so they aren't runs to time. */
const ENDLESS_FLAGS = new Set(["--watch", "--watchAll", "--hot", "--ui"]);

const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);
const LAUNCHERS = new Set(["bunx", "npx"]);

export function invocationOf(argv: string[], platform: NodeJS.Platform = process.platform): Invocation {
  const tool = toolName(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const script = PACKAGE_MANAGERS.has(tool) ? scriptOf(argv) : undefined;
  const launches = launchesOf(tool, argv, platform);
  const e2e = script
    ? inFamily(script.name, "e2e") && !script.name.endsWith(":serve")
    : launches?.tool === "playwright" && argv[launches.at + 1] === "test";
  return { argv, tool, exe: exeName(argv[0] ?? "", platform), sub, script, launches, namedLane: namedLaneOf(tool, sub, script, launches), e2e };
}

/**
 * Whether the `bun` shim (installed as `bun`, `bunx` and `npx`) sends the command to
 * `proctor run`: `bun test`, a verification script, or a tool from the table through
 * `bun x`, `bunx` or `npx`. Watch mode and UIs go straight to the tool.
 */
export function routes(inv: Invocation): boolean {
  if (inv.argv.slice(1).some((word) => ENDLESS_FLAGS.has(word))) return false;
  if (LAUNCHERS.has(inv.exe)) return verifies(inv.argv, inv.launches);
  if (inv.exe !== "bun") return false;
  if (inv.sub === "test") return true;
  // The shim reads only the word right after `x`: `bun x --bun tsc` goes straight to bun.
  if (inv.sub === "x" || inv.sub === "exec") return inv.launches?.at === 2 && verifies(inv.argv, inv.launches);
  if (!inv.script) return false;
  const { name } = inv.script;
  return Boolean(scriptRule(name)?.routed) && !SERVICE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** The name a command word goes by: its last path segment (after `/` or `\`), lowercased, without a Windows launcher extension. */
export const toolName = (word: string): string =>
  path.win32
    .basename(word)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, "");

/** A command word as the OS tells files apart: case and extension don't matter on Windows, and do elsewhere. */
const exeName = (word: string, platform: NodeJS.Platform): string => (platform === "win32" ? toolName(word) : path.posix.basename(word));

export const isPackageManager = (tool: string): boolean => PACKAGE_MANAGERS.has(tool);

/** The rule for a package script: its own entry, else its family's (`check:affected` is `check`'s). */
function scriptRule(name: string): ScriptRule | undefined {
  const exact = SCRIPTS.get(name);
  if (exact) return exact;
  const colon = name.indexOf(":");
  const family = colon > 0 ? SCRIPTS.get(name.slice(0, colon)) : undefined;
  return family?.family ? family : undefined;
}

/** Whether `name` is `family` or one of its `family:*` scripts. */
export const inFamily = (name: string, family: string): boolean => name === family || name.startsWith(`${family}:`);

export const isFilter = (word: string): boolean => word === "--filter" || word === "-F" || word.startsWith("--filter=");

function scriptOf(argv: string[]): Invocation["script"] {
  const sub = argv[1] ?? "";
  if (!(sub === "run" || isFilter(sub))) return undefined;
  for (let i = sub === "run" ? 2 : 1; i < argv.length; i++) {
    const word = argv[i] ?? "";
    if (word === "--filter" || word === "-F") i++;
    else if (!(word.startsWith("--filter=") || word === "run")) return word ? { name: word, at: i } : undefined;
  }
  return undefined;
}

function launchesOf(tool: string, argv: string[], platform: NodeJS.Platform): Invocation["launches"] {
  const sub = argv[1] ?? "";
  let at = 0;
  if (LAUNCHERS.has(tool)) at = 1;
  else if (PACKAGE_MANAGERS.has(tool)) {
    if (sub === "x" || sub === "exec") at = 2;
    else if (tool === "yarn" && sub !== "" && !sub.startsWith("-") && sub !== "run" && sub !== "test") at = 1;
    else return undefined;
  }
  // Flags come before the tool: `npx --yes tsc`, `bun x --bun vitest run`.
  if (at > 0) while (at < argv.length && (argv[at] ?? "").startsWith("-")) at++;
  const word = argv[at];
  return word ? { tool: toolName(word), exe: exeName(word, platform), at } : undefined;
}

function namedLaneOf(tool: string, sub: string, script: Invocation["script"], launches: Invocation["launches"]): Lane {
  const launched = launches && TOOLS.get(launches.tool);
  if (launched) return launched.lane;
  if (!PACKAGE_MANAGERS.has(tool) || sub === "test") return "heavy";
  return (script && scriptRule(script.name)?.lane) ?? "heavy";
}

/** Whether `launches` is a tool the shim routes, given the word after it. */
function verifies(argv: string[], launches: Invocation["launches"]): boolean {
  if (!launches) return false;
  const rule = TOOLS.get(launches.exe);
  return rule !== undefined && (rule.routedWith === undefined || argv[launches.at + 1] === rule.routedWith);
}

/** The script a plain `<package manager> run <script>` names, with no `--filter`. */
export const plainScript = ({ sub, script }: Invocation): string | undefined => (sub === "run" && script?.at === 2 ? script.name : undefined);
