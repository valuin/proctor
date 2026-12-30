import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { invocationOf } from "../src/invocation.ts";
import { localOnly, remoteArgvOf, remoteIsIdle, remoteReasonOf } from "../src/remote.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-remote-home-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Writes a lease that this test process holds, as another proctor run would. */
const holdLease = (file: string, data: Record<string, unknown> = {}) => {
  mkdirSync(file, { recursive: true });
  writeFileSync(path.join(file, "test"), JSON.stringify({ ...data, pid: process.pid, start: 0, nonce: "test" }));
};

test("local-only tools match the remote executable, never a shell fragment or a project's own copy", () => {
  const stays = (...argv: string[]) => localOnly(invocationOf(argv), ["zsh", "time", "swift", "vp"]);
  expect(stays("/bin/zsh", "-c", "true")).toBe(true);
  expect(stays("/usr/bin/time", "-l", "bun", "test")).toBe(true);
  expect(stays("env", "COLOR=1", "swift", "test")).toBe(true);
  expect(stays("/usr/bin/env", "-u", "CI", "--", "vp", "test")).toBe(true);
  expect(stays("sh", "-c", "zsh")).toBe(false);
  expect(stays("env", "TOOL=zsh", "bun", "test")).toBe(false);
  expect(stays("env", "-S", "zsh -c true")).toBe(false);
  expect(stays("node_modules/.bin/vp", "check")).toBe(false);
  expect(stays("bunx", "vp")).toBe(false);
  expect(stays("timebox")).toBe(false);
});

describe("remoteReasonOf", () => {
  const heavyRoot = () => path.join(home, "lane-slots", "heavy");
  const on = { PROCTOR_REMOTE: "/bin/remote", PROCTOR_REMOTE_REPOS: "web, api" };
  // `cap: null` stands for slots off.
  const reason = (env: NodeJS.ProcessEnv, cap: number | null = 1, repo = "api") =>
    remoteReasonOf({ repo, lane: "heavy", heavyRoot: heavyRoot(), cap: () => cap ?? undefined, env });
  const holdSlot = () => holdLease(path.join(heavyRoot(), "slot-0"));

  test("stays local unless a program is set and the repo is listed", () => {
    holdSlot();
    expect(reason({})).toBeUndefined();
    expect(reason({ PROCTOR_REMOTE_REPOS: "api" })).toBeUndefined();
    expect(reason(on, 1, "other")).toBeUndefined();
    expect(reason(on)).toBe("full");
  });

  test("covers every repo when PROCTOR_REMOTE_REPOS is unset", () => {
    holdSlot();
    expect(reason({ PROCTOR_REMOTE: "/bin/remote" }, 1, "other")).toBe("full");
  });

  test("goes remote when every heavy slot is held, and stays local while one is free", () => {
    expect(reason(on)).toBeUndefined();
    holdSlot();
    expect(reason(on, 2)).toBeUndefined();
    expect(reason(on, 1)).toBe("full");
  });

  test("goes remote when jobs already wait for the heavy lane", () => {
    holdLease(path.join(heavyRoot(), "queue", "w.json"), { id: "w", priority: 60_000, enqueuedAt: Date.now() });
    expect(reason(on, 4)).toBe("queued");
  });

  test("a brief job waits here even when the lane is full, unless asked or forced", () => {
    holdSlot();
    const brief = (env: NodeJS.ProcessEnv, asked = false) =>
      remoteReasonOf({ repo: "api", lane: "heavy", asked, brief: true, heavyRoot: heavyRoot(), cap: () => 1, env });
    expect(reason(on)).toBe("full");
    expect(brief(on)).toBeUndefined();
    expect(brief(on, true)).toBe("asked");
    expect(brief({ ...on, PROCTOR_REMOTE_FORCE: "1" })).toBe("forced");
  });

  test("stays local with slots off, unless forced", () => {
    holdSlot();
    expect(reason(on, null)).toBeUndefined();
    expect(reason({ ...on, PROCTOR_REMOTE_FORCE: "1" }, null)).toBe("forced");
  });

  test("--remote sends a job in any lane, but only from a listed repo", () => {
    const asked = (env: NodeJS.ProcessEnv, repo = "api") =>
      remoteReasonOf({ repo, lane: "fast", asked: true, heavyRoot: heavyRoot(), cap: () => 4, env });
    expect(asked(on)).toBe("asked");
    expect(asked(on, "other")).toBeUndefined();
    expect(asked({ PROCTOR_REMOTE_REPOS: "api" })).toBeUndefined();
    expect(remoteReasonOf({ repo: "api", lane: "fast", heavyRoot: heavyRoot(), cap: () => 4, env: { ...on, PROCTOR_REMOTE_FORCE: "1" } })).toBeUndefined();
  });

  test("PROCTOR_REMOTE_E2E sends e2e runs of the repos it names, in any lane and with slots free", () => {
    const e2e = (env: NodeJS.ProcessEnv, repo = "api", lane: "fast" | "heavy" = "fast") =>
      remoteReasonOf({ repo, lane, e2e: true, heavyRoot: heavyRoot(), cap: () => 4, env });
    expect(e2e(on)).toBeUndefined();
    expect(e2e({ ...on, PROCTOR_REMOTE_E2E: "api" })).toBe("e2e");
    expect(e2e({ ...on, PROCTOR_REMOTE_E2E: "web" })).toBeUndefined();
    expect(e2e({ ...on, PROCTOR_REMOTE_E2E: "all" }, "web", "heavy")).toBe("e2e");
    // PROCTOR_REMOTE_REPOS still bounds it.
    expect(e2e({ ...on, PROCTOR_REMOTE_E2E: "all" }, "other")).toBeUndefined();
    // A run that isn't e2e is untouched.
    expect(remoteReasonOf({ repo: "api", lane: "heavy", heavyRoot: heavyRoot(), cap: () => 4, env: { ...on, PROCTOR_REMOTE_E2E: "api" } })).toBeUndefined();
  });

  test("an idle host takes a heavy job that would run here, but not an e2e run it isn't named for", () => {
    const idle = (opts: { e2e?: boolean; brief?: boolean; lane?: "fast" | "heavy"; env?: NodeJS.ProcessEnv }, isIdle = true) =>
      remoteReasonOf({ repo: "api", lane: opts.lane ?? "heavy", e2e: opts.e2e, brief: opts.brief, heavyRoot: heavyRoot(), cap: () => 4, idle: () => isIdle, env: opts.env ?? on });
    expect(idle({})).toBe("idle");
    expect(idle({}, false)).toBeUndefined();
    expect(idle({ lane: "fast" })).toBeUndefined();
    expect(idle({ brief: true })).toBeUndefined();
    expect(idle({ e2e: true })).toBeUndefined();
    expect(idle({ e2e: true, env: { ...on, PROCTOR_REMOTE_E2E: "api" } })).toBe("e2e");
  });

  test("an e2e run goes remote when it would wait for an e2e slot, though the heavy lane has room", () => {
    const e2eRoot = path.join(home, "lane-slots", "e2e");
    const e2e = (env: NodeJS.ProcessEnv = {}, isE2e = true) =>
      remoteReasonOf({ repo: "api", lane: "heavy", e2e: isE2e, heavyRoot: heavyRoot(), e2eRoot, cap: () => 4, env: { ...on, ...env } });
    expect(e2e()).toBeUndefined();
    holdLease(path.join(e2eRoot, "slot-0"));
    expect(e2e()).toBe("full");
    expect(e2e({ PROCTOR_E2E_SLOTS: "2" })).toBeUndefined();
    expect(e2e({ PROCTOR_E2E_SLOTS: "off" })).toBeUndefined();
    expect(e2e({}, false)).toBeUndefined();
    holdLease(path.join(e2eRoot, "queue", "w.json"), { id: "w", priority: 60_000, enqueuedAt: Date.now() });
    expect(e2e({ PROCTOR_E2E_SLOTS: "2" })).toBe("queued");
  });

  test("asks the idle check only when nothing else decided", () => {
    holdSlot();
    let asked = 0;
    const r = remoteReasonOf({ repo: "api", lane: "heavy", heavyRoot: heavyRoot(), cap: () => 1, idle: () => (asked++, true), env: on });
    expect(r).toBe("full");
    expect(asked).toBe(0);
  });
});

test("remoteArgvOf names the tool by a name the remote can run", () => {
  expect(remoteArgvOf(invocationOf(["C:\\Program Files\\bun\\Bun.EXE", "test"], "win32"))).toEqual(["bun", "test"]);
  expect(remoteArgvOf(invocationOf(["D:/tools/npx.cmd", "--yes", "tsc"], "win32"))).toEqual(["npx", "--yes", "tsc"]);
  expect(remoteArgvOf(invocationOf(["/opt/tools/bin/bun", "test"], "linux"))).toEqual(["bun", "test"]);
  // Elsewhere case and extension name another file, so they stay.
  expect(remoteArgvOf(invocationOf(["/opt/x/MyTool.sh", "a"], "darwin"))).toEqual(["MyTool.sh", "a"]);
  expect(remoteArgvOf(invocationOf(["./scripts/check.sh"], "linux"))).toEqual(["./scripts/check.sh"]);
});

describe("remoteIsIdle", () => {
  test("is the command's exit status, and false when unset", () => {
    expect(remoteIsIdle(undefined)).toBe(false);
    expect(remoteIsIdle("true")).toBe(true);
    expect(remoteIsIdle("exit 1")).toBe(false);
  });
});

describe("proctor run with a remote heavy lane", () => {
  let repo: string;
  let program: string;
  let record: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-remote-repo-")));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(path.join(repo, "sub"));
    record = path.join(home, "record.json");
    program = path.join(home, "fake-remote");
    writeFileSync(
      program,
      `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ args: process.argv.slice(2), cwd: process.env.PROCTOR_REMOTE_CWD, cache: process.env.PROCTOR_REMOTE_CACHE }))' "${record}" "$@"\nexit 3\n`,
    );
    chmodSync(program, 0o755);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const proctor = (args: string[], env: Record<string, string>, cwd = path.join(repo, "sub")) =>
    spawnSync(process.execPath, [cli, "run", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PROCTOR_HOME: home,
        PROCTOR_CAS: "off",
        PROCTOR_SWEEP: "off",
        PROCTOR_JOB: "1",
        PROCTOR_REMOTE: program,
        PROCTOR_REMOTE_REPOS: path.basename(repo),
        ...env,
      },
    });

  test("remote browser jobs learn they are remote, and the remote worker budget", () => {
    const sent = (env: Record<string, string>) => {
      proctor(["--remote", "--", "bun", "scripts/run-e2e.ts"], env);
      return JSON.parse(readFileSync(record, "utf8")).args.slice(2);
    };
    expect(sent({ PROCTOR_REMOTE_CORES: "4" })).toEqual(["env", "PROCTOR_REMOTE_JOB=1", "PROCTOR_WORKERS=4", "bun", "scripts/run-e2e.ts"]);
    expect(sent({ PROCTOR_REMOTE_CORES: "" })).toEqual(["env", "PROCTOR_REMOTE_JOB=1", "bun", "scripts/run-e2e.ts"]);
  });

  test("hands the job to the program from the same folder, and logs its exit", () => {
    const res = proctor(["--lane", "heavy", "--", "bun", "test", "a.test.ts"], {
      PROCTOR_REMOTE_FORCE: "1",
      PROCTOR_REMOTE_CORES: "4",
    });
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("heavy lane forced: running on fake-remote");
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
      args: [repo, "--", "bun", "test", "--parallel=4", "a.test.ts"],
      cwd: "sub",
      cache: path.join(home, "remote"),
    });
    const lines = readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n");
    const line = JSON.parse(lines.at(-1) ?? "{}");
    expect(line).toMatchObject({ remote: "forced", lane: "heavy", exit: 3, waitMs: 0, repo: path.basename(repo) });
  });

  test("a signal stops the remote job and the run is still logged with it", async () => {
    // Stands in for remote-git: it stops on SIGTERM by raising it again.
    const slow = path.join(home, "slow-remote");
    writeFileSync(slow, "#!/bin/sh\ntrap 'trap - TERM; kill -TERM $$' TERM\necho started\nwhile :; do sleep 0.05; done\n");
    chmodSync(slow, 0o755);
    const child = spawn(process.execPath, [cli, "run", "--lane", "heavy", "--", "sh", "-c", "true"], {
      cwd: path.join(repo, "sub"),
      env: { ...process.env, PROCTOR_HOME: home, PROCTOR_CAS: "off", PROCTOR_SWEEP: "off", PROCTOR_JOB: "1", PROCTOR_REMOTE: slow, PROCTOR_REMOTE_REPOS: path.basename(repo), PROCTOR_REMOTE_FORCE: "1" },
    });
    const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    await new Promise<void>((resolve) => child.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("started") && resolve()));
    child.kill("SIGTERM");
    expect(await exited).toBe(143);
    const line = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}");
    expect(line).toMatchObject({ remote: "forced", signal: "SIGTERM" });
  });

  test("a tool the shim names by its path here goes to the remote by name", () => {
    const res = proctor(["--lane", "heavy", "--", "/opt/tools/bin/bun", "test", "a.test.ts"], { PROCTOR_REMOTE_FORCE: "1" });
    expect(res.status).toBe(3);
    expect(JSON.parse(readFileSync(record, "utf8")).args).toEqual([repo, "--", "bun", "test", "a.test.ts"]);
    proctor(["--remote", "--", "./scripts/check.sh"], {});
    expect(JSON.parse(readFileSync(record, "utf8")).args).toEqual([repo, "--", "./scripts/check.sh"]);
  });

  test("a test script that is just bun test goes as bun test, so it gets the remote's workers", () => {
    writeFileSync(
      path.join(repo, "sub", "package.json"),
      JSON.stringify({
        scripts: {
          test: "bun test --pass-with-no-tests",
          "test:env": "CI=1 bun test",
          "test:hooked": "bun test",
          "pretest:hooked": "echo setup",
          "test:other": "vitest run",
        },
      }),
    );
    const sent = (...script: string[]) => {
      expect(proctor(["--remote", "--", "/opt/tools/bin/bun", "run", ...script], { PROCTOR_REMOTE_CORES: "4" }).status).toBe(3);
      return JSON.parse(readFileSync(record, "utf8")).args.slice(2);
    };
    expect(sent("test", "--timeout", "9000")).toEqual(["bun", "test", "--parallel=4", "--pass-with-no-tests", "--timeout", "9000"]);
    expect(sent("test:env")).toEqual(["bun", "run", "test:env"]);
    expect(sent("test:hooked")).toEqual(["bun", "run", "test:hooked"]);
    expect(sent("test:other")).toEqual(["bun", "run", "test:other"]);
  });

  test("a bun test that names a test file or two runs here even with the heavy lane full", () => {
    writeFileSync(path.join(repo, "sub", "a.test.ts"), 'import { test } from "bun:test";\ntest("here", () => {});\n');
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    const env = { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: "2", PROCTOR_CAS: "on", PROCTOR_JOB: "" };
    const named = proctor(["--", "bun", "test", "a.test.ts"], env);
    expect(named.status).toBe(0);
    expect(named.stderr).not.toContain("running on");
    expect(existsSync(record)).toBe(false);

    const whole = proctor(["--", "bun", "run", "build"], env);
    expect(whole.status).toBe(3);
    expect(whole.stderr).toContain("heavy lane full: running on fake-remote");
  });

  test("uses a free fast slot only when local history wins, and can observe without switching", () => {
    const log = path.join(home, "runs.jsonl");
    const local = { repo: path.basename(repo), worktree: repo, cwd: path.join(repo, "sub"), cmd: "echo here", ms: 400, exit: 0 };
    const seed = (remoteMs: number) => {
      const rows = [local, { ...local, remote: "full", ms: remoteMs, prepareMs: 100 }];
      writeFileSync(log, rows.map((r) => JSON.stringify(r) + "\n").join("").repeat(5));
      writeFileSync(path.join(home, "cmd-medians.json"), "{}");
    };
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    const env = { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: "1" };
    const args = ["--", "echo", "here"];
    const last = () => JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    seed(5000);
    expect(proctor(args, { ...env, PROCTOR_ROUTING: "shadow" }).status).toBe(3);
    expect(last()).toMatchObject({ remote: "full", routing: { mode: "shadow", localMs: 400, remoteMs: 5100, pick: "fast" } });
    expect(proctor(args, env).stdout.trim()).toBe("here");
    expect(last()).toMatchObject({ lane: "heavy", admittedLane: "fast", routing: { mode: "on", pick: "fast" } });
    for (const flags of [["--lane", "heavy"], ["--tier", "gate"], ["--remote"]]) {
      expect(proctor([...flags, ...args], env).status).toBe(3);
      expect(last().routing).toBeUndefined();
    }
    expect(proctor(args, { ...env, PROCTOR_REMOTE_FORCE: "1" }).status).toBe(3);
    expect(proctor(args, { ...env, PROCTOR_ROUTING: "off" }).status).toBe(3);
    seed(30);
    expect(proctor(args, env).status).toBe(3);
    expect(last().routing.pick).toBe("remote");
    seed(5000);
    holdLease(path.join(home, "lane-slots", "fast", "slot-0"));
    expect(proctor(args, env).status).toBe(3);
    expect(last().routing).toMatchObject({ localLane: "fast", pick: "remote" });
    expect(last().routing.localWaitMs).toBeUndefined();
    const marker = path.join(home, "active", "holder.json");
    const holder = { lane: "fast", role: "fg", tier: "inner", arm: "none", cmd: "other", at: new Date().toISOString() };
    holdLease(marker, { ...holder, expectedMs: 3500 });
    expect(proctor(args, { ...env, PROCTOR_ROUTING: "shadow" }).status).toBe(3);
    expect(last().routing.pick).toBe("fast");
    expect(last().routing.localWaitMs).toBeGreaterThan(0);
    holdLease(marker, { ...holder, expectedMs: 20_000 });
    expect(proctor(args, env).status).toBe(3);
    expect(last().routing.pick).toBe("remote");
    holdLease(marker, { ...holder, expectedMs: 1, at: new Date(0).toISOString() });
    expect(proctor(args, env).status).toBe(3);
    expect(last().routing.localWaitMs).toBeUndefined();
  });

  test("short local history can use an idle fast slot while the remote median is still unknown", () => {
    const log = path.join(home, "runs.jsonl");
    const local = { repo: path.basename(repo), worktree: repo, cwd: path.join(repo, "sub"), cmd: "echo here", ms: 400, exit: 0 };
    writeFileSync(log, (JSON.stringify(local) + "\n").repeat(3));
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    const env = { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: "1" };
    const args = ["--", "echo", "here"];
    const last = () => JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    expect(proctor(args, { ...env, PROCTOR_ROUTING: "shadow" }).status).toBe(3);
    expect(last()).toMatchObject({ remote: "full", routing: { mode: "shadow", pick: "fast", localWaitMs: 0 } });
    expect(last().routing.remoteMs).toBeUndefined();
    expect(proctor(args, env).stdout.trim()).toBe("here");
    expect(last()).toMatchObject({ admittedLane: "fast", routing: { pick: "fast", localMs: 400 } });
    expect(proctor(args, { ...env, PROCTOR_ROUTING: "off" }).status).toBe(3);
    expect(proctor(["--tier", "gate", ...args], env).status).toBe(3);
    expect(proctor(["--lane", "heavy", ...args], env).status).toBe(3);
    holdLease(path.join(home, "lane-slots", "fast", "slot-0"));
    expect(proctor(args, env).status).toBe(3);
    expect(last().routing).toBeUndefined();
  });

  test("a configured local executable skips even a forced adapter and runtime probe, except on explicit request", () => {
    const args = ["--", "/bin/echo", "here"];
    const env = { PROCTOR_REMOTE_LOCAL: "other, echo", PROCTOR_REMOTE_FORCE: "1" };
    expect(proctor(args, env).stdout.trim()).toBe("here");
    expect(existsSync(record)).toBe(false);
    const row = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim());
    expect(row).toMatchObject({ localOnly: true, exit: 0 });
    expect(proctor(["--remote", ...args], env).status).toBe(3);
    expect(existsSync(record)).toBe(true);
  });

  test("a known release still predicts a vacancy beside a holder with no estimate", () => {
    const log = path.join(home, "runs.jsonl");
    const local = { repo: path.basename(repo), worktree: repo, cwd: path.join(repo, "sub"), cmd: "echo here", ms: 400, exit: 0 };
    writeFileSync(log, [local, { ...local, remote: "full", ms: 10_000 }].map((r) => JSON.stringify(r) + "\n").join("").repeat(3));
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    const holder = { lane: "fast", role: "fg", tier: "inner", arm: "none", cmd: "other", at: new Date().toISOString() };
    for (const n of [0, 1]) {
      holdLease(path.join(home, "lane-slots", "fast", "slot-" + n));
      holdLease(path.join(home, "active", n + ".json"), n ? { ...holder, expectedMs: 5000 } : holder);
    }
    const predict = (slots: string) => {
      proctor(["--", "echo", "here"], { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: slots, PROCTOR_ROUTING: "shadow" });
      return JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!).routing;
    };
    expect(predict("2").pick).toBe("fast");
    expect(predict("1").localWaitMs).toBeUndefined();
  });

  test("older whole-command timings cannot bypass a package lane or per-file selection", () => {
    const cwd = path.join(repo, "sub");
    const log = path.join(home, "runs.jsonl");
    const env = { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: "1" };
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    const rows = ["bun run test", "bun test"].flatMap((cmd) => {
      const local = { repo: path.basename(repo), worktree: repo, cwd, cmd, ms: 400, exit: 0 };
      return [local, { ...local, remote: "full", ms: 10000 }];
    });
    writeFileSync(log, rows.map((r) => JSON.stringify(r) + "\n").join("").repeat(4));
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun test" }, proctor: { lanes: { test: "heavy" } } }));
    expect(proctor(["--", "bun", "run", "test"], env).status).toBe(3);
    expect(proctor(["--", "bun", "test"], { ...env, PROCTOR_CAS: "on" }).status).toBe(3);
    for (const row of readFileSync(log, "utf8").trim().split("\n").slice(-2)) {
      expect(JSON.parse(row).routing).toBeUndefined();
    }
  });

  test("--remote sends a fast job too, and refuses rather than run here when it can't", () => {
    const sent = proctor(["--remote", "--", "sh", "-c", "echo here"], {});
    expect(sent.status).toBe(3);
    expect(sent.stdout).not.toContain("here");
    expect(sent.stderr).toContain("--remote: running on fake-remote");
    expect(JSON.parse(readFileSync(record, "utf8")).args).toEqual([repo, "--", "sh", "-c", "echo here"]);

    const refused = proctor(["--remote", "--", "sh", "-c", "echo here"], { PROCTOR_REMOTE_REPOS: "other" });
    expect(refused.status).toBe(2);
    expect(refused.stdout).not.toContain("here");
    expect(refused.stderr).toContain(`${path.basename(repo)} in PROCTOR_REMOTE_REPOS when that is set`);
  });

  test("an SSH disconnect backs off without replaying the interrupted job", () => {
    const adapter = path.join(home, "disconnected");
    writeFileSync(adapter, "#!/bin/sh\nexit 255\n", { mode: 0o755 });
    const run = () => proctor(["--lane", "heavy", "--", "sh", "-c", "echo here"], { PROCTOR_REMOTE: adapter, PROCTOR_REMOTE_FORCE: "1" });
    const first = run();
    expect(first.status).toBe(255);
    expect(first.stdout).not.toContain("here");
    expect(run().stdout).toContain("here");
  });

  test("an unavailable tool backs off only its own command and directory, even with a shared adapter", () => {
    const adapter = path.join(home, "pool");
    const report = { stage: "sync", reason: "nobin", connectMs: 1, snapshotMs: 1, startupMs: 3, retries: [], slotWaitMs: 0, worktreeWaitMs: 0 };
    writeFileSync(adapter, `#!/bin/sh
mkdir -p "$PROCTOR_REMOTE_CACHE"
if [ ! -f "${record}" ]; then
  touch "${record}"
  echo '${JSON.stringify(report)}' > "$PROCTOR_REMOTE_REPORT"
  exit 75
fi
echo remote
`, { mode: 0o755 });
    const env = { PROCTOR_REMOTE: adapter, PROCTOR_REMOTE_FORCE: "1", PROCTOR_REMOTE_REPOS: "" };
    const args = ["--lane", "heavy", "--", "echo", "local"];
    expect(proctor(args, env).stdout.trim()).toBe("local");
    expect(proctor(args, env).stdout.trim()).toBe("local");
    expect(proctor([...args, "another"], env).stdout.trim()).toBe("remote");
    expect(proctor(args, env, repo).stdout.trim()).toBe("remote");
    const other = path.join(home, "other");
    execFileSync("git", ["init", "-q", other]);
    expect(proctor(args, env, other).stdout.trim()).toBe("remote");
    expect(proctor(["--remote", ...args], env).stdout.trim()).toBe("remote");
  });

  test("a proven missing executable also suppresses new arguments in that directory only", () => {
    const report = { stage: "sync", reason: "nobin", missingExecutable: true, connectMs: 0, snapshotMs: 1, startupMs: 2, retries: [], slotWaitMs: 0, worktreeWaitMs: 0 };
    writeFileSync(program, `#!/bin/sh
mkdir -p "$PROCTOR_REMOTE_CACHE"
if [ ! -f "${record}" ]; then
  touch "${record}"
  echo '${JSON.stringify(report)}' > "$PROCTOR_REMOTE_REPORT"
  exit 75
fi
echo remote
`);
    const env = { PROCTOR_REMOTE_FORCE: "1" };
    expect(proctor(["--", "echo", "one"], env).stdout.trim()).toBe("one");
    expect(proctor(["--", "echo", "two"], env).stdout.trim()).toBe("two");
    const last = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
    expect(last).toMatchObject({ remoteCooldown: true, cooldownScope: "executable" });
    expect(proctor(["--", "printf", "two"], env).stdout.trim()).toBe("remote");
    expect(proctor(["--", "echo", "two"], env, repo).stdout.trim()).toBe("remote");
    expect(proctor(["--", "echo", "two"], { ...env, PROCTOR_REMOTE_HOST: "other" }).stdout.trim()).toBe("remote");
    expect(proctor(["--remote", "--", "echo", "two"], env).stdout.trim()).toBe("remote");
  });

  test("a job the program could not start runs here, unless it was sent with --remote", () => {
    const unstarted = path.join(home, "unstarted");
    writeFileSync(unstarted, "#!/bin/sh\necho 'box does not answer' >&2\nexit 75\n");
    chmodSync(unstarted, 0o755);
    const sent = proctor(["--lane", "heavy", "--", "sh", "-c", "echo here"], { PROCTOR_REMOTE: unstarted, PROCTOR_REMOTE_FORCE: "1" });
    expect(sent.status).toBe(0);
    expect(sent.stdout).toContain("here");
    expect(sent.stderr).toContain("unstarted could not start it, so it runs here");
    const lines = readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.at(-2)).toMatchObject({ remote: "forced", exit: 75, fallback: "local" });
    expect(lines.at(-1)).toMatchObject({ exit: 0 });
    expect(lines.at(-1).remote).toBeUndefined();
    expect(lines.at(-2).runId).toMatch(/^[a-f0-9]{32}$/);
    expect(lines.at(-1).runId).toBe(lines.at(-2).runId);
    expect(lines.at(-1).attemptId).not.toBe(lines.at(-2).attemptId);
    expect(lines.at(-1).proctor.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(lines.at(-2).remoteReport).toBeUndefined();

    const next = proctor(["--lane", "heavy", "--", "sh", "-c", "echo next"], { PROCTOR_REMOTE: unstarted, PROCTOR_REMOTE_FORCE: "1" });
    expect(next.stdout).toContain("next");
    expect(next.stderr).not.toContain("running on");
    const cooldown = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
    expect(cooldown.remoteCooldown).toBe(true);
    expect(cooldown.runId).not.toBe(lines.at(-1).runId);
    const asked = proctor(["--remote", "--", "sh", "-c", "echo here"], { PROCTOR_REMOTE: unstarted });
    expect(asked.status).toBe(75);
    expect(asked.stdout).not.toContain("here");
  });

  test("a fast job, or a free heavy lane, runs here", () => {
    const fast = proctor(["--lane", "fast", "--", "sh", "-c", "echo here"], { PROCTOR_REMOTE_FORCE: "1" });
    expect(fast.status).toBe(0);
    expect(fast.stdout).toContain("here");
    const free = proctor(["--lane", "heavy", "--", "sh", "-c", "echo here"], { PROCTOR_SLOTS: "4" });
    expect(free.status).toBe(0);
    expect(free.stdout).toContain("here");
    expect(free.stderr).not.toContain("running on");
  });
});

describe("proctor-cas verdicts from remote runs", () => {
  let repo: string;
  let calls: string;
  let runtime: string;
  let exitCode: string;
  let program: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-remote-cas-")));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(path.join(repo, "sub"));
    writeFileSync(path.join(repo, "sub", "a.test.ts"), 'import { test } from "bun:test";\ntest("local", () => {});\n');
    calls = path.join(home, "calls");
    runtime = path.join(home, "runtime");
    exitCode = path.join(home, "exit");
    program = path.join(home, "fake-remote");
    // Answers --runtime from a file, so a test can change the remote's runtime without touching the env.
    writeFileSync(
      program,
      `#!/bin/sh
if [ "$1" = --runtime ]; then echo "probe $4" >> "${calls}"; exec cat "${runtime}"; fi
echo run >> "${calls}"
echo "remote out"
echo "remote err" >&2
exit $(cat "${exitCode}")
`,
    );
    chmodSync(program, 0o755);
    writeFileSync(runtime, "box Linux x86_64 1.3.4\n");
    writeFileSync(exitCode, "0");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const proctor = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cli, "run", ...args], {
      cwd: path.join(repo, "sub"),
      encoding: "utf8",
      env: {
        ...process.env,
        PROCTOR_HOME: home,
        PROCTOR_CAS: "on",
        PROCTOR_CAS_VERIFY: "0",
        PROCTOR_RTS: "off",
        PROCTOR_SWEEP: "off",
        PROCTOR_JOB: "1",
        PROCTOR_REMOTE: program,
        PROCTOR_REMOTE_REPOS: path.basename(repo),
        ...env,
      },
    });
  const remote = (...extra: string[]) => proctor(["--remote", ...extra, "--", "bun", "test", "a.test.ts"]);
  const callLog = () => readFileSync(calls, "utf8").trim().split("\n");
  const lastRun = () => JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}");

  test("an exact local verdict wins over a faster remote timing only for automatic overflow", () => {
    const args = ["--", "bun", "test"];
    const env = { PROCTOR_SLOTS: "1", PROCTOR_FAST_SLOTS: "1" };
    expect(proctor(args, env).status).toBe(0);
    const local = { ...lastRun(), ms: 400 };
    const rows = [local, { ...local, remote: "full", ms: 100 }];
    writeFileSync(path.join(home, "runs.jsonl"), rows.map((r) => JSON.stringify(r) + "\n").join("").repeat(4));
    holdLease(path.join(home, "lane-slots", "heavy", "slot-0"));
    expect(proctor(args, env).status).toBe(0);
    expect(lastRun()).toMatchObject({ routing: { pick: "cache" }, cas: "hit", casKey: local.casKey });
    expect(lastRun().remote).toBeUndefined();
    expect(proctor(["--remote", ...args], env).status).toBe(0);
    expect(lastRun()).toMatchObject({ remote: "asked", cas: "miss" });
    expect(callLog().filter((line) => line === "run")).toHaveLength(1);
  });

  test("a remote pass replays for the next identical remote run without shipping it", () => {
    const first = remote();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("remote out");
    expect(first.stderr).toContain("remote err");
    const ran = lastRun();
    expect(ran).toMatchObject({ remote: "asked", cas: "miss", exit: 0 });
    expect(readFileSync(ran.logPath, "utf8")).toContain("remote out");

    const again = remote();
    expect(again.status).toBe(0);
    expect(again.stdout).toBe("remote out\n");
    expect(again.stderr).toContain("remote err");
    expect(again.stderr).toContain("[proctor-cas] hit");
    expect(again.stderr).not.toContain("running on");
    expect(lastRun()).toMatchObject({ remote: "asked", cas: "hit", casKey: ran.casKey, exit: 0 });
    expect(callLog()).toEqual(["probe bun", "run", "probe bun"]);
  });

  test("the runtime is asked for the tool's name when the shim gave its path here", () => {
    expect(proctor(["--remote", "--", "/opt/tools/bin/bun", "test", "a.test.ts"]).status).toBe(0);
    expect(callLog()).toEqual(["probe bun", "run"]);
  });

  test("a remote pass never replays here, or on a remote that reports another runtime", () => {
    expect(remote().status).toBe(0);

    const here = proctor(["--lane", "fast", "--", "bun", "test", "a.test.ts"]);
    expect(here.status).toBe(0);
    expect(here.stdout).not.toContain("remote out");
    expect(here.stderr).not.toContain("[proctor-cas] hit");
    expect(lastRun()).toMatchObject({ cas: "miss" });
    expect(lastRun().remote).toBeUndefined();

    // A local pass doesn't replay remotely either.
    expect(remote().stdout).toBe("remote out\n");
    expect(lastRun()).toMatchObject({ remote: "asked", cas: "hit" });

    writeFileSync(runtime, "box Linux x86_64 1.3.5\n");
    const upgraded = remote();
    expect(upgraded.stderr).not.toContain("[proctor-cas] hit");
    expect(lastRun()).toMatchObject({ remote: "asked", cas: "miss" });
    expect(callLog().filter((c) => c === "run")).toHaveLength(2);
  });

  test("a failing run, an unanswered --runtime, --no-cas and a merge-gate run store nothing", () => {
    writeFileSync(exitCode, "3");
    expect(remote().status).toBe(3);
    expect(remote().status).toBe(3);
    expect(lastRun()).toMatchObject({ cas: "miss", exit: 3 });

    writeFileSync(exitCode, "0");
    rmSync(runtime);
    const unanswered = remote();
    expect(unanswered.status).toBe(0);
    expect(unanswered.stderr).toContain("fake-remote --runtime gave no answer");
    expect(lastRun()).toMatchObject({ cas: "bypass" });

    writeFileSync(calls, "");
    expect(remote("--no-cas").status).toBe(0);
    expect(remote("--tier", "gate").status).toBe(0);
    expect(callLog()).toEqual(["run", "run"]);
  });
});
