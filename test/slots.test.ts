import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { countHeldSlots, effectivePriority, takeSlot } from "../src/slots.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "e2e-slots-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const settled = async <T>(promise: Promise<T>, ms = 400) =>
  Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

test("holds at most `count` slots and hands a released one to a waiter", async () => {
  const first = await takeSlot({ root, count: 2 });
  const second = await takeSlot({ root, count: 2 });
  const third = takeSlot({ root, count: 2 });
  expect(await settled(third)).toBe(false);
  first();
  expect(await settled(third, 2_000)).toBe(true);
  second();
  (await third)();
});

const writeLease = (file: string, lease: { pid: number; start: number }) => {
  mkdirSync(file);
  writeFileSync(path.join(file, "test"), JSON.stringify({ ...lease, nonce: "test" }));
};

test("takes over a slot whose holder died", async () => {
  // No process has pid 2^22 + 1 on macOS or Linux by default.
  writeLease(path.join(root, "slot-0"), { pid: 4_194_305, start: 0 });
  const release = takeSlot({ root, count: 1 });
  expect(await settled(release, 2_000)).toBe(true);
  (await release)();
});

test("waits on a live holder", async () => {
  writeLease(path.join(root, "slot-0"), { pid: process.pid, start: 0 });
  expect(await settled(takeSlot({ root, count: 1 }))).toBe(false);
});

test("a reused pid does not keep a dead holder's slot", async () => {
  // A live pid, but its process started after the slot was taken.
  writeLease(path.join(root, "slot-0"), { pid: process.pid, start: 1 });
  const release = takeSlot({ root, count: 1 });
  expect(await settled(release, 2_000)).toBe(true);
  (await release)();
});

test("clears a slot an older proctor left as a directory with a pid file", async () => {
  const slot = path.join(root, "slot-0");
  mkdirSync(slot);
  writeFileSync(path.join(slot, "pid"), String(process.pid));
  const old = (Date.now() - 20_000) / 1000;
  utimesSync(slot, old, old);
  const release = takeSlot({ root, count: 1 });
  expect(await settled(release, 2_000)).toBe(true);
  (await release)();
});

test("clears a slot left without a pid for more than 10 s", async () => {
  const slot = path.join(root, "slot-0");
  mkdirSync(slot);
  const old = (Date.now() - 20_000) / 1000;
  utimesSync(slot, old, old);
  const release = takeSlot({ root, count: 1 });
  expect(await settled(release, 2_000)).toBe(true);
  (await release)();
  expect(existsSync(slot)).toBe(false);
});

test("a count of 0 turns the budget off", async () => {
  const releases = await Promise.all([1, 2, 3].map(() => takeSlot({ root, count: 0 })));
  for (const release of releases) release();
  expect(existsSync(path.join(root, "slot-0"))).toBe(false);
});

test("a count function is read again while waiting, so a raised cap admits a waiter", async () => {
  let cap = 1;
  const first = await takeSlot({ root, count: () => cap });
  const second = takeSlot({ root, count: () => cap });
  expect(await settled(second)).toBe(false);
  cap = 2;
  expect(await settled(second, 2_000)).toBe(true);
  first();
  (await second)();
});

test("SRPT admits a short waiter ahead of a long waiter queued earlier", async () => {
  const holder = await takeSlot({ root, count: 1, priority: 50_000 });
  const order: string[] = [];

  // Long full-suite job queues FIRST.
  const longJob = takeSlot({ root, count: 1, priority: 60_000 }).then((rel) => {
    order.push("long");
    return rel;
  });
  await new Promise((r) => setTimeout(r, 80));

  // Short single-file job queues SECOND.
  const shortJob = takeSlot({ root, count: 1, priority: 500 }).then((rel) => {
    order.push("short");
    return rel;
  });
  await new Promise((r) => setTimeout(r, 80));

  // Release holder: short job must win the slot BEFORE long job!
  holder();
  const shortRel = await shortJob;
  expect(order).toEqual(["short"]);
  shortRel();

  const longRel = await longJob;
  expect(order).toEqual(["short", "long"]);
  longRel();
});

test("anti-starvation aging lowers a long waiter's effective priority over time", () => {
  const now = 100_000;
  const freshLong = effectivePriority({ priority: 60_000, enqueuedAt: now }, now);
  const agedLong = effectivePriority({ priority: 60_000, enqueuedAt: now - 120_000 }, now);
  expect(freshLong).toBe(60_000);
  expect(agedLong).toBeLessThan(freshLong / 4);
});

test("countHeldSlots tracks live held slots accurately", async () => {
  expect(countHeldSlots(root)).toBe(0);
  const r1 = await takeSlot({ root, count: 3 });
  const r2 = await takeSlot({ root, count: 3 });
  expect(countHeldSlots(root)).toBe(2);
  r1();
  expect(countHeldSlots(root)).toBe(1);
  r2();
  expect(countHeldSlots(root)).toBe(0);
});
