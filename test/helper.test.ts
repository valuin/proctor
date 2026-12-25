import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { controlPath, helperPath } from "../src/helper.js";

const ROOT = path.join(import.meta.dir, "..");

test("PROCTOR_HELPER names the binary before any package", () => {
  expect(helperPath({ PROCTOR_HELPER: "C:\\tools\\proctor-helper.exe" }, "win32", "x64")).toBe(
    "C:\\tools\\proctor-helper.exe",
  );
});

test("without the platform package there is no helper", () => {
  expect(helperPath({}, "win32", "ia32")).toBeUndefined();
});

test("the control channel is a named pipe on Windows and a socket elsewhere", () => {
  expect(controlPath("job-1", "win32")).toBe("\\\\.\\pipe\\job-1");
  expect(controlPath("job-1", "linux").endsWith(`${path.sep}job-1.sock`)).toBe(true);
});

test("platform packages, optionalDependencies and the crate share one version", () => {
  const root = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const packages = readdirSync(path.join(ROOT, "npm"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => JSON.parse(readFileSync(path.join(ROOT, "npm", d.name, "package.json"), "utf8")));
  expect(Object.fromEntries(packages.map((p) => [p.name, p.version]))).toEqual(root.optionalDependencies);
  for (const p of packages) {
    expect(p.version).toBe(root.version);
    expect(p.name).toBe(`@valuinn/proctor-${p.os[0]}-${p.cpu[0]}`);
  }
  const crate = readFileSync(path.join(ROOT, "native", "Cargo.toml"), "utf8");
  expect(crate).toContain(`\nversion = "${root.version}"\n`);
});
