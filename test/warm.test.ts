import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { listWarm, stopWarm, useWarm } from "../src/warm.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");

let home: string;
let repo: string;
let marker: string;

function proctor(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PROCTOR_HOME: home,
      PROCTOR_CAS: "off",
      PROCTOR_SLOTS: "off",
      PROCTOR_SWEEP: "off",
      PROCTOR_JOB: "1",
      ...env,
    },
  });
}

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(50);
  }
  return check();
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-warm-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-warm-repo-"));
  marker = path.join(repo, "stopped.txt");
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "warm-fixture",
      proctor: {
        warm: {
          db: { env: { DB_REUSE: "1" }, stop: `echo stopped >> ${marker}`, idleMinutes: 0.01 },
        },
      },
    }),
  );
  execFileSync("git", ["init", "-q"], { cwd: repo });
});

afterEach(async () => {
  await stopWarm(home, { force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test("a run gets the warm env, and the reaper stops the idle service, then exits", async () => {
  const res = proctor(["run", "--", "sh", "-c", 'echo "reuse=$DB_REUSE"']);
  expect(res.status).toBe(0);
  expect(res.stdout).toContain("reuse=1");

  // Stopped once idle for 0.6s, and nothing is left: no lease and no reaper.
  expect(await until(() => existsSync(marker))).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("stopped\n");
  expect(await until(() => !existsSync(path.join(home, "warm", "reaper.lease")))).toBe(true);
  expect(listWarm(home)).toEqual([]);
});

test("the reaper waits for a run that still uses the service", async () => {
  const run = Bun.spawn([process.execPath, cli, "run", "--", "sleep", "1.5"], {
    cwd: repo,
    env: { ...process.env, PROCTOR_HOME: home, PROCTOR_CAS: "off", PROCTOR_SLOTS: "off", PROCTOR_SWEEP: "off", PROCTOR_JOB: "1" },
  });
  expect(await until(() => listWarm(home).some((lease) => lease.users.length > 0))).toBe(true);
  await Bun.sleep(1000);
  expect(existsSync(marker)).toBe(false);
  expect(proctor(["warm", "list"]).stdout).toContain("in use by");
  await run.exited;
  expect(await until(() => existsSync(marker))).toBe(true);
});

test("`proctor warm stop` stops an idle service now, and PROCTOR_WARM=off leaves it alone", () => {
  expect(proctor(["run", "--", "true"], { PROCTOR_WARM: "off" }).status).toBe(0);
  expect(listWarm(home)).toEqual([]);

  const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
  pkg.proctor.warm.db.idleMinutes = 60;
  writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg));
  expect(proctor(["run", "--", "true"]).status).toBe(0);
  expect(listWarm(home)).toHaveLength(1);

  const res = proctor(["warm", "stop"]);
  expect(res.stdout).toContain("/db: stopped");
  expect(readFileSync(marker, "utf8")).toBe("stopped\n");
  expect(listWarm(home)).toEqual([]);
}, 30_000);

test("a run that starts while the service stops waits for the stop, and keeps its record", async () => {
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "warm-fixture",
      proctor: { warm: { db: { env: { DB_REUSE: "1" }, stop: `sleep 1; echo stopped >> ${marker}`, idleMinutes: 10 } } },
    }),
  );
  expect(proctor(["run", "--", "true"]).status).toBe(0);
  const stop = Bun.spawn([process.execPath, cli, "warm", "stop"], {
    cwd: repo,
    env: { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", PROCTOR_JOB: "1" },
  });
  expect(await until(() => existsSync(path.join(home, "warm", readdirSync(path.join(home, "warm")).find((n) => /^[0-9a-f]{16}$/.test(n)) + ".lock")))).toBe(true);
  // Started mid-stop: it runs only once the service is stopped, then registers it again.
  const res = proctor(["run", "--", "sh", "-c", `cat ${marker}`]);
  expect(res.stdout).toContain("stopped");
  await stop.exited;
  expect(listWarm(home).map((s) => s.name)).toEqual(["db"]);
}, 30_000);

test("each registration in one process holds the service on its own", () => {
  const config = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).proctor.warm;
  const register = () => useWarm({ home, cliFile: cli, repo: "demo", worktree: repo, config, env: { ...process.env, PROCTOR_HOME: home } });
  const first = register();
  const second = register();
  expect(listWarm(home)[0]?.users).toEqual([process.pid, process.pid]);
  first.release();
  expect(listWarm(home)[0]?.users).toEqual([process.pid]);
  second.release();
});

test("a stop command that leaves a background child behind returns when the command exits", () => {
  // The child keeps the stop command's stdout; with piped output the stop would wait for it.
  const nap = "sleep 31.7";
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "warm-fixture",
      proctor: { warm: { db: { env: { DB_REUSE: "1" }, stop: `${nap} & echo stopped >> ${marker}`, idleMinutes: 10 } } },
    }),
  );
  try {
    expect(proctor(["run", "--", "true"]).status).toBe(0);
    const started = Date.now();
    const res = proctor(["warm", "stop"]);
    expect(res.stdout).toContain("/db: stopped");
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    spawnSync("pkill", ["-f", nap]);
  }
}, 30_000);
