import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { invocationOf } from "../src/invocation.ts";
import { acquire } from "../src/lease.js";
import { prefixStream } from "../src/playwright.ts";
import { batchesFor, packTests, resultsOf, splitArgs, testKey } from "../src/split.ts";

const cli = path.join(import.meta.dir, "..", "src", "proctor.js");

test("a listed test and its result line have one key", () => {
  const listed = testKey("[desktop] › login.e2e.ts:12:3 › login › signs in");
  expect(listed).toBe("[desktop] login.e2e.ts:12:3 login › signs in");
  expect(testKey("[desktop] › e2e/login.e2e.ts:12:3 › login › signs in @smoke @slow")).toBe(listed!);
  expect(testKey("Total: 4 tests in 2 files")).toBeUndefined();
});

test("results come from the list reporter's lines, through colours, retries and the server's log", () => {
  const { results, counted } = resultsOf([
    "  \x1b[32m✓\x1b[39m   1 [api] › e2e/a.e2e.ts:1:1 › fast \x1b[2m(60ms)\x1b[22m",
    '{"path":"/api"}',
    "  ✘   2 [api] › e2e/a.e2e.ts:2:1 › slow (1.5m)",
    "  ✓   3 [api] › e2e/a.e2e.ts:2:1 › slow (retry #1) (2.0s)",
    "  -   4 [api] › e2e/a.e2e.ts:3:1 › left out",
    "  1 flaky",
    "  1 skipped",
    "  1 passed (2.1m)",
  ].join("\n"));
  expect(Object.fromEntries(results)).toEqual({
    "[api] a.e2e.ts:1:1 fast": { ok: true, ms: 60 },
    "[api] a.e2e.ts:2:1 slow": { ok: true, ms: 2000 },
    "[api] a.e2e.ts:3:1 left out": { ok: true, ms: 0 },
  });
  expect(counted).toBe(3);
});

test("tests a job runs again after its closing count don't add to it", () => {
  expect(resultsOf("  1 failed\n  3 did not run\n  5 passed (1.0m)\n  1 passed (4.6s)\n").counted).toBe(6);
});

test("a server's JSON after the duration is not part of a Playwright title", () => {
  const request = '{"method":"GET","path":"/api/shell","ms":31}';
  const { results, recovered } = resultsOf([
    `  ✓  1 [api] › a.ts:1:2 › saves (v2) @smoke (1.3s)${request}`,
    `  ✘  2 [api] › a.ts:3:4 › rejects (retry #1) (750ms)${request}`,
    '  ✓  3 [api] › a.ts:5:6 › literal {"key":"value"} (12ms)',
    '  ✓  4 [api] › a.ts:7:8 › different (1s){broken}',
  ].join("\n"));
  expect(results.get("[api] a.ts:1:2 saves (v2)")).toEqual({ ok: true, ms: 1300 });
  expect(results.get("[api] a.ts:3:4 rejects")).toEqual({ ok: false, ms: 750 });
  expect(results.has('[api] a.ts:5:6 literal {"key":"value"}')).toBe(true);
  expect(results.has("[api] a.ts:7:8 different")).toBe(false);
  expect(recovered).toBe(2);
});

test("UTF-8 reporter marks and names survive arbitrary pipe boundaries, including the last line", async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const output = new PassThrough();
  prefixStream(stream, output, "part", (line) => lines.push(line));
  const text = "  ✓  1 [api] › a.ts:1:2 › café (23ms)\n  ✘  2 [api] › b.ts:1:2 › 🚫 (72ms)";
  const ended = new Promise<void>((resolve) => stream.once("end", resolve));
  for (const byte of Buffer.from(text)) stream.write(Buffer.from([byte]));
  stream.end();
  await ended;
  expect(lines).toEqual(text.split("\n"));
});

describe("packTests", () => {
  const tests = ["a", "b", "c", "d", "e"].map((name, i) => `[p${i}] › ${name}.e2e.ts:1:1 › ${name}`);
  const timed = (...seconds: number[]) => new Map(seconds.map((s, i) => [testKey(tests[i]!)!, s * 1000] as const));

  test("evens out the hosts by past durations, and drops no test", () => {
    const packs = packTests(tests, timed(200, 90, 80, 60, 10), { hosts: 2 });
    expect(packs).toEqual([[tests[0]!, tests[4]!], [tests[1]!, tests[2]!, tests[3]!]]);
  });

  test("tests that depend on each other share a host", () => {
    const packs = packTests(tests, timed(200, 90, 80, 60, 50), { hosts: 3, together: ["^\\[p[03]\\]", "^\\[p[14]\\]"] });
    expect(packs).toEqual([[tests[0]!, tests[3]!], [tests[1]!, tests[4]!], [tests[2]!]]);
  });

  test("takes no more hosts than the work is worth", () => {
    expect(packTests(tests, timed(10, 10, 10, 10, 10), { hosts: 4 })).toHaveLength(1);
    expect(packTests(tests, timed(100, 100, 10, 10, 10), { hosts: 4 })).toHaveLength(2);
  });
});

test("a run that picks its tests by itself goes whole and says why", () => {
  const scripts = { "e2e:isolated": {} };
  const askedOf = (...argv: string[]) => splitArgs(invocationOf(argv), scripts);
  const argsOf = (...argv: string[]) => askedOf(...argv)?.args;
  expect(argsOf("bun", "run", "e2e:isolated")).toEqual([]);
  expect(argsOf("bun", "run", "e2e:isolated", "--", "e2e/a.e2e.ts")).toEqual(["e2e/a.e2e.ts"]);
  expect(askedOf("bun", "run", "e2e:isolated")?.whole).toBeUndefined();
  expect(askedOf("bun", "run", "e2e:isolated", "--shard=1/2")?.whole).toBe("it has its own --shard");
  expect(askedOf("bun", "run", "e2e:isolated", "--last-failed")?.whole).toBe("it has its own --last-failed");
  expect(askedOf("bun", "run", "e2e:smoke")).toBeUndefined();
});

describe("a split run", () => {
  let home: string;
  let repo: string;
  const TESTS = ["one", "two", "three", "four"].map((name, i) => `[desktop] › ${name}.e2e.ts:${i + 1}:1 › ${name}`);

  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-split-")));
    repo = path.join(home, "app");
    const bin = path.join(home, "bin");
    const modules = path.join(repo, "node_modules", ".bin");
    for (const dir of [bin, modules]) mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({
      scripts: { "e2e:isolated": "bun e2e.ts", "e2e:affected": "bun affected.ts" },
      proctor: { plan: { "e2e:affected": `cat "${home}/plan"` }, split: { "e2e:isolated": { reports: "e2e/.blob-report" } } },
    }));
    const script = (file: string, body: string) => {
      writeFileSync(file, `#!/bin/sh\n${body}`);
      chmodSync(file, 0o755);
    };
    script(path.join(modules, "playwright"), `
if [ "$1" = merge-reports ]; then echo "$@" >"${home}/merged"; exit 0; fi
cat <<'END'
Listing tests:
${TESTS.map((line) => `  ${line}`).join("\n")}
Total: 4 tests in 4 files
END
`);
    // Stands in for the host's bun: reports each test of its list, except as the files in home say.
    script(path.join(bin, "bun"), `
[ "$*" = --version ] && { echo 1.0.0; exit 0; }
case "$*" in *--test-list*) ;; *) echo whole >>"${home}/ran"; exit 0 ;; esac
if [ -f "${home}/wrong-list" ]; then
  echo "  ✓  1 [desktop] › stray.e2e.ts:1:1 › stray (1ms)"
  echo "  1 passed (1ms)"
  exit 0
fi
while [ "$1" != --test-list ]; do shift; done
echo "$PLAYWRIGHT_BLOB_OUTPUT_NAME $PROCTOR_REMOTE_JOB: $(tr '\\n' ' ' <"$2")" >>"${home}/ran"
code=0
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    *two*) if [ -f "${home}/lose-two" ]; then mv "${home}/lose-two" "${home}/lost"; exit "\${PARTIAL_EXIT:-255}"; fi ;;
    *three*) if [ -f "${home}/fail-three" ]; then echo "  ✘  1 $line (9ms)"; code=1; continue; fi ;;
  esac
  [ -f "${home}/mute" ] || printf '  ✓  1 %s (2.0m)%s\\n' "$line" "$NOISE"
done <"$2"
[ -f "${home}/count-only" ] && echo '  4 passed (1.5s)'
[ -f "${home}/bad-end" ] && exit 3
exit $code
`);
    script(path.join(bin, "remote"), `[ -f "${home}/down" ] && exit 75\necho "$PROCTOR_REMOTE_TEST_COUNT" >>"${home}/sizes"\nshift 2\nexec "$@"\n`);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const run = (script = "e2e:isolated", env: Record<string, string> = {}, flags = ["--remote"]) =>
    spawnSync("node", [cli, "run", ...flags, "--", "bun", "run", script], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env, PATH: `${path.join(home, "bin")}:${process.env.PATH}`, PROCTOR_HOME: path.join(home, "proctor"),
        PROCTOR_REMOTE: path.join(home, "bin", "remote"), PROCTOR_REMOTE_REPOS: "", PROCTOR_REMOTE_SPLIT: "3", PROCTOR_SWEEP: "off", ...env,
      },
    });
  const file = (name: string) => path.join(home, name);
  const ran = () => (existsSync(file("ran")) ? readFileSync(file("ran"), "utf8").trim().split("\n") : []);
  const logged = () => JSON.parse(readFileSync(file("proctor/runs.jsonl"), "utf8").trim().split("\n").at(-1)!);

  test("spreads by what the last run took, tells each host, and joins the reports", () => {
    expect(run().status).toBe(0);
    expect(ran()).toHaveLength(1);
    const second = run();
    expect(second.stderr).toContain("4 tests on 3 hosts");
    expect(second.status).toBe(0);
    const [, ...shards] = ran();
    expect(shards.map((line) => line.split(" ").slice(0, 2).join(" ")).sort()).toEqual(["split-1-of-3.zip 1:", "split-2-of-3.zip 1:", "split-3-of-3.zip 1:"]);
    for (const name of TESTS) expect(shards.filter((line) => line.includes(name))).toHaveLength(1);
    expect(readFileSync(file("merged"), "utf8")).toContain("e2e/.blob-report");
    expect(logged()).toMatchObject({ exit: 0, remote: "asked", split: { tests: 4, hosts: 3 }, inputKey: expect.stringMatching(/^[a-f0-9]{32}$/) });
  });

  test("a run that finds the e2e slot taken is split over the hosts", () => {
    run();
    const slot = acquire(file("proctor/lane-slots/e2e/slot-0"));
    try {
      expect(run("e2e:isolated", { PROCTOR_SLOTS: "4", PROCTOR_E2E_SLOTS: "1" }, []).status).toBe(0);
    } finally {
      if (slot.held) slot.release();
    }
    expect(logged()).toMatchObject({ exit: 0, remote: "full", split: { tests: 4, hosts: 3 } });
  });

  test("a second batch uses the same concurrency cap, with a distinct report and attempt for every list", () => {
    expect(run().status).toBe(0);
    expect(run("e2e:isolated", { PROCTOR_REMOTE_SPLIT: "2", PROCTOR_REMOTE_BATCHES: "2" }).status).toBe(0);
    const shards = ran().slice(1);
    expect(shards).toHaveLength(4);
    expect(new Set(shards.map((line) => line.split(" ")[0])).size).toBe(4);
    for (const name of TESTS) expect(shards.filter((line) => line.includes(name))).toHaveLength(1);
    expect(logged().split.hosts).toBe(2);
    expect(new Set(logged().split.shards.map((s: { attemptId: string }) => s.attemptId)).size).toBe(4);
  });

  test("a run that can't be split goes whole and says why", () => {
    const playwright = path.join(repo, "node_modules", ".bin", "playwright");
    writeFileSync(playwright, "#!/bin/sh\nexit 1\n");
    const unlisted = run();
    expect(unlisted.status).toBe(0);
    expect(unlisted.stderr).toContain("e2e:isolated is not split over 3 hosts: Playwright could not list its tests");
    rmSync(playwright);
    expect(run().stderr).toContain(`there is no Playwright in ${path.join(repo, "node_modules")}`);
    expect(run("e2e:isolated", { PROCTOR_REMOTE_SPLIT: "0" }).stderr).not.toContain("not split");
    expect(run("e2e:isolated", { PROCTOR_CAS_QUIET: "1" }).stderr).not.toContain("not split");
    expect(ran()).toEqual(["whole", "whole", "whole", "whole"]);
  });

  test("a failed test fails the run and is named", () => {
    writeFileSync(file("fail-three"), "");
    const failed = run();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("failed: [desktop] three.e2e.ts:3:1 three");
    expect(readFileSync(logged().logPath, "utf8")).toContain("✘");
  });

  test("a job that fails after its tests passed fails the run", () => {
    writeFileSync(file("bad-end"), "");
    expect(run().status).toBe(3);
    expect(ran()).toHaveLength(1);
  });

  test("tests lost with their host go to another one", () => {
    writeFileSync(file("lose-two"), "");
    const lost = run();
    expect(lost.status).toBe(0);
    expect(ran()).toHaveLength(2);
    expect(ran()[1]).not.toContain("one.e2e.ts");
    expect(ran()[1]).toContain("two.e2e.ts");
    expect(readFileSync(file("sizes"), "utf8")).toBe("4\n3\n");
  });

  test("a successful retry does not erase a suite failure before all results arrived", () => {
    writeFileSync(file("lose-two"), "");
    expect(run("e2e:isolated", { PARTIAL_EXIT: "3" }).status).toBe(3);
    expect(logged().split.shards).toMatchObject([
      { exit: 3, tests: 4, unreported: 3 }, { exit: 0, again: true, tests: 3, unreported: 0 },
    ]);
  });

  test("a run that never reports its tests doesn't pass, though it exits 0", () => {
    writeFileSync(file("mute"), "");
    const muted = run();
    expect(muted.status).toBe(1);
    expect(muted.stderr).toContain("never reported: [desktop] › one.e2e.ts:1:1 › one");
  });

  test("mixed JSON and named results complete once, even across multiple batches", () => {
    expect(run().status).toBe(0);
    const noisy = run("e2e:isolated", { PROCTOR_REMOTE_SPLIT: "2", PROCTOR_REMOTE_BATCHES: "2", NOISE: '{"method":"GET","path":"/api"}' });
    expect(noisy.status).toBe(0);
    expect(ran().slice(1)).toHaveLength(4);
    expect(logged().split.shards.every((s: { recovered: number }) => s.recovered === 1)).toBe(true);
  });

  test("a summary without named tests cannot prove a list, even on a single host", () => {
    writeFileSync(file("mute"), "");
    writeFileSync(file("count-only"), "");
    expect(run().status).toBe(1);
    expect(ran()).toHaveLength(2);
  });

  test("a matching total from a different test list cannot pass a second wave", () => {
    expect(run().status).toBe(0);
    writeFileSync(file("wrong-list"), "");
    const wrong = run("e2e:isolated", { PROCTOR_REMOTE_SPLIT: "2", PROCTOR_REMOTE_BATCHES: "2" });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("4 without a result");
  });

  test("runs here when no host takes it", () => {
    writeFileSync(file("down"), "");
    const here = run();
    expect(here.status).toBe(0);
    expect(here.stderr).toContain("no host takes 1/1, so its 4 tests run here");
    expect(ran()).toHaveLength(1);
    expect(logged().split.hosts).toBe(1);
    expect(logged().split.shards).toHaveLength(3);
  });

  test("the planner's pick is all that runs, and nothing starts when it picks nothing", () => {
    writeFileSync(file("plan"), JSON.stringify({ run: true, script: "e2e:isolated", tests: [TESTS[1]] }));
    expect(run("e2e:affected").status).toBe(0);
    expect(ran()).toHaveLength(1);
    expect(ran()[0]).toContain("two.e2e.ts");
    expect(ran()[0]).not.toContain("one.e2e.ts");
    writeFileSync(file("plan"), JSON.stringify({ run: false, reason: "all 4 tests proven" }));
    const nothing = run("e2e:affected");
    expect(nothing.status).toBe(0);
    expect(nothing.stderr).toContain("nothing to run: all 4 tests proven");
    expect(ran()).toHaveLength(1);
  });

  test("a planner that fails, or that is switched off, leaves the run as it was", () => {
    expect(run("e2e:affected").status).toBe(0);
    writeFileSync(file("plan"), JSON.stringify({ run: false }));
    expect(run("e2e:affected", { PROCTOR_PLAN: "off" }).status).toBe(0);
    expect(ran()).toEqual(["whole", "whole"]);
  });
});

describe("a split bun test script", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(tmpdir(), "proctor-shards-")));
    repo = path.join(home, "app");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "true && bun test" }, proctor: { split: { test: {} } } }));
    for (const name of ["a", "b", "c"]) {
      writeFileSync(path.join(repo, `${name}.test.ts`), `import { expect, test } from "bun:test"; test("${name}", () => expect(process.env.BREAK).not.toBe("${name}"));`);
    }
    writeFileSync(path.join(home, "remote"), `#!/bin/sh\n[ "$1" = --runtime ] && exit 1\nfor last; do :; done\necho "$last" >>"${home}/sent"\ncase $last in $DOWN) exit 75 ;; $LOST) exit 0 ;; esac\nshift 2\nPROCTOR_JOB=1 exec "$@"\n`);
    chmodSync(path.join(home, "remote"), 0o755);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const run = (env: Record<string, string> = {}, ...args: string[]) =>
    spawnSync("node", [cli, "run", "--remote", "--", "bun", "run", "test", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env, PROCTOR_HOME: path.join(home, "proctor"), PROCTOR_REMOTE: path.join(home, "remote"), PROCTOR_REMOTE_REPOS: "",
        PROCTOR_REMOTE_SPLIT: "2", PROCTOR_SWEEP: "off", DOWN: "-", LOST: "-", ...env,
      },
    });
  const sent = () => readFileSync(path.join(home, "sent"), "utf8").trim().split("\n").sort();
  const logged = () => JSON.parse(readFileSync(path.join(home, "proctor", "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);

  test("only repeat large delays justify an extra wave, and a slow or failed trial reverses it", () => {
    const file = path.join(home, "runs.jsonl");
    const job = (slow: number, pieces = 2, exit = 0) => ({
      ms: slow, exit, worktree: "/elsewhere", cwd: "/elsewhere/api", repo: "app", cmd: "bun run test",
      split: { tests: 40, hosts: 2, pieces, shards: Array.from({ length: pieces }, (_, i) => ({
        shard: `${i + 1}/${pieces}`, tests: 40 / pieces, exit, ms: i === 0 ? 90_000 : slow,
      })) },
    });
    const a = job(320_000), b = job(110_000);
    const count = (...rows: (typeof a)[]) => {
      writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
      return batchesFor(file, "app", "api", "bun run test", 2);
    };
    expect(count(a, a)).toBe(1);
    expect(count(b, b, a)).toBe(1);
    expect(count(a, b, a)).toBe(2);
    expect(batchesFor(file, "app", "other", "bun run test", 2)).toBe(1);
    expect(count(a, b, a, job(210_000, 4))).toBe(2);
    expect(count(a, b, a, job(350_000, 4))).toBe(1);
    expect(count(a, b, a, job(100_000, 4, 2))).toBe(1);
    const rescue = job(100_000, 4);
    expect(count(a, b, a, { ...rescue, split: { ...rescue.split, shards: rescue.split.shards.map((s) => ({ ...s, local: true })) } })).toBe(1);
    expect(count(a, a, { ...a, split: { ...a.split, tests: 4 } })).toBe(1);
    const setup = { stage: "execution", connectMs: 0, snapshotMs: 0, startupMs: 200_000, executionMs: 120_000, retries: [], slotWaitMs: 0, worktreeWaitMs: 0 };
    const costly = { ...a, split: { ...a.split, shards: a.split.shards.map((s) => ({ ...s, remoteReport: setup })) } };
    expect(count(costly, costly, costly)).toBe(1);
  });

  test("interrupting a split does not start the waiting pieces or retry a cancelled job locally", () => {
    writeFileSync(path.join(home, "remote"), `#!/bin/sh
for last; do :; done
echo "$last" >>"${home}/sent"
kill -TERM "$PPID"
sleep 0.05
exit 75`);
    const result = run({ PROCTOR_REMOTE_BATCHES: "2" });
    expect(result.status).not.toBe(0);
    expect(sent().length).toBeLessThanOrEqual(2);
    expect(result.stderr).not.toContain("so it runs here");
  });

  test("a free worker takes the remaining shards while another is busy, and later failures count", () => {
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "bun test" }, proctor: { split: { test: { shard: "sh part.sh {shard}" } } } }));
    writeFileSync(path.join(repo, "part.sh"), `
case "$1" in
  1/4) for i in $(seq 1 100); do [ -f fourth ] && break; sleep 0.02; done; [ -f fourth ] || exit 3 ;;
  4/4) touch fourth; [ -n "$BREAK" ] && exit 2 ;;
esac
echo "part $1: running 2/8 test files"`);
    const env = { PROCTOR_REMOTE_BATCHES: "2" };
    expect(run(env).status).toBe(0);
    expect(sent()).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    expect(logged().split).toMatchObject({ hosts: 2, tests: 8 });
    expect(run({ ...env, BREAK: "later" }).status).toBe(2);
  });

  test("rejects duplicate shard numbers even if the file totals add up", () => {
    writeFileSync(path.join(repo, "part.sh"), 'echo "unit shard 1/2: running 2/4 test files"');
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "bun test" }, proctor: { split: { test: { shard: "sh part.sh {shard}" } } } }));
    expect(run().status).toBe(1);
  });

  test("sends each host a shard and passes when all files ran", () => {
    const passed = run();
    expect(passed.stderr).toContain("3 test files on 2 hosts");
    expect(passed.status).toBe(0);
    expect(sent()).toEqual(["--shard=1/2", "--shard=2/2"]);
  });

  test("fails when a test fails on any host", () => {
    expect(run({ BREAK: "b" }).status).toBe(1);
  });

  test("runs a shard here when no host takes it", () => {
    const passed = run({ DOWN: "--shard=2/2" });
    expect(passed.stderr).toContain("no host takes 2/2");
    expect(passed.stderr).toContain("3 test files on 2 hosts");
    expect(passed.status).toBe(0);
    expect(logged().split.shards[1]).toMatchObject({ local: true, remoteExit: 75, attemptId: expect.any(String) });
  });

  test("never passes on a shard that says nothing of its files", () => {
    const short = run({ LOST: "--shard=1/2" });
    expect(short.stderr).toContain("test files between them");
    expect(short.status).toBe(1);
  });

  test("sends the repo's own command for a shard when it names one", () => {
    const shard = "sh part.sh {shard}";
    writeFileSync(path.join(repo, "part.sh"), `case $1 in 1/2) set -- "$@" a.test.ts ;; *) set -- "$@" b.test.ts c.test.ts ;; esac\necho "part $1: running $(($# - 2))/3 test files (est 1s)"\nshift\nexec bun test "$@"\n`);
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "bun test" }, proctor: { split: { test: { shard } } } }));
    const passed = run({ PROCTOR_REMOTE_CORES: "4" }, "--bail");
    expect(passed.stderr).toContain("3 test files on 2 hosts");
    expect(passed.status).toBe(0);
    expect(sent()).toEqual(["--bail", "--bail"]);
    expect(run({ BREAK: "c" }, "--bail").status).toBe(1);
  });

  test("goes whole with one host, or with its own shard", () => {
    expect(run({ PROCTOR_REMOTE_SPLIT: "1" }).status).toBe(0);
    expect(run({}, "--shard=1/3").status).toBe(0);
    expect(sent()).toEqual(["--shard=1/3", "test"]);
  });
});
