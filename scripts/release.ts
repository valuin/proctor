import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const arches = ["x64", "arm64"];
export const cli = "@valuinn/proctor";

export function stable(version: string) {
  assert(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version), `Expected a stable version, got ${version}`);
  return version;
}

export function compare(a: string, b: string) {
  return stable(a).localeCompare(stable(b), "en", { numeric: true });
}

export function plan(before: string, version: string, paths: string[]) {
  if (before !== version) {
    assert(compare(version, before) > 0, "Version must increase");
    return "publish";
  }
  const shipped = paths.some(p =>
    /^(src|shims|native\/src|npm)\//.test(p) ||
    /^scripts\/(build|github-app-token|remote-git|remote-rsync)$/.test(p) ||
    /^(package\.json|bun\.lock|tsconfig(\.build)?\.json|native\/Cargo\.(toml|lock))$/.test(p)
  );
  return shipped ? "propose" : "skip";
}

// Change only the package's own pins. Preserve JSONC, TOML and unrelated dependency versions.
export function bump(read: (file: string) => string) {
  const current = stable(JSON.parse(read("package.json")).version);
  const [major, minor, patch] = current.split(".");
  const next = stable(`${major}.${minor}.${Number(patch) + 1}`);
  const edits = new Map<string, string>();
  function pin(file: string, key: string) {
    const source = edits.get(file) ?? read(file);
    const needle = `${key}"${current}"`;
    assert.equal(source.split(needle).length, 2, `Expected one ${needle} in ${file}`);
    edits.set(file, source.replace(needle, `${key}"${next}"`));
  }
  pin("package.json", '"version": ');
  for (const arch of arches) {
    pin(`npm/win32-${arch}/package.json`, '"version": ');
    for (const file of ["package.json", "bun.lock"]) pin(file, `"${cli}-win32-${arch}": `);
  }
  for (const file of ["native/Cargo.toml", "native/Cargo.lock"]) pin(file, 'name = "proctor-helper"\nversion = ');
  return { next, edits };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, before] = process.argv.slice(2);
  if (action === "bump") {
    const { next, edits } = bump(file => readFileSync(file, "utf8"));
    for (const [file, contents] of edits) writeFileSync(file, contents);
    console.log(next);
  } else {
    const version = stable(JSON.parse(readFileSync("package.json", "utf8")).version);
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
    const paths = before ? git("diff", "--no-renames", "--name-only", "-z", before, "HEAD").split("\0") : [];
    const mode = before ? plan(JSON.parse(git("show", `${before}:package.json`)).version, version, paths) : action;
    console.log(`version=${version}`);
    console.log(`mode=${mode}`);
    console.log(`helper=${mode === "publish" || mode === "dry-run" || paths.some(p => /^(native\/|npm\/|\.github\/workflows\/helper.yml)/.test(p))}`);
  }
}
