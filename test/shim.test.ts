import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const shims = path.join(import.meta.dir, "..", "shims");
let home: string;
let project: string;
let tools: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-home-"));
  project = mkdtempSync(path.join(tmpdir(), "proctor-project-"));
  writeFileSync(
    path.join(project, "package.json"),
    JSON.stringify({ scripts: { check: "bun run lint", lint: "echo linted", build: "echo built", dev: "echo served" } }),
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

test("anything that isn't a verification script goes straight to bun", () => {
  const result = bun(["run", "dev"]);
  expect(result.stdout).toContain("served");
  expect(result.status).toBe(0);
  expect(logged()).toEqual([]);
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

test("watch mode goes straight to bun", () => {
  bun(["test", "--watch", "--help"]);
  expect(logged()).toEqual([]);
});
