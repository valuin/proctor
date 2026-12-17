import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expandCompoundCheck, isPureReadOnlyCheck, splitAndChain } from "../src/compound.ts";
import { invocationOf } from "../src/invocation.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");
let home: string;
let repo: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-compound-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-compound-repo-"));
  mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(repo, "src.ts"), "export const x = 1;\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test("splitAndChain parses top-level && chains and rejects pipes, ||, ;, redirects, and background &", () => {
  expect(splitAndChain("oxlint . && oxfmt --check && tsrs --noEmit")).toEqual(["oxlint .", "oxfmt --check", "tsrs --noEmit"]);
  expect(splitAndChain("oxlint 'a && b' && tsrs --noEmit")).toEqual(["oxlint 'a && b'", "tsrs --noEmit"]);
  expect(splitAndChain("oxlint .")).toBeUndefined();
  expect(splitAndChain("oxlint . || true")).toBeUndefined();
  expect(splitAndChain("oxlint . | tee out.log && tsrs --noEmit")).toBeUndefined();
  expect(splitAndChain("oxlint . & tsrs --noEmit")).toBeUndefined();
  expect(splitAndChain("oxlint . ; tsrs --noEmit")).toBeUndefined();
});

test("isPureReadOnlyCheck allows only strictly read-only static checkers", () => {
  expect(isPureReadOnlyCheck(invocationOf(["oxlint", "--type-aware"]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["oxlint", "--fix"]))).toBe(false);
  expect(isPureReadOnlyCheck(invocationOf(["oxfmt", "--check"]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["oxfmt", "."]))).toBe(false);
  expect(isPureReadOnlyCheck(invocationOf(["tsc", "--noEmit"]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["tsc", "-p", "tsconfig.json"]))).toBe(false);
  expect(isPureReadOnlyCheck(invocationOf(["tsrs", "--noEmit", "--fast"]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["knip"]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["biome", "check", "."]))).toBe(true);
  expect(isPureReadOnlyCheck(invocationOf(["biome", "check", "--write", "."]))).toBe(false);
  expect(isPureReadOnlyCheck(invocationOf(["bun", "scripts/gen.ts"]))).toBe(false);
});

test("expandCompoundCheck flattens nested bun run scripts and separates barriers from parallel pure stages", () => {
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      scripts: {
        gen: "bun scripts/gen.ts",
        lint: "oxlint . && oxfmt --check",
        check: "bun run gen && bun run lint && tsrs --noEmit",
      },
    }),
  );
  const plan = expandCompoundCheck({ inv: invocationOf(["bun", "run", "check"]), cwd: repo });
  expect(plan?.stages).toHaveLength(2);
  expect(plan?.stages[0]?.kind).toBe("barrier");
  expect(plan?.stages[1]?.kind).toBe("parallel");
  if (plan?.stages[1]?.kind === "parallel") {
    expect(plan.stages[1].steps.map((s) => s.argv[0])).toEqual(["oxlint", "oxfmt", "tsrs"]);
  }
  // Extra forwarded args disable decomposition.
  expect(expandCompoundCheck({ inv: invocationOf(["bun", "run", "check", "--", "foo"]), cwd: repo })).toBeUndefined();
});

test("end-to-end compound check runs pure steps concurrently, preserves output order, shares per-step CAS, and fails fast", () => {
  const log = path.join(home, "calls.log");
  const mkTool = (name: string, body: string) => {
    const p = path.join(repo, "node_modules", ".bin", name);
    writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\n${body}\n`);
    chmodSync(p, 0o755);
  };
  mkTool("oxlint", `echo "start:oxlint" >> "${log}"; sleep 0.35; echo "end:oxlint" >> "${log}"; echo "OUT:oxlint"`);
  mkTool("oxfmt", `echo "start:oxfmt" >> "${log}"; sleep 0.35; echo "end:oxfmt" >> "${log}"; echo "OUT:oxfmt"`);
  mkTool("tsrs", `echo "start:tsrs" >> "${log}"; sleep 0.35; echo "end:tsrs" >> "${log}"; echo "OUT:tsrs"`);

  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ scripts: { check: "oxlint . && oxfmt --check && tsrs --noEmit" } }),
  );
  const env = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_CAS_VERIFY: "0", PROCTOR_JOB: "1", PROCTOR_REMOTE: "" };

  // 1. Cold run: all 3 steps overlap in flight (all start before any ends) and print in sequential order.
  const r1 = spawnSync("node", [cli, "run", "--", "bun", "run", "check"], { cwd: repo, encoding: "utf8", env });
  expect(r1.status).toBe(0);
  expect(r1.stdout).toBe("OUT:oxlint\nOUT:oxfmt\nOUT:tsrs\n");
  const events = readFileSync(log, "utf8").trim().split("\n");
  const lastStart = Math.max(...["start:oxlint", "start:oxfmt", "start:tsrs"].map((e) => events.indexOf(e)));
  const firstEnd = Math.min(...["end:oxlint", "end:oxfmt", "end:tsrs"].map((e) => events.indexOf(e)));
  expect(lastStart).toBeLessThan(firstEnd);

  // 2. Standalone oxlint replays from the step verdict cached by the compound check!
  const beforeCalls = readFileSync(log, "utf8").trim().split("\n").length;
  const r2 = spawnSync("node", [cli, "run", "--", path.join(repo, "node_modules", ".bin", "oxlint"), "."], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  expect(r2.status).toBe(0);
  expect(r2.stdout).toBe("OUT:oxlint\n");
  expect(readFileSync(log, "utf8").trim().split("\n").length).toBe(beforeCalls);

  // 3. Fail-fast: when oxfmt fails immediately, slow sibling tsrs is cancelled and real exit code (7) is returned.
  mkTool("oxfmt", `echo "BAD:oxfmt" >&2; exit 7`);
  mkTool("tsrs", `sleep 5; echo "OUT:tsrs"`);
  writeFileSync(path.join(repo, "src.ts"), "export const x = 2;\n");
  const tFail = performance.now();
  const rFail = spawnSync("node", [cli, "run", "--", "bun", "run", "check"], { cwd: repo, encoding: "utf8", env });
  expect(rFail.status).toBe(7);
  expect(rFail.stderr).toContain("BAD:oxfmt");
  expect(performance.now() - tFail).toBeLessThan(2_000);
}, 30_000);
