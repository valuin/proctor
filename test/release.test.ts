import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bump, plan } from "../scripts/release.ts";
import { published } from "../scripts/publish.ts";

test("only changes to shipped code propose a release, and merging a bump publishes once", () => {
  expect(plan("0.1.9", "0.1.9", ["docs/a.md", "test/foo.ts", "native/tests/windows.rs"])).toBe("skip");
  for (const file of ["src/cli.ts", "native/src/main.rs", "shims/bun", "scripts/build", "package.json"]) {
    expect(plan("0.1.9", "0.1.9", [file])).toBe("propose");
  }
  expect(plan("0.1.9", "0.1.10", ["package.json", "src/cli.ts"])).toBe("publish");
  expect(() => plan("0.1.10", "0.1.9", [])).toThrow();
  expect(() => plan("0.1.9", "0.1.10-beta", [])).toThrow();
});

test("a patch updates all six files, preserving other version pins and refusing drift before writing", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
  const version = JSON.parse(read("package.json")).version;
  const unrelated = `\n[[package]]\nname = "other"\nversion = "${version}"\n`;
  const { next, edits } = bump(file => read(file) + (file === "native/Cargo.lock" ? unrelated : ""));
  expect(next).toBe(version.replace(/\d+$/, (n: string) => String(Number(n) + 1)));
  expect(edits.size).toBe(6);
  for (const contents of edits.values()) expect(contents).toContain(`"${next}"`);
  expect(edits.get("native/Cargo.lock")).toEndWith(unrelated);
  for (const arch of ["arm64", "x64"]) {
    for (const file of ["package.json", "bun.lock"]) {
      expect(edits.get(file)).toContain(`"@valuinn/proctor-win32-${arch}": "${next}"`);
    }
  }
  expect(() => bump(file => file === "native/Cargo.lock" ? "" : read(file))).toThrow();
});

test("retry accepts identical tarballs and refuses collisions and older versions", () => {
  const pkg = { name: "test", file: "test.tgz", version: "0.1.9", integrity: "sha512-abc" };
  const registry = { "dist-tags": { latest: pkg.version }, versions: { [pkg.version]: { dist: { integrity: pkg.integrity } } } };
  expect(published(pkg, undefined)).toBe(false);
  expect(published(pkg, registry)).toBe(true);
  expect(() => published({ ...pkg, integrity: "sha512-other" }, registry)).toThrow();
  expect(() => published({ ...pkg, version: "0.1.8" }, registry)).toThrow();
  expect(published({ ...pkg, version: "0.1.10" }, registry)).toBe(false);
});
