import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { invocationOf } from "../src/invocation.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  appendPlaywrightArgs,
  applyE2eFailFast,
  discoverPlaywrightSpecs,
  expandPlaywrightCommand,
  failedSpecsFromLog,
  packLptShards,
  planHybridShards,
  saveE2eManifest,
  selectE2eSpecs,
  type E2eTraceManifest,
} from "../src/playwright.ts";
import { runRows } from "../src/runs.ts";
import { countHeldSlots } from "../src/slots.js";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");

let home: string;
let repo: string;

const envFor = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, PROCTOR_HOME: home, PROCTOR_SWEEP: "off", ...extra };
  for (const name of Object.keys(env)) {
    if (name.startsWith("PROCTOR_") && !(name in extra) && name !== "PROCTOR_HOME" && name !== "PROCTOR_SWEEP") delete env[name];
  }
  return env;
};

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "proctor-pw-home-"));
  repo = mkdtempSync(path.join(tmpdir(), "proctor-pw-repo-"));
  mkdirSync(path.join(repo, "e2e"), { recursive: true });
  mkdirSync(path.join(repo, "src", "routes"), { recursive: true });
  mkdirSync(path.join(repo, "docs"), { recursive: true });
  mkdirSync(path.join(repo, "bin"), { recursive: true });

  // Fake playwright binary that prints its received argv so we verify exact flags & ordering!
  const fakePw = path.join(repo, "bin", "playwright");
  writeFileSync(
    fakePw,
    `#!/bin/sh
echo "FAKE_PW_ARGS:$*"
if [ "$FAKE_PW_FAIL" = "1" ]; then
  echo "  1) [chromium] › e2e/checkout.e2e.ts:12:3 › checkout fails"
  echo "  ✘  1 [chromium] › e2e/checkout.e2e.ts:12:3 › checkout fails"
  exit 1
fi
exit 0
`,
  );
  chmodSync(fakePw, 0o755);

  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "demo-pw", type: "module", scripts: { e2e: "playwright test" } }),
  );
  writeFileSync(path.join(repo, "e2e", "auth.e2e.ts"), "// auth spec\n");
  writeFileSync(path.join(repo, "e2e", "checkout.e2e.ts"), "// checkout spec\n");
  writeFileSync(path.join(repo, "e2e", "studio.e2e.ts"), "// studio spec\n");
  writeFileSync(path.join(repo, "src", "routes", "studio.tsx"), "export const studio = 1;\n");
  writeFileSync(path.join(repo, "src", "routes", "checkout.tsx"), "export const checkout = 1;\n");
  writeFileSync(path.join(repo, "docs", "notes.md"), "# notes\n");

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("Playwright expansion, fail-first, and --max-failures", () => {
  test("expands direct playwright test and bun run e2e scripts while detecting user overrides", () => {
    const direct = expandPlaywrightCommand({ inv: invocationOf(["playwright", "test", "--workers=4"]), cwd: repo });
    expect(direct?.hasMaxFailures).toBe(false);
    expect(direct?.hasShard).toBe(false);
    expect(direct?.explicitSpecs).toEqual([]);

    const script = expandPlaywrightCommand({ inv: invocationOf(["bun", "run", "e2e", "--shard=1/2", "e2e/auth.e2e.ts"]), cwd: repo });
    expect(script?.hasShard).toBe(true);
    expect(script?.explicitSpecs).toEqual(["e2e/auth.e2e.ts"]);

    const listed = expandPlaywrightCommand({ inv: invocationOf(["bunx", "playwright", "test", "--list"]), cwd: repo });
    expect(listed?.isInteractiveOrList).toBe(true);
  });

  test("extracts failing specs from log and orders them first while keeping all remaining specs", () => {
    const specs = discoverPlaywrightSpecs(repo);
    expect(specs).toEqual(["e2e/auth.e2e.ts", "e2e/checkout.e2e.ts", "e2e/studio.e2e.ts"]);

    const logPath = path.join(home, "last.log");
    writeFileSync(logPath, "  ✘  1 [chromium] › e2e/checkout.e2e.ts:12:3 › checkout fails\n");
    expect(failedSpecsFromLog("  ✘  1 [chromium] › e2e/checkout.e2e.ts:12:3 › checkout fails\n", repo)).toEqual([
      "e2e/checkout.e2e.ts",
    ]);
    // Also resolves testDir-relative Playwright list-reporter paths (without the `e2e/` prefix).
    expect(failedSpecsFromLog("  ✘  1 checkout.e2e.ts:12:3 › checkout fails\n", repo)).toEqual([
      "e2e/checkout.e2e.ts",
    ]);

    const logFile = path.join(home, "runs.jsonl");
    writeFileSync(
      logFile,
      `${JSON.stringify({ at: "2026-12-16T01:00:00Z", worktree: repo, cmd: "playwright test", exit: 1, ms: 5000, logPath })}\n`,
    );

    const expanded = expandPlaywrightCommand({ inv: invocationOf(["playwright", "test"]), cwd: repo })!;
    const plan = applyE2eFailFast({ expanded, explicitGate: false, logFile, worktree: repo, env: envFor() });
    expect(plan.extraArgs).toEqual(["--max-failures=2"]);
    expect(plan.prioritized).toEqual(["e2e/checkout.e2e.ts"]);
    expect(plan.orderedSpecs).toEqual(["e2e/checkout.e2e.ts", "e2e/auth.e2e.ts", "e2e/studio.e2e.ts"]);

    // Merge-gate (`explicitGate: true`) never injects --max-failures, while still preserving fail-first ordering.
    const gatePlan = applyE2eFailFast({ expanded, explicitGate: true, logFile, worktree: repo, env: envFor() });
    expect(gatePlan.extraArgs).toEqual([]);
    expect(gatePlan.orderedSpecs).toEqual(["e2e/checkout.e2e.ts", "e2e/auth.e2e.ts", "e2e/studio.e2e.ts"]);
  });

  test("CLI run injects --max-failures, records failure log, and runs failing spec first on retry", () => {
    const pathWithFake = `${path.join(repo, "bin")}:${process.env.PATH ?? ""}`;
    // Run 1: fails on e2e/checkout.e2e.ts
    const first = spawnSync("node", [cli, "run", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake, FAKE_PW_FAIL: "1" },
    });
    expect(first.status).toBe(1);
    expect(first.stdout).toContain("--max-failures=2");

    // Run 2: retries with e2e/checkout.e2e.ts in Phase 1, then runs remaining specs in Phase 2 when Phase 1 passes!
    const second = spawnSync("node", [cli, "run", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake },
    });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("FAKE_PW_ARGS:test --max-failures=2 e2e/checkout.e2e.ts");
    expect(second.stdout).toContain("FAKE_PW_ARGS:test --max-failures=2 e2e/auth.e2e.ts e2e/studio.e2e.ts");
    expect(second.stdout.indexOf("e2e/checkout.e2e.ts")).toBeLessThan(second.stdout.indexOf("e2e/auth.e2e.ts"));
    expect(second.stderr).toContain("fail-first=e2e/checkout.e2e.ts");

    // Explicit --tier gate never injects --max-failures!
    const gate = spawnSync("node", [cli, "run", "--tier", "gate", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake },
    });
    expect(gate.status).toBe(0);
    expect(gate.stdout).not.toContain("--max-failures");
  });

  test("npm run and npm exec get the added flags after --, so npm passes them on", () => {
    const shard = ["--shard=1/2"];
    expect(appendPlaywrightArgs(invocationOf(["npm", "exec", "playwright", "test"]), shard)).toEqual(["npm", "exec", "playwright", "test", "--", "--shard=1/2"]);
    expect(appendPlaywrightArgs(invocationOf(["npm", "x", "playwright", "test"]), shard)).toEqual(["npm", "x", "playwright", "test", "--", "--shard=1/2"]);
    expect(appendPlaywrightArgs(invocationOf(["npm", "run", "e2e"]), shard)).toEqual(["npm", "run", "e2e", "--", "--shard=1/2"]);
    expect(appendPlaywrightArgs(invocationOf(["npm", "exec", "--", "playwright", "test"]), shard)).toEqual(["npm", "exec", "--", "playwright", "test", "--shard=1/2"]);
    expect(appendPlaywrightArgs(invocationOf(["pnpm", "exec", "playwright", "test"]), shard)).toEqual(["pnpm", "exec", "playwright", "test", "--shard=1/2"]);
  });

  test("a remote run after a failure gets every spec, since only a local run has a second phase", () => {
    const pathWithFake = `${path.join(repo, "bin")}:${process.env.PATH ?? ""}`;
    const first = spawnSync("node", [cli, "run", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake, FAKE_PW_FAIL: "1" },
    });
    expect(first.status).toBe(1);

    const record = path.join(home, "record.json");
    const program = path.join(home, "fake-remote");
    writeFileSync(program, `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${record}" "$@"\n`);
    chmodSync(program, 0o755);
    for (const argv of [["playwright", "test"], ["npx", "--yes", "playwright", "test"]]) {
      const remote = spawnSync("node", [cli, "run", "--", ...argv], {
        cwd: repo,
        encoding: "utf8",
        env: { ...envFor({ PROCTOR_REMOTE: program, PROCTOR_REMOTE_FORCE: "1" }), PATH: pathWithFake },
      });
      expect(remote.status).toBe(0);
      const args: string[] = JSON.parse(readFileSync(record, "utf8"));
      expect(args.slice(args.indexOf("--") + 1)).toEqual(["env", "PROCTOR_REMOTE_JOB=1", ...argv, "--max-failures=2"]);
    }
  });
});

describe("Playwright E2E-RTS bundle/source selection", () => {
  const manifest: E2eTraceManifest = {
    v: 1,
    specs: {
      "e2e/studio.e2e.ts": { files: ["src/routes/studio.tsx", "src/features/studio/**"], chunks: ["konfigurasi.js"], durationMs: 2800 },
      "e2e/checkout.e2e.ts": { files: ["src/routes/checkout.tsx"], chunks: ["checkout.js"], durationMs: 4200 },
      "e2e/auth.e2e.ts": { files: ["src/routes/login.tsx"], chunks: ["masuk.js"], durationMs: 2100 },
    },
  };

  test("skips docs-only edits, narrows isolated route edits, and falls back to full on unmapped or core files", () => {
    expect(selectE2eSpecs({ changed: ["docs/notes.md", "README.md"], manifest, explicitGate: false }).kind).toBe("skip");

    const subset = selectE2eSpecs({ changed: ["src/routes/studio.tsx"], manifest, explicitGate: false });
    expect(subset).toEqual({
      kind: "subset",
      specs: ["e2e/studio.e2e.ts"],
      totalSpecs: 3,
      skipped: 2,
      changed: ["src/routes/studio.tsx"],
    });

    // Core config file forces full run
    expect(selectE2eSpecs({ changed: ["package.json", "src/routes/studio.tsx"], manifest, explicitGate: false }).kind).toBe("full");

    // Unmapped shared module forces full run (100% sound)
    expect(selectE2eSpecs({ changed: ["src/shared/theme.ts"], manifest, explicitGate: false }).kind).toBe("full");

    // Merge-gate tier always runs full suite
    expect(selectE2eSpecs({ changed: ["src/routes/studio.tsx"], manifest, explicitGate: true }).kind).toBe("full");
  });

  test("CLI uses saved E2E manifest to skip docs edits and narrow route edits", () => {
    const repoName = path.basename(repo);
    saveE2eManifest(home, repoName, manifest);
    const pathWithFake = `${path.join(repo, "bin")}:${process.env.PATH ?? ""}`;

    // Edit only docs/notes.md -> skips E2E in 0 ms!
    writeFileSync(path.join(repo, "docs", "notes.md"), "# updated docs\n");
    const docsRun = spawnSync("node", [cli, "run", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake },
    });
    expect(docsRun.status).toBe(0);
    expect(docsRun.stderr).toContain("[proctor-e2e] skipped");
    expect(docsRun.stdout).toBe("");

    // Edit src/routes/studio.tsx -> runs only e2e/studio.e2e.ts!
    writeFileSync(path.join(repo, "src", "routes", "studio.tsx"), "export const studio = 2;\n");
    const routeRun = spawnSync("node", [cli, "run", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor(), PATH: pathWithFake },
    });
    expect(routeRun.status).toBe(0);
    expect(routeRun.stderr).toContain("rts selected 1/3 specs (2 skipped)");
    expect(routeRun.stdout).toContain("e2e/studio.e2e.ts");
    expect(routeRun.stdout).not.toContain("e2e/checkout.e2e.ts");
  });
});

describe("Hybrid local + remote Playwright LPT sharding", () => {
  test("packLptShards balances slowest specs across bins and planHybridShards splits local + remote", () => {
    const bins = packLptShards(
      [
        { spec: "a.e2e.ts", durationMs: 1000 },
        { spec: "b.e2e.ts", durationMs: 9000 },
        { spec: "c.e2e.ts", durationMs: 8000 },
        { spec: "d.e2e.ts", durationMs: 2000 },
      ],
      2,
    );
    // 9000 + 1000 = 10000 and 8000 + 2000 = 10000!
    expect(bins).toEqual([
      ["b.e2e.ts", "a.e2e.ts"],
      ["c.e2e.ts", "d.e2e.ts"],
    ]);

    expect(planHybridShards({ localCores: 14, remoteCores: 4 })).toEqual({
      totalShards: 2,
      localShards: [1],
      remoteShards: [2],
    });
    expect(planHybridShards({ localCores: 8, remoteCores: 8 })).toEqual({
      totalShards: 2,
      localShards: [1],
      remoteShards: [2],
    });
    expect(planHybridShards({ localCores: 4, remoteCores: 12 })).toEqual({
      totalShards: 3,
      localShards: [1],
      remoteShards: [2, 3],
    });
  });

  test("CLI --hybrid runs local and remote shards in parallel and falls back locally on exit 75", () => {
    const pathWithFake = `${path.join(repo, "bin")}:${process.env.PATH ?? ""}`;
    const fakeRemote = path.join(repo, "bin", "fake-remote");
    writeFileSync(
      fakeRemote,
      `#!/bin/sh
if [ "$FAKE_REMOTE_DOWN" = "1" ]; then exit 75; fi
shift; shift
echo "REMOTE_RAN:$*"
exit 0
`,
    );
    chmodSync(fakeRemote, 0o755);

    const hybrid = spawnSync("node", [cli, "run", "--hybrid", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor({ PROCTOR_REMOTE: fakeRemote, PROCTOR_REMOTE_CORES: "8" }), PATH: pathWithFake },
    });
    expect(hybrid.status).toBe(0);
    expect(hybrid.stdout).toContain("[local 1/");
    expect(hybrid.stdout).toContain("[remote ");
    expect(hybrid.stdout).toContain("--shard=1/");

    const rows = runRows(path.join(home, "runs.jsonl")) ?? [];
    expect(rows.at(-1)?.exit).toBe(0);

    // When remote exits 75 (NOT_STARTED), that shard runs locally as fallback!
    const fallback = spawnSync("node", [cli, "run", "--hybrid", "--", "playwright", "test"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...envFor({ PROCTOR_REMOTE: fakeRemote, PROCTOR_REMOTE_CORES: "8" }), PATH: pathWithFake, FAKE_REMOTE_DOWN: "1" },
    });
    expect(fallback.status).toBe(0);
    expect(fallback.stderr).toContain("remote did not start, running locally");
    expect(fallback.stdout).toContain("[fallback ");
    const row = JSON.parse(readFileSync(path.join(home, "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
    const attempts = row.hybrid.attempts;
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.length).toBe(row.hybrid.fallbacks);
    expect(new Set(attempts.map((a: { attemptId: string }) => a.attemptId)).size).toBe(attempts.length);
    expect(attempts[0].exit).toBe(75);
  });
});

test("a hybrid run's local shard keeps its slot held after the scheduler is killed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "proctor-hybrid-slot-"));
  const slots = path.join(dir, "slots");
  const nap = "sleep 32.3";
  const src = path.join(import.meta.dir, "..", "src");
  const script = path.join(dir, "hybrid.ts");
  writeFileSync(
    script,
    `import { takeSlot } from ${JSON.stringify(path.join(src, "slots.js"))};
import { runHybridPlaywright } from ${JSON.stringify(path.join(src, "playwright.ts"))};
import { invocationOf } from ${JSON.stringify(path.join(src, "invocation.ts"))};
const slot = await takeSlot({ root: ${JSON.stringify(slots)}, count: 1 });
setTimeout(() => process.kill(process.pid, "SIGKILL"), 500);
await runHybridPlaywright({
  inv: invocationOf(["sh", "-c", ${JSON.stringify(nap)}]),
  cwd: ${JSON.stringify(dir)},
  place: { worktree: ${JSON.stringify(dir)}, repo: ${JSON.stringify(dir)} },
  program: "false",
  cacheDir: ${JSON.stringify(dir)},
  plan: { totalShards: 1, localShards: [1], remoteShards: [] },
  slot,
});`,
  );
  try {
    spawnSync(process.execPath, [script], { stdio: "ignore", env: { ...process.env, PROCTOR_HOME: dir } });
    expect(countHeldSlots(slots)).toBe(1);
  } finally {
    spawnSync("pkill", ["-f", nap]);
  }
  for (let i = 0; i < 100 && countHeldSlots(slots) > 0; i++) await Bun.sleep(20);
  expect(countHeldSlots(slots)).toBe(0);
  rmSync(dir, { recursive: true, force: true });
});
