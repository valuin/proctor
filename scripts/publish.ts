import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { arches, cli, compare, stable } from "./release.ts";

type Registry = {
  "dist-tags": { latest?: string };
  versions: Record<string, { dist: { integrity: string } }>;
};
type Package = { name: string; version: string; file: string; integrity: string };

export function inspect(dir: string, version: string) {
  const helpers = arches.map(arch => `${cli}-win32-${arch}`);
  return [...helpers, cli].map((name, i) => {
    // npm interprets a bare directory/file pair as GitHub shorthand.
    const file = resolve(dir, `${name.slice(1).replace("/", "-")}-${stable(version)}.tgz`);
    const tar = (...args: string[]) => execFileSync("tar", args, { encoding: "utf8" });
    const pkg = JSON.parse(tar("-xOzf", file, "package/package.json"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, version);
    assert(!pkg.private && !pkg.publishConfig && !pkg.scripts);
    const files = tar("-tzf", file).split("\n");
    if (name === cli) {
      assert(files.includes("package/src/proctor.js"));
      for (const helper of helpers) assert.equal(pkg.optionalDependencies[helper], version);
    } else {
      assert.deepEqual(pkg.cpu, [arches[i]]);
      assert.deepEqual(pkg.os, ["win32"]);
      assert(files.includes("package/bin/proctor-helper.exe"));
    }
    const integrity = "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64");
    return { name, version, file, integrity };
  });
}

export function published(pkg: Package, registry: Registry | undefined) {
  const latest = registry?.["dist-tags"].latest;
  if (latest && latest !== "0.0.0-stage") assert(compare(latest, pkg.version) <= 0, `${pkg.name} already at ${latest}`);
  const existing = registry?.versions[pkg.version];
  if (!existing) return false;
  assert.equal(existing.dist.integrity, pkg.integrity, `Conflicting tarball for ${pkg.name}@${pkg.version}`);
  return true;
}

async function check(pkg: Package) {
  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`, { signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return false;
  assert(res.ok, `npm lookup for ${pkg.name} returned ${res.status}`);
  return published(pkg, await res.json() as Registry);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, dir, version] = process.argv;
  assert((mode === "publish" || mode === "dry-run") && dir && version);
  const packages = inspect(dir, version);
  // Check the entire set before the first write, then wait for each helper to reach npm.
  const existing = await Promise.all(packages.map(check));
  for (const [index, pkg] of packages.entries()) {
    console.log(pkg.file, pkg.integrity, existing[index] ? "already published" : mode);
    if (existing[index]) continue;
    const flags = mode === "dry-run" ? ["--dry-run"] : ["--provenance"];
    execFileSync("npm", ["publish", pkg.file, "--access", "public", "--ignore-scripts", ...flags], { stdio: "inherit" });
    if (mode === "dry-run") continue;
    // npm may accept an upload several minutes before serving its tarball.
    const deadline = Date.now() + 10 * 60_000;
    while (!(await check(pkg))) {
      assert(Date.now() < deadline, `${pkg.name}@${version} not visible on npm after 10 minutes. Re-run failed jobs to reuse these tarballs.`);
      console.log(`Waiting for npm to serve ${pkg.name}@${version}`);
      await delay(10_000);
    }
  }
}
