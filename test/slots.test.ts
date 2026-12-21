import { afterEach, beforeEach, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { acquire, clearIfStale, ownerAlive, readLease, renameDir, whileBusy } from "../src/lease.js";
import { countHeldSlots, effectivePriority, takeSlot } from "../src/slots.js";
import { type Keeper, keeperAlive, spawnTree, startOf } from "../src/tree.js";

const src = path.join(import.meta.dir, "..", "src");

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "e2e-slots-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("an admission check waits without occupying a slot", async () => {
  let ready = false;
  const pending = takeSlot({ root, count: 1, ready: () => ready });
  await Bun.sleep(100);
  expect(countHeldSlots(root)).toBe(0);
  ready = true;
  const release = await pending;
  expect(countHeldSlots(root)).toBe(1);
  release();
});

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

test("a clear that read a lease before its holder handed it to a group keeps it while the group runs", () => {
  const file = path.join(root, "lease");
  mkdirSync(file);
  writeFileSync(path.join(file, "dead"), deadLease);
  const seenBeforeAdopt = readLease(file);
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    // The holder adopted its group, then died, after the clearer read its lease.
    writeFileSync(path.join(file, "dead"), JSON.stringify({ ...JSON.parse(deadLease), group: child.pid }));
    expect(clearIfStale(file, seenBeforeAdopt)).toBe(false);
    expect(readLease(file)?.group).toBe(child.pid);
  } finally {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  }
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

test("a slot above a cap that has since shrunk still counts against it", async () => {
  writeLease(path.join(root, "slot-1"), { pid: process.pid, start: 0 });
  const waiter = takeSlot({ root, count: 1 });
  expect(await settled(waiter)).toBe(false);
  rmSync(path.join(root, "slot-1"), { recursive: true });
  expect(await settled(waiter, 2_000)).toBe(true);
  (await waiter)();
});

test("a worker thread, which shares this process's pid, does not take a lease the main thread holds", async () => {
  const file = path.join(root, "slot-0");
  const held = acquire(file);
  if (!held.held) throw new Error("not taken");
  const script = path.join(root, "worker.ts");
  writeFileSync(script, `import { acquire } from ${JSON.stringify(path.join(src, "lease.js"))};\npostMessage(acquire(${JSON.stringify(file)}).held);\n`);
  const worker = new Worker(script);
  const workerHeld = await new Promise((resolve) => {
    worker.onmessage = (event) => resolve(event.data);
  });
  worker.terminate();
  held.release();
  expect(workerHeld).toBe(false);
  // A lease of this pid from a process that had it before is still dead.
  expect(ownerAlive({ pid: process.pid, start: 1_000, nonce: "before" })).toBe(false);
});

test("a lease handed to a process group outlives its killed holder until the group ends", async () => {
  const file = path.join(root, "lease");
  const script = path.join(root, "adopt.mjs");
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { acquire } from ${JSON.stringify(path.join(src, "lease.js"))};
const taken = acquire(${JSON.stringify(file)});
const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
taken.adopt(child.pid);
writeSync(1, String(child.pid));
process.kill(process.pid, "SIGKILL");`,
  );
  const group = Number(spawnSync("node", [script], { encoding: "utf8" }).stdout);
  expect(group).toBeGreaterThan(0);
  try {
    expect(acquire(file).held).toBe(false);
  } finally {
    process.kill(-group, "SIGKILL");
  }
  const gone = () => {
    try {
      process.kill(-group, 0);
      return false;
    } catch {
      return true;
    }
  };
  for (let i = 0; i < 100 && !gone(); i++) await Bun.sleep(20);
  const after = acquire(file);
  expect(after.held).toBe(true);
  if (after.held) after.release();
});

test("a slot handed to a process tree outlives its killed scheduler until the tree ends", async () => {
  const script = path.join(root, "adopt-tree.mjs");
  writeFileSync(
    script,
    `import { writeSync } from "node:fs";
import { takeSlot } from ${JSON.stringify(path.join(src, "slots.js"))};
import { spawnTree } from ${JSON.stringify(path.join(src, "tree.js"))};
const release = await takeSlot({ root: ${JSON.stringify(root)}, count: 1 });
const tree = spawnTree(["sleep", "30"], { env: process.env, stdio: "pipe" });
release.adopt(tree.keeper);
writeSync(1, JSON.stringify(tree.keeper));
process.kill(process.pid, "SIGKILL");`,
  );
  const keeper: Keeper = JSON.parse(spawnSync("node", [script], { encoding: "utf8" }).stdout);
  if (!("group" in keeper)) throw new Error("expected a group keeper");
  try {
    expect(countHeldSlots(root)).toBe(1);
    expect(await settled(takeSlot({ root, count: 1 }).then((release) => release()))).toBe(false);
  } finally {
    process.kill(-keeper.group, "SIGKILL");
  }
  for (let i = 0; i < 100 && keeperAlive(keeper); i++) await Bun.sleep(20);
  (await takeSlot({ root, count: 1 }))();
});

test("a lease adopted by a process lives while that process runs, and not for a process that reused its pid", async () => {
  const file = path.join(root, "lease");
  const tree = spawnTree(["sleep", "30"], { env: process.env, stdio: "pipe" });
  const pid = tree.keeper && "group" in tree.keeper ? tree.keeper.group : 0;
  try {
    await Bun.sleep(1_100);
    const start = startOf(pid);
    // The holder (no process has pid 2^22 + 1) adopted the process, then died.
    writeLease(file, { pid: 4_194_305, start: 0 });
    const adopted = (keeper: { pid: number; start: number }) =>
      writeFileSync(path.join(file, "test"), JSON.stringify({ pid: 4_194_305, start: 0, nonce: "test", keeper }));
    adopted({ pid, start });
    expect(acquire(file).held).toBe(false);
    adopted({ pid, start: start - 60_000 });
    const taken = acquire(file);
    expect(taken.held).toBe(true);
    if (taken.held) taken.release();
  } finally {
    tree.stop("SIGKILL");
  }
  await tree.exited;
});

test("a slot handed to a helper's tree outlives its killed scheduler until the tree ends", async () => {
  const script = path.join(root, "adopt-helper.mjs");
  writeFileSync(
    script,
    `import { writeSync } from "node:fs";
import { takeSlot } from ${JSON.stringify(path.join(src, "slots.js"))};
import { spawnTree } from ${JSON.stringify(path.join(src, "tree.js"))};
const release = await takeSlot({ root: ${JSON.stringify(root)}, count: 1 });
const tree = spawnTree(["sleep", "2"], { env: process.env, stdio: "ignore" });
release.adopt(tree.keeper);
writeSync(1, JSON.stringify(tree.keeper));
process.kill(process.pid, "SIGKILL");`,
  );
  const helper = path.join(src, "..", "native", "fake-helper.mjs");
  const keeper: Keeper = JSON.parse(spawnSync("node", [script], { encoding: "utf8", env: { ...process.env, PROCTOR_HELPER: helper } }).stdout);
  expect("pid" in keeper).toBe(true);
  expect(countHeldSlots(root)).toBe(1);
  for (let i = 0; i < 200 && keeperAlive(keeper); i++) await Bun.sleep(20);
  expect(keeperAlive(keeper)).toBe(false);
  expect(countHeldSlots(root)).toBe(0);
});

/** A rename that fails as Windows' MoveFileExW does: EPERM for any directory at the target. */
const windowsRename = (from: string, to: string) => {
  if (existsSync(to)) throw Object.assign(new Error(`EPERM: rename ${from} -> ${to}`), { code: "EPERM" });
  renameSync(from, to);
};

test("on Windows, placing a lease replaces an empty leftover directory and never a held one", () => {
  const prepared = () => {
    const tmp = path.join(root, `tmp-${Math.random()}`);
    mkdirSync(tmp);
    writeFileSync(path.join(tmp, "n"), "{}");
    return tmp;
  };
  const file = path.join(root, "lease");
  expect(renameDir(prepared(), file, windowsRename)).toBe(true);
  expect(readdirSync(file)).toEqual(["n"]);
  // Held: something is inside.
  const second = prepared();
  expect(renameDir(second, file, windowsRename)).toBe(false);
  expect(existsSync(second)).toBe(true);
  // A lease let go part way leaves an empty directory, which the next taker replaces.
  rmSync(path.join(file, "n"));
  expect(renameDir(second, file, windowsRename)).toBe(true);
  // A file that is no lease counts as taken, as ENOTDIR does on POSIX.
  writeFileSync(path.join(root, "plain"), "x");
  expect(renameDir(prepared(), path.join(root, "plain"), windowsRename)).toBe(false);
});

test("a step that fails busy is tried again a few times, then its error is thrown", () => {
  const busy = (code: string) => Object.assign(new Error(code), { code });
  let calls = 0;
  expect(
    whileBusy(() => {
      if (++calls < 3) throw busy("EBUSY");
      return "done";
    }),
  ).toBe("done");
  calls = 0;
  expect(() =>
    whileBusy(() => {
      calls++;
      throw busy("EPERM");
    }),
  ).toThrow("EPERM");
  expect(calls).toBe(6);
  calls = 0;
  expect(() =>
    whileBusy(() => {
      calls++;
      throw busy("ENOSPC");
    }),
  ).toThrow("ENOSPC");
  expect(calls).toBe(1);
});
