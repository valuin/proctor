import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as v from "valibot";

import { readVerdict, VerdictKey, writeVerdict } from "../src/cas.ts";
import { updateJson } from "../src/store.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "proctor-store-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const pass = (stdout: string, stderr: string) => ({
  cmd: "bun run lint",
  repo: "demo",
  tier: "inner" as const,
  exit: 0,
  ms: 42,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});

test("a saved pass replays both streams whole, and a cut or misnamed one is a miss", () => {
  const key = v.parse(VerdictKey, "a".repeat(32));
  const other = v.parse(VerdictKey, "b".repeat(32));
  expect(writeVerdict(dir, key, pass("out\nline two\n", "warn\n"))).toBe(true);
  const hit = readVerdict(dir, key);
  expect(hit?.stdout.toString()).toBe("out\nline two\n");
  expect(hit?.stderr.toString()).toBe("warn\n");
  expect(hit?.ms).toBe(42);
  expect(readdirSync(dir)).toEqual([`${key}.verdict`]);

  const file = path.join(dir, `${key}.verdict`);
  const whole = readFileSync(file);
  writeFileSync(file, whole.subarray(0, whole.length - 1));
  expect(readVerdict(dir, key)).toBeUndefined();
  writeFileSync(file, Buffer.concat([whole, Buffer.from("x")]));
  expect(readVerdict(dir, key)).toBeUndefined();
  writeFileSync(path.join(dir, `${other}.verdict`), whole);
  expect(readVerdict(dir, other)).toBeUndefined();
  expect(writeVerdict(dir, key, { ...pass("", ""), exit: 1 })).toBe(false);
});

test("an update of a file it cannot read fails and leaves the file as it was", () => {
  const file = path.join(dir, "state.json");
  writeFileSync(file, JSON.stringify({ a: 1 }));
  chmodSync(file, 0o000);
  try {
    expect(() => updateJson(file, v.record(v.string(), v.number()), (current) => ({ ...current, b: 2 }))).toThrow();
  } finally {
    chmodSync(file, 0o644);
  }
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
});

test("concurrent updates of one file all land", async () => {
  const file = path.join(dir, "timings.json");
  const store = path.join(import.meta.dir, "..", "src", "store.ts");
  const writer = `
    import * as v from "valibot";
    import { updateJson } from ${JSON.stringify(store)};
    const id = process.argv.at(-1);
    for (let i = 0; i < 20; i++) {
      if (!updateJson(${JSON.stringify(file)}, v.record(v.string(), v.number()), (cur = {}) => ({ ...cur, [id + "-" + i]: i }))) process.exit(3);
    }`;
  const codes = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      new Promise<number | null>((resolve) =>
        spawn("node", ["--input-type=module", "-e", writer, String(n)], { cwd: path.join(import.meta.dir, ".."), stdio: "inherit" }).on(
          "exit",
          resolve,
        ),
      ),
    ),
  );
  expect(codes).toEqual(Array(8).fill(0));
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).length).toBe(160);
  expect(readdirSync(dir)).toEqual(["timings.json"]);
}, 60_000);
