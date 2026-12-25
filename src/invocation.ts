// What a command line means to proctor: which tool it starts, the package script it runs
// and the lane its name implies. `invocationOf` reads the words once; everything after
// reads the fields. The tables below name the tools and scripts proctor gives a lane to;
// the pass cache keeps its own lists (cas.ts).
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
   * `yarn <tool>`. Undefined for a package manager's own commands. `pinned` when the launcher was
   * told which package to run (`--package vitest@3`), so a local install is not the same tool.
   */
  launches: { tool: string; exe: string; at: number; pinned: boolean } | undefined;
  /** The lane the command's name implies, before `PROCTOR_LANE`, the repository's lanes and run history. */
  namedLane: Lane;
  /** An end-to-end suite: an `e2e` or `e2e:*` script (not `*:serve`, which only starts servers), `bun [run] .../run-e2e.ts`, or `playwright test`. */
  e2e: boolean;
};

type ToolRule = {
  lane: Lane;
};

/** Tools proctor gives a lane to. */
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
  ["playwright", { lane: "heavy" }],
]);

type ScriptRule = {
  lane: Lane;
  /** Also covers `<name>:*` scripts. */
  family: boolean;
};

/** Package scripts proctor knows by name. */
export const SCRIPTS: ReadonlyMap<string, ScriptRule> = new Map<string, ScriptRule>([
  ["check", { lane: "fast", family: true }],
  ["lint", { lane: "fast", family: true }],
  ["typecheck", { lane: "fast", family: true }],
  ["knip", { lane: "fast", family: false }],
  ["format", { lane: "fast", family: false }],
  ["oxlint", { lane: "fast", family: false }],
  ["tsrs", { lane: "fast", family: false }],
  ["tsgo", { lane: "fast", family: false }],
  ["tsc", { lane: "fast", family: false }],
  ["test", { lane: "heavy", family: true }],
  ["e2e", { lane: "heavy", family: true }],
  ["build", { lane: "heavy", family: true }],
]);

const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);
const LAUNCHERS = new Set(["bunx", "npx"]);
/** Launcher flags whose value is the next word: `npx --package @playwright/test playwright test`. */
const VALUE_FLAGS = new Set(["--package", "-p"]);

export function invocationOf(argv: string[], platform: NodeJS.Platform = process.platform): Invocation {
  const tool = toolName(argv[0] ?? "");
  const sub = argv[1] ?? "";
  const script = PACKAGE_MANAGERS.has(tool) ? scriptOf(argv) : undefined;
  const launches = launchesOf(tool, argv, platform);
  const wrapper = tool === "bun" && path.win32.basename(script?.name ?? sub) === "run-e2e.ts";
  const e2e = wrapper || (script
    ? inFamily(script.name, "e2e") && !script.name.endsWith(":serve")
    : launches?.tool === "playwright" && argv[launches.at + 1] === "test");
  const exe = exeName(argv[0] ?? "", platform);
  return { argv, tool, exe, sub, script, launches, namedLane: namedLaneOf(tool, sub, script, launches), e2e };
}

/** The name a command word goes by: its last path segment (after `/` or `\`), lowercased, without a Windows launcher extension. */
export const toolName = (word: string): string =>
  path.win32
    .basename(word)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, "");

/** A command word as the OS tells files apart: case and extension don't matter on Windows, and do elsewhere. */
// Not path.posix.basename: `./tsc/` is a folder, not `tsc`, as the shim's `${tool##*/}` also says.
const exeName = (word: string, platform: NodeJS.Platform): string => (platform === "win32" ? toolName(word) : word.slice(word.lastIndexOf("/") + 1));

export const isPackageManager = (tool: string): boolean => PACKAGE_MANAGERS.has(tool);

export const isLauncher = (tool: string): boolean => LAUNCHERS.has(tool);

/** Whether the command is a package script that checks only what differs from a branch (`test:affected`). */
export const isDiffScoped = ({ script }: Pick<Invocation, "script">): boolean => script !== undefined && /(^|:)affected$/.test(script.name);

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
  // Flags come before the tool: `npx --yes tsc`, `bun x --bun vitest run`. After `--` the next word is the tool.
  let pinned = false;
  while (at > 0 && (argv[at] ?? "").startsWith("-")) {
    const flag = argv[at] ?? "";
    pinned ||= VALUE_FLAGS.has(flag) || flag.startsWith("--package=");
    at += VALUE_FLAGS.has(flag) ? 2 : 1;
    if (flag === "--") break;
  }
  const word = argv[at];
  return word ? { tool: toolName(word), exe: exeName(word, platform), at, pinned } : undefined;
}

function namedLaneOf(tool: string, sub: string, script: Invocation["script"], launches: Invocation["launches"]): Lane {
  const launched = launches && TOOLS.get(launches.tool);
  if (launched) return launched.lane;
  if (!PACKAGE_MANAGERS.has(tool) || sub === "test") return "heavy";
  return (script && scriptRule(script.name)?.lane) ?? "heavy";
}

/** The script a plain `<package manager> run <script>` names, with no `--filter`. */
export const plainScript = ({ sub, script }: Invocation): string | undefined => (sub === "run" && script?.at === 2 ? script.name : undefined);
