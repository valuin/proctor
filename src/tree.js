// The process tree (tree.d.ts holds the contract): starting a command with everything it
// starts, stopping all of it, letting it outlive proctor, telling whether it still runs and
// measuring what it uses. This is the only module that knows how a platform groups processes.
//
// POSIX: the command leads its own process group (`detached`), so a signal to `-pid` reaches
// every process it starts that stays in the group, the group outlives proctor, and `ps` reads
// its usage by pgid and any process's start time.
//
// Windows: `proctor-helper run` (docs/helper-protocol.md) holds the tree in a Job Object that
// ends when the helper does. The helper is the keeper; stop requests and the exit event travel
// over its control channel. `PROCTOR_HELPER` set on POSIX selects this adapter too, which is
// how the stand-in helper (native/fake-helper.mjs) exercises it off Windows.
//
// Plain JS, checked by tsc: lease.js imports it, and Node runs lease.js from node_modules,
// where it does not strip types.
import { execFile, execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { createInterface } from "node:readline";

import { controlPath, helperPath } from "./helper.js";

/** @typedef {import("./tree.js").Keeper} Keeper */
/** @typedef {import("./tree.js").Tree} Tree */
/** @typedef {import("./tree.js").TreeExit} TreeExit */
/** @typedef {import("./tree.js").TreeOptions} TreeOptions */
/** @typedef {import("./tree.js").TreeUsage} TreeUsage */

/** How long a process's start time, once checked, is trusted without asking `ps` again. */
const CHECKED_TTL_MS = 10_000;
/** `ps` prints whole seconds, so a process's start can read up to this much later than it was. */
const PS_ROUNDING_MS = 1_000;
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";
/** How long a stop request lets a helper's tree exit by itself before the helper ends it. */
const STOP_GRACE_MS = 5_000;
/** How long a finished helper's exit event may trail its process exit. */
const EXIT_EVENT_WAIT_MS = 1_000;

const viaHelper = () => process.platform === "win32" || Boolean(process.env.PROCTOR_HELPER);

/**
 * @param {string[]} argv
 * @param {TreeOptions} options
 * @returns {Tree}
 */
export function spawnTree(argv, options) {
  return viaHelper() ? helperTree(argv, options) : groupTree(argv, options);
}

/** @param {TreeOptions["stdio"]} stdio @returns {import("node:child_process").StdioOptions} */
const stdioOf = (stdio) => (stdio === "pipe" ? ["inherit", "pipe", "pipe"] : stdio);

/**
 * Settles `child`'s exit as a tree's: 127 when it could not start, else its code once it has
 * exited and, when piped, its output has closed. `usage` gives the usage at that moment.
 * @param {import("node:child_process").ChildProcess} child
 * @param {TreeOptions["stdio"]} stdio
 * @param {() => Promise<TreeUsage> | TreeUsage} usage
 * @returns {Promise<TreeExit>}
 */
function exitOf(child, stdio, usage) {
  return new Promise((resolve) => {
    let settled = false;
    /** @param {number | null} code @param {NodeJS.Signals | null} signal */
    const done = async (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal, usage: await usage() });
    };
    child.on("error", (error) => {
      console.error(`proctor: ${error.message}`);
      done(127, null);
    });
    child.on(stdio === "pipe" ? "close" : "exit", done);
  });
}

/**
 * POSIX: the command leads its own process group.
 * @param {string[]} argv
 * @param {TreeOptions} options
 * @returns {Tree}
 */
function groupTree(argv, { cwd, env, stdio, usage = false, lift }) {
  const child = spawn(argv[0] ?? "", argv.slice(1), { cwd, env, stdio: stdioOf(stdio), detached: true });
  const group = child.pid;
  const watched = (usage || lift) && group ? watchTree(group, lift) : () => ({});
  const measure = () => (usage ? watched() : (watched(), {}));
  /** @param {NodeJS.Signals} signal */
  const signalGroup = (signal) => {
    if (!group) return;
    try {
      process.kill(-group, signal);
    } catch {
      // The group has already exited.
    }
  };
  let stopping = false;
  return {
    keeper: group ? { group } : undefined,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: exitOf(child, stdio, measure),
    stop(signal = "SIGTERM") {
      // A shell can finish forking after the group signal. Once the leader
      // dies it cannot fork again, but that last child can still hold the pipes.
      if (!stopping && stdio === "pipe") child.once("exit", (_, cause) => {
        if (cause) signalGroup(cause);
      });
      stopping = true;
      signalGroup(signal);
    },
  };
}

/**
 * Windows: `proctor-helper run` holds the command in a Job Object, and its control channel
 * carries stop requests one way and the exit event the other. The channel closing never stops
 * the tree, so proctor can die while its job runs.
 * @param {string[]} argv
 * @param {TreeOptions} options
 * @returns {Tree}
 */
function helperTree(argv, { cwd, env, stdio, usage = false }) {
  const helper = helperPath();
  if (!helper) {
    console.error(`proctor: no proctor-helper for ${process.platform}-${process.arch}: install @valuinn/proctor-${process.platform}-${process.arch} or set PROCTOR_HELPER`);
    return { keeper: undefined, stdout: null, stderr: null, exited: Promise.resolve({ code: 127, signal: null, usage: {} }), stop() {} };
  }
  const name = `proctor-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const options = usage ? ["--usage"] : [];
  const child = spawn(helper, ["run", ...options, "--control", name, "--", ...argv], {
    cwd,
    env,
    stdio: stdioOf(stdio),
    // Outside this console's control events and libuv's job: the tree stops only when asked or when
    // the helper dies.
    detached: true,
    windowsHide: true,
  });
  // Taken after the helper started, so a process that later reuses its pid started later still.
  const keeper = child.pid ? { pid: child.pid, start: Date.now() } : undefined;
  const channel = keeper ? controlChannel(controlPath(name), child) : undefined;
  return {
    keeper,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: exitOf(child, stdio, async () => {
      if (!usage) return {};
      // The helper reports its usage in the exit event, just before it exits.
      const exit = await channel?.exit;
      if (exit?.cpuMs === undefined || !(exit.wallMs > 0)) return {};
      return { peakRssMb: exit.peakMemMb, avgCores: Number((exit.cpuMs / exit.wallMs).toFixed(1)) };
    }),
    stop(signal = "SIGTERM") {
      channel?.stop(signal === "SIGKILL" ? 0 : STOP_GRACE_MS);
    },
  };
}

/** @typedef {{ code: number, peakMemMb?: number, cpuMs?: number, wallMs: number }} ExitEvent */

/**
 * Connects to a helper's control channel at `at`, retrying until the helper listens or exits.
 * `stop` sends a stop request, held until the channel connects. `exit` settles with the
 * helper's exit event, or undefined when the helper exited without connecting, the channel
 * closed without one, or it stayed open a second past the helper's exit.
 * @param {string} at
 * @param {import("node:child_process").ChildProcess} helper
 */
function controlChannel(at, helper) {
  /** @type {net.Socket | undefined} */
  let socket;
  /** @type {number | undefined} */
  let pendingGraceMs;
  /** @type {NodeJS.Timeout | undefined} */
  let deadline;
  /** @type {(event: ExitEvent | undefined) => void} */
  let resolveExit = () => {};
  /** @type {Promise<ExitEvent | undefined>} */
  const exit = new Promise((resolve) => {
    resolveExit = resolve;
  });
  /** @param {ExitEvent | undefined} event */
  const settle = (event) => {
    clearTimeout(deadline);
    resolveExit(event);
  };
  let gone = false;
  helper.on("exit", () => {
    gone = true;
    // Kept referenced: a caller awaiting `exit` must not see the event loop drain first.
    if (socket) deadline = setTimeout(() => settle(undefined), EXIT_EVENT_WAIT_MS);
    else settle(undefined);
  });
  /** @param {number} graceMs */
  const send = (graceMs) => socket?.write(`${JSON.stringify({ op: "stop", graceMs })}\n`);
  const connect = () => {
    if (gone) return;
    const attempt = net.connect(at);
    attempt.on("connect", () => {
      socket = attempt;
      if (pendingGraceMs !== undefined) send(pendingGraceMs);
      const lines = createInterface({ input: attempt });
      // The socket's own error handler below covers it; readline passes the error on too.
      lines.on("error", () => {});
      lines.on("line", (line) => {
        try {
          const message = JSON.parse(line);
          if (message?.event === "exit" && typeof message.code === "number") settle(message);
        } catch {
          // Not a message.
        }
      });
    });
    attempt.on("error", () => {
      // Not listening yet; once connected, a broken channel only loses the exit event.
      if (!socket) setTimeout(connect, 20);
    });
    attempt.on("close", () => {
      if (socket === attempt) settle(undefined);
    });
  };
  connect();
  return {
    exit,
    /** @param {number} graceMs */
    stop(graceMs) {
      pendingGraceMs = Math.min(pendingGraceMs ?? graceMs, graceMs);
      send(graceMs);
    },
  };
}

/** @type {Map<string, number>} */
const checked = new Map();

/**
 * A process keeper is alive while a process with its pid runs and started no later than it
 * says, so a reused pid never keeps it alive. A start of 0 falls back to the pid alone.
 * @param {Keeper} keeper
 * @returns {boolean}
 */
export function keeperAlive(keeper) {
  return "group" in keeper ? groupAlive(keeper.group) : pidAlive(keeper.pid, keeper.start);
}

/** Whether any process in process group `group` runs. @param {number} group */
function groupAlive(group) {
  if (!(group > 0)) return false;
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    // EPERM: a process of the group exists but belongs to another user.
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/** @param {number} pid @param {number} start */
const identity = (pid, start) => `${pid}\0${start}`;

/**
 * Check cold lease identities in one POSIX process listing. Only a matching start
 * populates the usual cache. Missing rows, reused pids and helper platforms still
 * take pidAlive's individual path, and every reader still probes the pid itself.
 * @param {{pid: number, start: number}[]} owners
 */
export function checkStarts(owners) {
  if (owners.length < 2 || viaHelper()) return;
  const now = Date.now();
  const cold = owners.filter(({ pid, start }) =>
    pid !== process.pid && Number.isSafeInteger(pid) && pid > 0 && start > 0 && (checked.get(identity(pid, start)) ?? 0) <= now,
  );
  const pids = new Set(cold.map(({ pid }) => pid));
  if (pids.size < 2) return;
  cacheStarts(cold, processStarts([...pids]), now);
}

/** @param {{pid:number, start:number}[]} cold @param {Map<number,number>} starts @param {number} now */
function cacheStarts(cold, starts, now) {
  for (const { pid, start } of cold) {
    const began = starts.get(pid);
    if (began && began <= start + PS_ROUNDING_MS) checked.set(identity(pid, start), now + CHECKED_TTL_MS);
  }
}

/** @param {number} pid @param {number} start */
function pidAlive(pid, start) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EPERM") return false;
  }
  if (!start) return true;
  const key = identity(pid, start);
  const until = checked.get(key);
  if (until !== undefined && until > Date.now()) return true;
  // A process that reused the pid started after the one the keeper names.
  const began = startOf(pid);
  if (began > start + PS_ROUNDING_MS) return false;
  checked.set(key, Date.now() + CHECKED_TTL_MS);
  return true;
}

/**
 * When process `pid` started, in epoch ms, or 0 when it is gone or cannot be read. `ps` prints
 * whole seconds; the helper reads the exact creation time.
 * @param {number} pid
 * @returns {number}
 */
export function startOf(pid) {
  const helper = viaHelper() ? helperPath() : undefined;
  if (helper) {
    try {
      return Number(execFileSync(helper, ["start-time", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim()) || 0;
    } catch {
      return 0;
    }
  }
  return processStarts([pid]).get(pid) ?? 0;
}

/** @param {number[]} pids */
function processStarts(pids) {
  let out;
  try {
    out = execFileSync("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
  } catch {
    return new Map();
  }
  return parseStarts(out);
}

/** @param {string} out */
function parseStarts(out) {
  /** @type {Map<number, number>} */
  const starts = new Map();
  // "  123 Fri Dec 11 09:36:23 2026". ps need not return rows in request order.
  for (const line of out.trim().split("\n")) {
    const m = /^ *(\d+) +\w{3} (\w{3}) +(\d+) (\d+):(\d+):(\d+) (\d+)$/.exec(line.trimEnd());
    if (!m) continue;
    const [, pid, month = "", day, hour, minute, second, year] = m;
    starts.set(Number(pid), Date.UTC(Number(year), MONTHS.indexOf(month) / 3, Number(day), Number(hour), Number(minute), Number(second)));
  }
  return starts;
}

/**
 * Read our priority alongside the child. If a log sample also needs other
 * processes' start times, fetch them with the same ps. Missing rows still
 * go through the usual individual check.
 * @param {{pid:number, start:number}[]} owners
 * @returns {Promise<{pri?:number}>}
 */
export function processSnapshotAsync(owners) {
  const peers = viaHelper() ? [] : owners.filter(({ pid }) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  const now = Date.now();
  const pids = [process.pid, ...peers.map(({ pid }) => pid)];
  const args = ["-o", peers.length ? "pri=,pid=,lstart=" : "pri=", "-p", pids.join(",")];
  return new Promise((resolve) => {
    execFile("ps", args, { encoding: "utf8", timeout: 1_500, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }, (error, out) => {
      if (error) return resolve({});
      if (!peers.length) return resolve(Number.isFinite(Number(out)) ? { pri: Number(out) } : {});
      const pri = Number(new RegExp(`^ *(-?\\d+) +${process.pid} +`, "m").exec(out)?.[1]);
      cacheStarts(peers, parseStarts(out.replace(/^ *-?\d+ +/gm, "")), now);
      resolve(Number.isFinite(pri) ? { pri } : {});
    });
  });
}

/** The scheduler priority `ps` shows for a process macOS runs in the background (darwin-background). */
export const BACKGROUND_PRI = 4;

/** Seconds of CPU time in `ps`'s `[[dd-]hh:]mm:ss[.cc]`. @param {string} text */
function cpuSeconds(text) {
  const [clock = "", days = "0"] = text.split("-").reverse();
  return Number(days) * 86_400 + clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

/**
 * Watches the command that leads process group `pgid` and every process it started, also one
 * that left the group (Playwright starts each browser in its own). The returned function stops
 * watching and gives their peak resident memory, their mean CPU use in cores and the share of
 * looks that found them in the background, or `{}` for a tree that ended before the first look.
 * CPU time is read while a process runs, so one that starts and ends between two looks is missed.
 * While `lift` says so, a process found in the background is put back at normal priority.
 * @param {number} pgid
 * @param {(() => boolean) | undefined} lift
 * @returns {() => TreeUsage}
 */
function watchTree(pgid, lift) {
  const began = performance.now();
  let peakRssKb = 0;
  let endedCpu = 0;
  let looks = 0;
  let throttled = 0;
  let wallMs = 0;
  /** CPU seconds of each process of the tree seen in the last look. @type {Map<number, number>} */
  let tree = new Map([[pgid, 0]]);
  const look = () =>
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,pri=,rss=,time="], { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) return;
      /** @type {Map<number, { parent: number, group: number, pri: number, rssKb: number, cpu: number }>} */
      const all = new Map();
      for (const line of stdout.split("\n")) {
        const [pid, parent, group, pri, rss, time] = line.trim().split(/\s+/);
        if (time) all.set(Number(pid), { parent: Number(parent), group: Number(group), pri: Number(pri), rssKb: Number(rss), cpu: cpuSeconds(time) });
      }
      /** Whether `pid` or a process above it is in the group, or was in the tree at the last look. @param {number} pid */
      const belongs = (pid) => {
        for (let row = all.get(pid); row; pid = row.parent, row = all.get(pid)) {
          if (row.group === pgid || tree.has(pid)) return true;
          if (row.parent === pid) return false;
        }
        return false;
      };
      const members = [...all].filter(([pid]) => belongs(pid));
      const now = new Map(members.map(([pid, row]) => [pid, row.cpu]));
      const rssKb = members.reduce((sum, [, row]) => sum + row.rssKb, 0);
      const inBackground = (/** @type {number} */ pid) => process.platform === "darwin" && all.get(pid)?.pri === BACKGROUND_PRI;
      const slowed = [...now.keys()].filter(inBackground);
      // In the background itself, this process would look late and start its next job there too.
      const toLift = inBackground(process.pid) ? [...slowed, process.pid] : slowed;
      if (toLift.length > 0 && lift?.()) {
        // A process that ended since the look fails here, which changes nothing.
        for (const pid of toLift) execFile("/usr/sbin/taskpolicy", ["-B", "-p", String(pid)], () => {});
      }
      if (now.size === 0) return;
      for (const [pid, cpu] of tree) if (!now.has(pid)) endedCpu += cpu;
      tree = now;
      peakRssKb = Math.max(peakRssKb, rssKb);
      wallMs = performance.now() - began;
      looks++;
      if (slowed.length > 0) throttled++;
    });
  const first = setTimeout(look, lift ? 100 : 1_000);
  const timer = setInterval(look, lift ? 1_000 : 2_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    if (looks === 0) return {};
    const cpu = endedCpu + [...tree.values()].reduce((sum, seconds) => sum + seconds, 0);
    return {
      peakRssMb: Math.round(peakRssKb / 1024),
      avgCores: Number((cpu / (wallMs / 1_000)).toFixed(1)),
      ...(throttled > 0 && { throttled: Number((throttled / looks).toFixed(2)) }),
    };
  };
}
