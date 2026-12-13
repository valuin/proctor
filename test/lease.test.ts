import { afterEach, beforeEach, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { acquire, clearIfStale, ownerAlive, readLease } from "../src/lease.js";
import { countHeldSlots, takeSlot } from "../src/slots.js";

const src = path.join(import.meta.dir, "..", "src");
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "proctor-lease-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// No process has pid 2^22 + 1 on macOS or Linux by default.
const deadLease = JSON.stringify({ pid: 4_194_305, start: 0, nonce: "dead" });

test("a lease that cannot be read is never cleared, however old", () => {
  const file = path.join(root, "lease");
  const held = acquire(file);
  if (!held.held) throw new Error("not taken");
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(file, old, old);
  // Another process whose reads of the lease fail with EIO must fail, not take it.
  const script = path.join(root, "unreadable.ts");
  writeFileSync(
    script,
    `import { mock } from "bun:test";
import * as fs from "node:fs";
mock.module("node:fs", () => ({
  ...fs,
  readFileSync: (f, ...rest) => {
    if (String(f).startsWith(${JSON.stringify(file + "/")})) throw Object.assign(new Error("injected"), { code: "EIO" });
    return fs.readFileSync(f, ...rest);
  },
}));
const { acquire } = await import(${JSON.stringify(path.join(src, "lease.js"))});
console.log(JSON.stringify(acquire(${JSON.stringify(file)})));
`,
  );
  const other = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(other.status).not.toBe(0);
  expect(other.stderr).toContain("injected");
  expect(readLease(file)?.pid).toBe(process.pid);
  held.release();
});

test("a late clear of a dead holder never removes the lease that replaced it, and an emptied lease gives way", () => {
  const file = path.join(root, "lease");
  mkdirSync(file);
  writeFileSync(path.join(file, "dead"), deadLease);
  const seenByB = readLease(file);
  const a = acquire(file);
  if (!a.held) throw new Error("not taken");
  const ofA = readLease(file);
  expect(clearIfStale(file, seenByB)).toBe(false);
  expect(readLease(file)).toEqual(ofA);
  expect(readdirSync(root)).toEqual(["lease"]);
  a.release();
  // A holder killed between unlinking its nonce file and removing the directory.
  mkdirSync(file);
  const b = acquire(file);
  expect(b.held).toBe(true);
  if (b.held) b.release();
  expect(readdirSync(root)).toEqual([]);
});

test("a release frees only its own acquisition, once", () => {
  const file = path.join(root, "lease");
  const first = acquire(file);
  if (!first.held) throw new Error("not taken");
  first.release();
  const second = acquire(file);
  expect(second.held).toBe(true);
  const ofSecond = readLease(file);
  first.release();
  expect(readLease(file)).toEqual(ofSecond);
});

test("clearing leftovers leaves other files in the folder alone", () => {
  const old = (Date.now() - 60_000) / 1000;
  mkdirSync(path.join(root, "backup.tmp"));
  writeFileSync(path.join(root, "notes.tmp"), "keep");
  writeFileSync(path.join(root, "slot-0.123.abc.def.tmp"), "{}");
  for (const name of ["backup.tmp", "notes.tmp", "slot-0.123.abc.def.tmp"]) utimesSync(path.join(root, name), old, old);
  expect(countHeldSlots(root)).toBe(0);
  expect(existsSync(path.join(root, "backup.tmp"))).toBe(true);
  expect(existsSync(path.join(root, "notes.tmp"))).toBe(true);
  expect(existsSync(path.join(root, "slot-0.123.abc.def.tmp"))).toBe(false);
});

test("a live pid holds a lease only if its process started no later than the lease", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const pid = child.pid ?? 0;
    await Bun.sleep(1_100);
    // ps prints whole seconds; a lease written now by this child is no earlier than its start.
    expect(ownerAlive({ pid, start: Date.now(), nonce: "n" })).toBe(true);
    // A lease from before the child started belongs to a dead process that had its pid.
    expect(ownerAlive({ pid, start: Date.now() - 60_000, nonce: "n" })).toBe(false);
    expect(ownerAlive({ pid, start: 0, nonce: "n" })).toBe(true);
  } finally {
    child.kill("SIGKILL");
  }
  await Bun.sleep(100);
  expect(ownerAlive({ pid: child.pid ?? 0, start: 0, nonce: "n" })).toBe(false);
});

/**
 * A child that takes `file`'s lease and fails at its k-th write to the filesystem, either
 * killed there (`kill`) or with the call throwing (`throw`). Prints how many writes it made.
 */
const faultyTaker = () => {
  const script = path.join(root, "faulty-taker.ts");
  writeFileSync(
    script,
    `import { mock } from "bun:test";
import * as fs from "node:fs";
const [k, mode, file] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
let n = 0;
const faulty = (f) => (...args) => {
  if (++n === k) {
    if (mode === "kill") process.kill(process.pid, "SIGKILL");
    throw Object.assign(new Error("injected"), { code: "EIO" });
  }
  return f(...args);
};
mock.module("node:fs", () => ({
  ...fs,
  mkdirSync: faulty(fs.mkdirSync),
  writeFileSync: faulty(fs.writeFileSync),
  linkSync: faulty(fs.linkSync),
  renameSync: faulty(fs.renameSync),
  rmSync: faulty(fs.rmSync),
  unlinkSync: faulty(fs.unlinkSync),
  rmdirSync: faulty(fs.rmdirSync),
}));
const { acquire } = await import(${JSON.stringify(path.join(src, "lease.js"))});
acquire(file);
console.log(n);
`,
  );
  return (k: number, mode: string, file: string) =>
    spawnSync(process.execPath, [script, String(k), mode, file], { encoding: "utf8" });
};

test.each([
  ["a free lease", false],
  ["a dead holder's lease", true],
])("a process that fails at any write while taking %s leaves it takeable", (_, dead) => {
  const take = faultyTaker();
  const file = path.join(root, "lease");
  const setup = () => {
    rmSync(file, { recursive: true, force: true });
    if (dead) {
      mkdirSync(file);
      writeFileSync(path.join(file, "dead"), deadLease);
    }
  };
  setup();
  const writes = Number(take(0, "kill", file).stdout.trim());
  expect(writes).toBeGreaterThan(dead ? 4 : 2);

  for (const mode of ["kill", "throw"]) {
    for (let k = 1; k <= writes; k++) {
      setup();
      const child = take(k, mode, file);
      // A thrown write may be caught on purpose (a lost takeover race), so only a kill must end it.
      if (mode === "kill") expect(child.signal).toBe("SIGKILL");
      const taken = acquire(file);
      expect(taken.held).toBe(true);
      if (taken.held) taken.release();
      expect(readLease(file)).toBeUndefined();
    }
  }
}, 60_000);

test("50 processes killed at random never hold a one-slot budget at once", async () => {
  const slots = path.join(root, "slots");
  const inside = path.join(root, "inside");
  const log = path.join(root, "log");
  const worker = path.join(root, "worker.ts");
  // Inside the slot each worker creates `inside` exclusively. Finding it there means another
  // process holds the slot too, unless that process was killed inside.
  writeFileSync(
    worker,
    `import { appendFileSync, openSync, readFileSync, rmSync, writeSync, closeSync } from "node:fs";
import { takeSlot } from ${JSON.stringify(path.join(src, "slots.js"))};
const [root, inside, log] = process.argv.slice(2);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (;;) {
  const release = await takeSlot({ root, count: 1 });
  for (;;) {
    try {
      const fd = openSync(inside, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch {
      const other = Number(readFileSync(inside, "utf8") || 0);
      if (other && alive(other)) { appendFileSync(log, "overlap " + process.pid + " " + other + "\\n"); break; }
      rmSync(inside, { force: true });
    }
  }
  await new Promise((r) => setTimeout(r, Math.random() * 10));
  rmSync(inside, { force: true });
  appendFileSync(log, "done\\n");
  release();
}
`,
  );
  const workers = new Set<ChildProcess>();
  const exits: Promise<unknown>[] = [];
  const start = () => {
    const child = spawn(process.execPath, [worker, slots, inside, log], { stdio: "ignore" });
    workers.add(child);
    exits.push(new Promise((resolve) => child.on("exit", resolve)));
    child.on("exit", () => workers.delete(child));
  };
  for (let i = 0; i < 50; i++) start();
  const until = Date.now() + 4_000;
  try {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
      const victim = [...workers][Math.floor(Math.random() * workers.size)];
      if (victim?.kill("SIGKILL")) {
        workers.delete(victim);
        start();
      }
    }
  } finally {
    for (const child of workers) child.kill("SIGKILL");
    await Promise.all(exits);
  }
  const lines = readFileSync(log, "utf8").trim().split("\n");
  expect(lines.filter((line) => line.startsWith("overlap"))).toEqual([]);
  // Holders keep dying, but the slot keeps changing hands.
  expect(lines.filter((line) => line === "done").length).toBeGreaterThan(2);

  // Every holder has exited, so whatever they left behind gives way at once.
  const release = await Promise.race([takeSlot({ root: slots, count: 1 }), Bun.sleep(3_000).then(() => undefined)]);
  expect(release).toBeFunction();
  release?.();
  expect(readdirSync(slots).filter((name) => /^slot-\d+$/.test(name))).toEqual([]);
}, 60_000);
