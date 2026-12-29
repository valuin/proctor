import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { invocationOf, SCRIPTS, TOOLS } from "../src/invocation.ts";

const shims = path.join(import.meta.dir, "..", "shims");
let home: string;
let project: string;
let tools: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-home-"));
  project = mkdtempSync(path.join(tmpdir(), "proctor-project-"));
  writeFileSync(
    path.join(project, "package.json"),
    JSON.stringify({ scripts: { check: "bun run lint", lint: "echo linted", build: "echo built" } }),
  );
  // Stand-ins for the real tools, so a routing test reads back the arguments the tool was given.
  tools = mkdtempSync(path.join(tmpdir(), "proctor-tools-"));
  for (const name of ["bun", "bunx", "npx"]) {
    writeFileSync(path.join(tools, name), '#!/bin/sh\necho "real ${0##*/} $*"\n');
    chmodSync(path.join(tools, name), 0o755);
  }
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
});

const bun = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(path.join(shims, "bun"), args, {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PROCTOR_JOB: "", ...env, PROCTOR_HOME: home, PATH: `${shims}:${process.env.PATH}` },
  });
const standIn = (name: string, args: string[]) =>
  spawnSync(path.join(shims, name), args, {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PROCTOR_JOB: "", PROCTOR_HOME: home, PATH: `${shims}:${tools}:${process.env.PATH}` },
  });
const logged = () => {
  const file = path.join(home, "runs.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};

test("a Bun browser wrapper is a gate only in command position", () => {
  for (const args of [["scripts/run-e2e.ts"], ["run", "./scripts/run-e2e.ts"], ["helper.ts", "scripts/run-e2e.ts"]]) {
    expect(standIn("bun", args).status).toBe(0);
  }
  expect(logged().map(line => line.tier)).toEqual(["gate", "gate"]);
});

test("a build runs through proctor", () => {
  const result = bun(["run", "build"]);
  expect(result.stdout).toContain("built");
  expect(result.status).toBe(0);
  expect(logged().map((line) => line.cmd)).toEqual(["bun run build"]);
});

test.each([
  ["bun", ["run", "build:web"]],
  ["bun", ["run", "knip"]],
  ["bun", ["run", "--filter", "web", "typecheck"]],
  ["bun", ["--filter", "web", "run", "test:unit"]],
  ["bun", ["--filter=web", "lint"]],
  ["bun", ["x", "tsc", "--noEmit"]],
  ["bunx", ["tsc", "--noEmit"]],
  ["bunx", ["--bun", "vitest", "run"]],
  ["bunx", ["playwright", "test"]],
  ["npx", ["--yes", "knip"]],
])("%s %j runs through proctor", (name, args) => {
  const result = standIn(name, args);
  expect(result.stdout).toContain(`real ${name} ${args.join(" ")}`);
  expect(result.status).toBe(0);
  expect(logged().map((line) => line.cmd)).toEqual([`${name} ${args.join(" ")}`]);
});

test.each([
  ["bun", ["install"]],
  ["bun", ["test", "--watch"]],
  ["bun", ["run", "dev"]],
  ["bun", ["run", "build:watch"]],
  ["bun", ["run", "test:pg:up"]],
  ["bun", ["run", "test:pg:status"]],
  ["bun", ["run", "test:db:stop"]],
  ["bun", ["run", "--filter", "web", "dev"]],
  ["bun", ["run", "test", "--watch"]],
  ["bun", ["x", "cowsay", "hi"]],
  ["bunx", ["cowsay", "hi"]],
  ["bunx", ["playwright", "install"]],
  ["bunx", ["vitest", "--ui"]],
  ["npx", ["--yes", "create-thing"]],
])("%s %j goes straight to the tool", (name, args) => {
  const result = standIn(name, args);
  expect(result.stdout).toBe(`real ${name} ${args.join(" ")}\n`);
  expect(logged()).toEqual([]);
});

test("a check runs through proctor once, with the scripts inside it passing straight through", () => {
  const result = bun(["run", "check"]);
  expect(result.stdout).toContain("linted");
  expect(result.status).toBe(0);
  const lines = logged();
  expect(lines).toHaveLength(1);
  expect(lines[0].cmd).toEndWith("bun run check");
  expect(lines[0].cmd).not.toContain(shims);
});

test("inside a proctor job nothing is logged again", () => {
  bun(["run", "check"], { PROCTOR_JOB: "1" });
  expect(logged()).toEqual([]);
});

// A `:watch` script watches and the others run a service (`test:pg:up`), not a check.
const SERVICE_SUFFIXES = [":watch", ":up", ":down", ":status", ":start", ":stop"];

/** The routing table: `bun test`, a verification script, or a tool through `bun x`, `bunx` or `npx`; never watch mode or a UI. */
function routes(name: string, args: string[]): boolean {
  if (args.some((word) => ["--watch", "--watchAll", "--hot", "--ui"].includes(word))) return false;
  const [sub = ""] = args;
  // `bunx` and `npx` take the first word that isn't a flag, and `bun x` the word right after it.
  const toolAt = name !== "bun" ? args.findIndex((word) => !word.startsWith("-")) : sub === "x" || sub === "exec" ? 1 : undefined;
  if (toolAt !== undefined) {
    const tool = args[toolAt]?.split("/").at(-1) ?? "";
    // Playwright's other commands install browsers or serve a report.
    return toolAt >= 0 && TOOLS.has(tool) && (tool !== "playwright" || args[toolAt + 1] === "test");
  }
  const script = invocationOf([name, ...args]).script?.name ?? "";
  if (sub === "test" || /(^|\/)run-e2e\.ts$/.test(script || sub)) return true;
  return /^((check|lint|typecheck|test|e2e|build)(:|$)|knip$)/.test(script) && !SERVICE_SUFFIXES.some((suffix) => script.endsWith(suffix));
}

test("the shim routes exactly what the rule table says, for every tool and script in it", { timeout: 60_000 }, async () => {
  // A copy of the shim whose `node` is a stand-in, so a routed command prints "routed" without starting proctor.
  const root = mkdtempSync(path.join(tmpdir(), "proctor-shim-table-"));
  try {
    mkdirSync(path.join(root, "shims"));
    mkdirSync(path.join(root, "bin"));
    for (const name of ["bun", "bunx", "npx"]) {
      copyFileSync(path.join(shims, "bun"), path.join(root, "shims", name));
      chmodSync(path.join(root, "shims", name), 0o755);
    }
    writeFileSync(path.join(root, "bin", "node"), "#!/bin/sh\necho routed\n");
    chmodSync(path.join(root, "bin", "node"), 0o755);
    const env = { PROCTOR_JOB: "", PATH: `${path.join(root, "shims")}:${path.join(root, "bin")}:${tools}:/usr/bin:/bin` };

    // Names from both sides, so an entry dropped from either one is still tried: every word
    // the shim's `case` patterns name, and every tool and script in the table.
    const patterns = readFileSync(path.join(shims, "bun"), "utf8")
      .split("\n")
      .flatMap((line) => /^\s*([^()#"]+)\)/.exec(line)?.[1]?.split("|").map((word) => word.trim()) ?? []);
    const names = new Set([
      ...patterns.filter((word) => /^[a-z][\w-]*$/.test(word)),
      ...patterns.filter((word) => /^[a-z][\w-]*:\*$/.test(word)).map((word) => word.slice(0, -2)),
      ...TOOLS.keys(),
      ...SCRIPTS.keys(),
    ]);
    const suffixes = new Set([...patterns.filter((word) => /^\*:\w+$/.test(word)).map((word) => word.slice(1)), ...SERVICE_SUFFIXES]);
    expect(names.has("knip") && names.has("playwright") && suffixes.has(":up")).toBe(true);

    const cases: [string, string[]][] = [
      ["bun", ["test"]],
      ["bun", ["test", "--watch"]],
      ["bun", ["install"]],
      ["bun", ["run"]],
      ["bun", ["run", "dev"]],
      ["bunx", ["cowsay"]],
      ["npx", ["--yes", "create-thing"]],
      // The shim matches the exact file name after its last `/`.
      ["npx", ["TSC.cmd"]],
      ["npx", ["tsc.exe"]],
      ["bunx", ["Vitest", "run"]],
      ["bunx", ["/abs/node_modules/.bin/vitest", "run"]],
      ["bun", ["x", "./node_modules/.bin/tsc"]],
      ["bun", ["x", "--bun", "tsc"]],
      ["bun", ["x", "--bun", "playwright", "test"]],
      // A folder, not a tool; and a flag whose value the shim takes for the tool.
      ["npx", ["./tsc/"]],
      ["bunx", ["/abs/vitest/", "run"]],
      ["npx", ["--package", "typescript", "tsc"]],
      ["npx", ["-p", "tsc", "tsc"]],
      ["npx", ["--", "tsc"]],
      ["bunx", ["-p", "@playwright/test", "playwright", "test"]],
    ];
    for (const name of names) {
      for (const args of [[name], [name, "test"], [name, "install"], [name, "run", "--ui"]]) {
        cases.push(["bunx", ["--bun", ...args]], ["npx", args], ["bun", ["x", ...args]]);
      }
      for (const script of [name, `${name}:unit`, ...[...suffixes].map((suffix) => `${name}${suffix}`)]) {
        cases.push(["bun", ["run", script]], ["bun", ["--filter", "web", "run", script]]);
      }
    }

    const shimSays = async ([name, args]: [string, string[]]) => {
      const proc = Bun.spawn([path.join(root, "shims", name), ...args], { cwd: project, env, stdout: "pipe" });
      const out = await new Response(proc.stdout).text();
      if (out === "routed\n") return true;
      if (out === `real ${name} ${args.join(" ")}\n`) return false;
      return `unexpected output: ${out}`;
    };
    const disagree: string[] = [];
    // A few at a time: each run of the shim starts a handful of processes.
    for (let i = 0; i < cases.length; i += 16) {
      const batch = cases.slice(i, i + 16);
      const said = await Promise.all(batch.map(shimSays));
      batch.forEach(([name, args], j) => {
        const table = routes(name, args);
        if (said[j] !== table) disagree.push(`${name} ${args.join(" ")}: shim ${said[j]}, table ${table}`);
      });
    }
    expect(disagree).toEqual([]);
    // The corpus reaches both answers, so a shim that always says one thing cannot pass.
    expect(cases.filter(([name, args]) => routes(name, args)).length).toBeGreaterThan(50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a job gets the .env files Bun picks for it, not the ones proctor's own start would load", () => {
  writeFileSync(path.join(project, ".env.local"), "DB=dev\nONLY_LOCAL=1\n");
  writeFileSync(path.join(project, ".env.development"), "ONLY_DEV=1\n");
  writeFileSync(path.join(project, ".env.test"), "DB=test\n");
  const preloads = path.join(home, "preloads");
  writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(path.join(project, "preload.ts"), `require("node:fs").appendFileSync(${JSON.stringify(preloads)}, "x");\n`);
  writeFileSync(
    path.join(project, "env.test.ts"),
    'import { test } from "bun:test";\ntest("env", () => console.log("seen", process.env.DB, process.env.ONLY_LOCAL, process.env.ONLY_DEV));\n',
  );
  // Bun picks its .env files by NODE_ENV, which `bun test` set for this process.
  const { NODE_ENV: _, ...env } = process.env;
  const result = spawnSync(path.join(shims, "bun"), ["test"], {
    cwd: project,
    encoding: "utf8",
    env: { ...env, PROCTOR_JOB: "", PROCTOR_SWEEP: "off", PROCTOR_HOME: home, PATH: `${shims}:${process.env.PATH}` },
  });
  expect(result.stdout).toContain("seen test undefined undefined");
  expect(existsSync(preloads)).toBe(false);
  expect(logged()).toHaveLength(1);
});
