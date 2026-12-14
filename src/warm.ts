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
//   <home>/warm/<id>/users/<pid>-<n>  one lease (lease.js) per registration using it now
//   <home>/warm/<id>.lock         held while a run registers or the service stops, so a
//                                 run never registers on a service being stopped; the stop
//                                 command's process group keeps it held, should the stopper die
// A detached reaper (`proctor warm reap`) stops a service whose users are gone and whose
// last use is older than its idle time, then exits once no lease is left.
//
// Node + Bun compatible; Node runs this file through type stripping.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { configOf } from "./config.ts";
import * as leases from "./lease.js";
import { readJson, writeAtomic } from "./store.ts";

/** One `proctor.warm` entry of a repository's package.json. */
const WarmService = v.object({
  /** Variables that turn the warm path on in the repo's own scripts. */
  env: v.optional(v.record(v.string(), v.unknown())),
  /** Shell command, run from the worktree root, that stops the service. */
  stop: v.string(),
  idleMinutes: v.optional(v.unknown()),
});

/** A warm service's record: what it is, how to stop it and when it was last used. */
const WarmLease = v.object({
  repo: v.string(),
  name: v.string(),
  cwd: v.string(),
  stop: v.string(),
  idleMs: v.number(),
  lastUsed: v.pipe(v.number(), v.finite()),
});
export type WarmLease = v.InferOutput<typeof WarmLease>;

export type WarmStatus = WarmLease & { dir: string; users: number[]; idleForMs: number };

export type StopResult = { name: string; repo: string; outcome: "stopped" | "failed" | "in-use"; detail?: string };

type StopOutcome = Pick<StopResult, "outcome" | "detail">;

const DEFAULT_IDLE_MINUTES = 15;
const STOP_TIMEOUT_MS = 120_000;
let registrations = 0;

export function useWarm({
  home,
  cliFile,
  repo,
  worktree,
  config,
  env = process.env,
}: {
  home: string;
  cliFile: string;
  repo: string;
  worktree: string;
  config: Record<string, unknown> | undefined;
  env?: NodeJS.ProcessEnv;
}): { env: Record<string, string>; release: () => void } {
  const services = Object.entries(config ?? {}).flatMap(([name, s]) => (v.is(WarmService, s) ? [[name, s] as const] : []));
  if (services.length === 0 || !configOf(env).PROCTOR_WARM) return { env: {}, release: () => {} };

  const serviceEnv: Record<string, string> = {};
  const dirs: string[] = [];
  const users: (() => void)[] = [];
  for (const [name, service] of services) {
    const dir = leaseDir(home, repo, name);
    // Waits out a stop in progress. A stop that hangs past its timeout may still stop the
    // service, so this run does without it: no record, and the repo's scripts get no warm env.
    const lock = leases.acquireWithin(stopLock(dir), STOP_TIMEOUT_MS + 5_000);
    if (!lock.held) continue;
    for (const [key, value] of Object.entries(service.env ?? {})) serviceEnv[key] = String(value);
    mkdirSync(path.join(dir, "users"), { recursive: true });
    writeLease(dir, {
      repo,
      name,
      cwd: worktree,
      stop: service.stop,
      idleMs: Math.round((Number(service.idleMinutes) || DEFAULT_IDLE_MINUTES) * 60_000),
      lastUsed: Date.now(),
    });
    const user = leases.acquire(path.join(dir, "users", `${process.pid}-${++registrations}`));
    lock.release();
    if (user.held) users.push(user.release);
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
    }
    for (const releaseUser of users) releaseUser();
    startReaper(home, cliFile, env);
  };
  return { env: serviceEnv, release };
}

export function listWarm(home: string, now = Date.now()): WarmStatus[] {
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
 */
export async function stopWarm(home: string, { name, force = false }: { name?: string; force?: boolean } = {}): Promise<StopResult[]> {
  const results: StopResult[] = [];
  for (const lease of listWarm(home)) {
    if (name && lease.name !== name) continue;
    const outcome = await stopIfUnused(lease.dir, { force });
    results.push({ name: lease.name, repo: lease.repo, ...(outcome ?? { outcome: "in-use" }) });
  }
  return results;
}

/**
 * The reaper's loop: stops each idle service and returns once no lease is left.
 * Only one reaper runs per home, so stops never race each other.
 */
export async function reapWarm(home: string, { log = () => {} }: { log?: (line: string) => void } = {}): Promise<void> {
  const reaperFile = reaperLease(home);
  // A run that saw this reaper alive just before it let go starts none of its own, so
  // after letting go, look again and carry on if a lease arrived in the meantime.
  while (listWarm(home).length > 0) {
    const reaper = leases.acquire(reaperFile);
    if (!reaper.held) return;
    try {
      await reapUntilEmpty(home, log);
    } finally {
      reaper.release();
    }
  }
}

async function reapUntilEmpty(home: string, log: (line: string) => void): Promise<void> {
  for (;;) {
    let nextMs = 30_000;
    let kept = 0;
    for (const lease of listWarm(home)) {
      const leftMs = lease.idleMs - lease.idleForMs;
      const stopped = lease.users.length === 0 && leftMs <= 0 ? await stopIfUnused(lease.dir, { idle: true }) : undefined;
      if (!stopped) {
        nextMs = Math.min(nextMs, leftMs > 0 ? leftMs : lease.idleMs);
        kept++;
        continue;
      }
      log(`${lease.repo}/${lease.name}: ${stopped.outcome}${stopped.detail ? ` (${stopped.detail})` : ""}`);
    }
    if (kept === 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(200, nextMs)));
  }
}

function startReaper(home: string, cliFile: string, env: NodeJS.ProcessEnv): void {
  const reaper = leases.readLease(reaperLease(home));
  if (reaper && leases.ownerAlive(reaper)) return;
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

/**
 * Stops the service at `dir` and drops its record, under its stop lock, unless a run holds
 * the lock or (without `force`) uses the service, or (with `idle`) used it within its idle
 * time. The record is read under the lock, so a run that came and went since the caller
 * looked counts. Returns undefined when it did not stop it.
 */
async function stopIfUnused(
  dir: string,
  { force = false, idle = false }: { force?: boolean; idle?: boolean },
): Promise<StopOutcome | undefined> {
  const lock = leases.acquire(stopLock(dir));
  if (!lock.held) return undefined;
  try {
    const lease = readLease(dir);
    if (!lease) return undefined;
    if (!force && liveUsers(dir).length > 0) return undefined;
    if (idle && Date.now() - lease.lastUsed < lease.idleMs) return undefined;
    const outcome = await runStop(lease, lock.adopt);
    rmSync(dir, { recursive: true, force: true });
    return outcome;
  } finally {
    lock.release();
  }
}

/** Runs the service's stop command in its own process group, which `adopt` hands the stop lock to. */
function runStop(lease: WarmLease, adopt: (group: number) => void): Promise<StopOutcome> {
  if (!existsSync(lease.cwd)) return Promise.resolve({ outcome: "failed", detail: `${lease.cwd} is gone` });
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", lease.stop], {
      cwd: lease.cwd,
      stdio: "ignore",
      detached: true,
      env: { ...process.env, PROCTOR_JOB: "1" },
    });
    if (child.pid) adopt(child.pid);
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group has already exited.
      }
    }, STOP_TIMEOUT_MS);
    const done = (outcome: StopOutcome) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    child.on("error", (error) => done({ outcome: "failed", detail: error.message }));
    child.on("exit", (code, signal) =>
      done(code === 0 ? { outcome: "stopped" } : { outcome: "failed", detail: signal ? `killed by ${signal}` : `exit code ${code}` }),
    );
  });
}

function leaseDir(home: string, repo: string, name: string): string {
  const id = createHash("sha256").update(`${repo}\0${name}`).digest("hex").slice(0, 16);
  return path.join(home, "warm", id);
}

function leaseDirs(home: string): string[] {
  const root = path.join(home, "warm");
  try {
    return readdirSync(root)
      .filter((name) => /^[0-9a-f]{16}$/.test(name))
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

function liveUsers(dir: string): number[] {
  return leases.liveLeases(path.join(dir, "users")).map(({ lease }) => lease.pid);
}

const reaperLease = (home: string) => path.join(home, "warm", "reaper.lease");
const stopLock = (dir: string) => `${dir}.lock`;

const leaseFile = (dir: string) => path.join(dir, "lease.json");
const readLease = (dir: string) => readJson(leaseFile(dir), WarmLease);
const writeLease = (dir: string, lease: WarmLease) => writeAtomic(leaseFile(dir), JSON.stringify(lease));
