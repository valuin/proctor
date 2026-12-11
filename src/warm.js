// Warm services: test databases and the like that a repo keeps running between checks,
// started on demand by the repo's own scripts and stopped by proctor once idle.
//
// A repo declares each service in package.json:
//   "proctor": { "warm": { "postgres": {
//     "env": { "TEST_DB_REUSE": "1" },               // turns the warm path on in the repo's scripts
//     "stop": "bun scripts/test-with-db.ts --stop-warm",
//     "idleMinutes": 15 } } }
//
// Every proctor run in that repo passes `env` to its job and holds a lease on the service:
//   <home>/warm/<id>/lease.json   what to stop, where, and when it was last used
//   <home>/warm/<id>/users/<pid>  one file per run using it now
// A detached reaper (`proctor warm reap`) stops a service whose users are gone and whose
// last use is older than its idle time, then exits once no lease is left.
//
// Plain JS (Node + Bun compatible); types live in warm.d.ts.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_IDLE_MINUTES = 15;
const STOP_TIMEOUT_MS = 120_000;

/** @type {import("./warm.d.ts").useWarm} */
export function useWarm({ home, cliFile, repo, worktree, config, env = process.env }) {
  const services = Object.entries(config ?? {}).filter(([, s]) => typeof s?.stop === "string");
  if (services.length === 0 || env.PROCTOR_WARM === "off") return { env: {}, release: () => {} };

  /** @type {Record<string, string>} */
  const serviceEnv = {};
  /** @type {string[]} */
  const dirs = [];
  for (const [name, service] of services) {
    for (const [key, value] of Object.entries(service.env ?? {})) serviceEnv[key] = String(value);
    const dir = leaseDir(home, repo, name);
    mkdirSync(path.join(dir, "users"), { recursive: true });
    writeLease(dir, {
      repo,
      name,
      cwd: worktree,
      stop: service.stop,
      idleMs: Math.round((Number(service.idleMinutes) || DEFAULT_IDLE_MINUTES) * 60_000),
      lastUsed: Date.now(),
    });
    writeFileSync(path.join(dir, "users", String(process.pid)), "");
    dirs.push(dir);
  }
  startReaper(home, cliFile, env);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const dir of dirs) {
      const lease = readLease(dir);
      if (lease) writeLease(dir, { ...lease, lastUsed: Date.now() });
      rmSync(path.join(dir, "users", String(process.pid)), { force: true });
    }
    startReaper(home, cliFile, env);
  };
  return { env: serviceEnv, release };
}

/** @type {import("./warm.d.ts").listWarm} */
export function listWarm(home, now = Date.now()) {
  return leaseDirs(home).flatMap((dir) => {
    const lease = readLease(dir);
    if (!lease) return [];
    const users = liveUsers(dir);
    return [{ ...lease, dir, users, idleForMs: users.length > 0 ? 0 : Math.max(0, now - lease.lastUsed) }];
  });
}

/**
 * Stops the matching services now (all when `name` is omitted) and drops their leases.
 * A service with live users is skipped unless `force` is set.
 * @type {import("./warm.d.ts").stopWarm}
 */
export function stopWarm(home, { name, force = false } = {}) {
  /** @type {import("./warm.d.ts").StopResult[]} */
  const results = [];
  for (const lease of listWarm(home)) {
    if (name && lease.name !== name) continue;
    if (lease.users.length > 0 && !force) {
      results.push({ name: lease.name, repo: lease.repo, outcome: "in-use" });
      continue;
    }
    results.push({ name: lease.name, repo: lease.repo, ...runStop(lease) });
    rmSync(lease.dir, { recursive: true, force: true });
  }
  return results;
}

/**
 * The reaper's loop: stops each idle service and returns once no lease is left.
 * Only one reaper runs per home, so stops never race each other.
 * @type {import("./warm.d.ts").reapWarm}
 */
export async function reapWarm(home, { log = () => {} } = {}) {
  const pidFile = path.join(home, "warm", "reaper.pid");
  // A run that saw this reaper alive just before it let go starts none of its own, so
  // after letting go, look again and carry on if a lease arrived in the meantime.
  while (listWarm(home).length > 0) {
    const holder = Number(readText(pidFile));
    if (holder && holder !== process.pid && alive(holder)) return;
    mkdirSync(path.dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, String(process.pid));
    try {
      await reapUntilEmpty(home, log);
    } finally {
      if (Number(readText(pidFile)) === process.pid) rmSync(pidFile, { force: true });
    }
  }
}

/** @param {string} home @param {(line: string) => void} log */
async function reapUntilEmpty(home, log) {
  for (;;) {
    let nextMs = 30_000;
    let kept = 0;
    for (const lease of listWarm(home)) {
      const leftMs = lease.idleMs - lease.idleForMs;
      // Users are read again right before the stop, so the window in which a new run can
      // take the service and lose it is only as long as the stop command.
      if (lease.users.length > 0 || leftMs > 0 || liveUsers(lease.dir).length > 0) {
        nextMs = Math.min(nextMs, leftMs > 0 ? leftMs : lease.idleMs);
        kept++;
        continue;
      }
      const { outcome, detail } = runStop(lease);
      log(`${lease.repo}/${lease.name}: ${outcome}${detail ? ` (${detail})` : ""}`);
      rmSync(lease.dir, { recursive: true, force: true });
    }
    if (kept === 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(200, nextMs)));
  }
}

/** @param {string} home @param {string} cliFile @param {NodeJS.ProcessEnv} env */
function startReaper(home, cliFile, env) {
  const holder = Number(readText(path.join(home, "warm", "reaper.pid")));
  if (holder && alive(holder)) return;
  try {
    const child = spawn(process.execPath, [cliFile, "warm", "reap"], {
      detached: true,
      stdio: "ignore",
      env: { ...env, PROCTOR_HOME: home, PROCTOR_JOB: "1" },
    });
    child.unref();
  } catch {
    // Without a reaper the service keeps running until `proctor warm stop`.
  }
}

/** @param {import("./warm.d.ts").WarmLease} lease */
function runStop(lease) {
  if (!existsSync(lease.cwd)) return { outcome: "failed", detail: `${lease.cwd} is gone` };
  try {
    execFileSync("/bin/sh", ["-c", lease.stop], {
      cwd: lease.cwd,
      stdio: "ignore",
      timeout: STOP_TIMEOUT_MS,
      env: { ...process.env, PROCTOR_JOB: "1" },
    });
    return { outcome: "stopped" };
  } catch (error) {
    return { outcome: "failed", detail: /** @type {Error} */ (error).message.split("\n")[0] };
  }
}

/** @param {string} home @param {string} repo @param {string} name */
function leaseDir(home, repo, name) {
  const id = createHash("sha256").update(`${repo}\0${name}`).digest("hex").slice(0, 16);
  return path.join(home, "warm", id);
}

/** @param {string} home */
function leaseDirs(home) {
  const root = path.join(home, "warm");
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

/** @param {string} dir */
function liveUsers(dir) {
  const usersDir = path.join(dir, "users");
  /** @type {number[]} */
  const live = [];
  let entries = [];
  try {
    entries = readdirSync(usersDir);
  } catch {
    return live;
  }
  for (const entry of entries) {
    const pid = Number(entry);
    if (pid && alive(pid)) live.push(pid);
    else rmSync(path.join(usersDir, entry), { force: true });
  }
  return live;
}

/** @param {string} dir @returns {import("./warm.d.ts").WarmLease | undefined} */
function readLease(dir) {
  try {
    const lease = JSON.parse(readFileSync(path.join(dir, "lease.json"), "utf8"));
    return typeof lease?.stop === "string" && Number.isFinite(lease.lastUsed) ? lease : undefined;
  } catch {
    return undefined;
  }
}

/** @param {string} dir @param {import("./warm.d.ts").WarmLease} lease */
function writeLease(dir, lease) {
  const target = path.join(dir, "lease.json");
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(lease));
  // A rename is atomic, so a reader never sees half a lease.
  renameSync(tmp, target);
}

/** @param {string} file */
function readText(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}
