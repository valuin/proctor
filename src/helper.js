// Where proctor finds `proctor-helper` and its control channel (docs/helper-protocol.md,
// "Finding the binary"). The binary ships in a per-platform optional dependency,
// `@valuinn/proctor-<platform>-<arch>`, the way esbuild and biome ship theirs: npm installs only
// the one whose `os` and `cpu` match the machine.
//
// Plain JS, checked by tsc: the process-tree module imports it, and Node runs that from
// node_modules, where it does not strip types.
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

/**
 * The helper binary: `PROCTOR_HELPER` when set, else the one the platform package installed, else
 * undefined (no package for this platform, or optional dependencies were skipped).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 * @returns {string | undefined}
 */
export function helperPath(env = process.env, platform = process.platform, arch = process.arch) {
  if (env.PROCTOR_HELPER) return env.PROCTOR_HELPER;
  const exe = platform === "win32" ? "proctor-helper.exe" : "proctor-helper";
  try {
    return require.resolve(`@valuinn/proctor-${platform}-${arch}/bin/${exe}`);
  } catch {
    return undefined;
  }
}

/**
 * The path a client connects to for `run --control <name>`: the named pipe `\\.\pipe\<name>` on
 * Windows, a Unix socket in the temp directory elsewhere.
 * @param {string} name
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function controlPath(name, platform = process.platform) {
  return platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(tmpdir(), `${name}.sock`);
}
