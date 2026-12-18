// Persistent warm Vitest daemon (`createVitest` over Unix domain socket).
// Keeps Vite's module graph, transformed modules, and worker pool hot in RAM across
// inner-loop `vitest run` / `vitest related` calls, auto-exiting on idle or config change.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import * as v from "valibot";

import { waitForDirChange } from "./lease.js";
import { readJson, writeAtomic } from "./store.ts";

const DaemonMeta = v.object({
  pid: v.number(),
  socketPath: v.string(),
  cwd: v.string(),
  configHash: v.string(),
});
type DaemonMeta = v.InferOutput<typeof DaemonMeta>;

export type VitestDaemonRequest = {
  configHash: string;
  mode: "full" | "related" | "files";
  changedFiles?: string[];
  dirtyFiles?: string[];
  files?: string[];
  passWithNoTests?: boolean;
};

export type VitestDaemonResponse =
  | { type: "done"; exit: number; stdout: string; stderr: string; files: number; ms: number }
  | { type: "restart" }
  | { type: "fallback"; reason: string };

type VitestInstance = {
  config: { related?: string[] };
  watcher?: { unregisterWatcher?: () => void };
  standalone?: () => Promise<void>;
  init?: () => Promise<void>;
  invalidateFile: (filepath: string) => void;
  clearSpecificationsCache?: () => void;
  globTestSpecifications: (filters?: string[]) => Promise<unknown[]>;
  getRelevantTestSpecifications: (filters?: string[]) => Promise<unknown[]>;
  runTestSpecifications: (specs: unknown[], allTestsRun?: boolean) => Promise<{
    testModules: Array<{ ok(): boolean }>;
    unhandledErrors?: unknown[];
  }>;
  close: () => Promise<void>;
};

const DEFAULT_IDLE_MS = 10 * 60_000;
const CONNECT_TIMEOUT_MS = 8_000;

function daemonId(home: string, worktree: string, cwd: string): string {
  return createHash("sha256").update(`${home}\0${worktree}\0${cwd}`).digest("hex").slice(0, 16);
}

function metaDir(home: string): string {
  return path.join(home, "vitest-daemons");
}

function metaFile(home: string, id: string): string {
  return path.join(metaDir(home), `${id}.json`);
}

function socketFile(id: string): string {
  // Keep Unix socket path short (<104 bytes on macOS even when PROCTOR_HOME is a deep temp path).
  return path.join(tmpdir(), `pvd-${id}.sock`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function importVitestNode(cwd: string): Promise<{ createVitest: (...args: unknown[]) => Promise<VitestInstance> } | undefined> {
  const candidates: string[] = [];
  try {
    const req = createRequire(path.join(cwd, "package.json"));
    try {
      candidates.push(req.resolve("vitest/node"));
    } catch {
      const pkg = req.resolve("vitest/package.json");
      candidates.push(path.join(path.dirname(pkg), "dist", "node.js"));
    }
  } catch {
    // Walk up node_modules manually.
    let dir = path.resolve(cwd);
    for (;;) {
      const p = path.join(dir, "node_modules", "vitest", "dist", "node.js");
      if (existsSync(p)) { candidates.push(p); break; }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const file of candidates) {
    try {
      const mod = (await import(pathToFileURL(file).href)) as { createVitest?: (...args: unknown[]) => Promise<VitestInstance> };
      if (typeof mod.createVitest === "function") return { createVitest: mod.createVitest };
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function sendSocketRequest(sockPath: string, req: VitestDaemonRequest): Promise<VitestDaemonResponse> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath);
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      client.destroy();
      fn();
    };
    client.on("connect", () => {
      client.write(`${JSON.stringify(req)}\n`);
    });
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buf.slice(0, nl)) as VitestDaemonResponse;
        finish(() => resolve(parsed));
      } catch (err) {
        finish(() => reject(err));
      }
    });
    client.on("error", (err) => finish(() => reject(err)));
    client.on("close", () => finish(() => reject(new Error("vitest-daemon closed connection"))));
  });
}

function waitForSocketReady(sockPath: string, daemonPid: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const poll = async () => {
      while (Date.now() < deadline) {
        if (existsSync(sockPath)) {
          const ok = await new Promise<boolean>((res) => {
            const s = net.createConnection(sockPath);
            s.once("connect", () => { s.destroy(); res(true); });
            s.once("error", () => { s.destroy(); res(false); });
          });
          if (ok) return resolve(true);
        }
        if (!pidAlive(daemonPid)) return resolve(false);
        await waitForDirChange(path.dirname(sockPath), 40);
      }
      resolve(false);
    };
    void poll();
  });
}

/**
 * Sends a Vitest run request to a persistent warm Vitest daemon, spawning one on demand.
 * Returns `undefined` when the daemon cannot handle this repo/Vitest version so the caller
 * falls back cleanly to spawning `vitest` directly.
 */
export async function runViaVitestDaemon({
  home,
  cliFile,
  worktree,
  cwd,
  configHash,
  maxWorkers,
  req,
  env = process.env,
}: {
  home: string;
  cliFile: string;
  worktree: string;
  cwd: string;
  configHash: string;
  maxWorkers?: number;
  req: Omit<VitestDaemonRequest, "configHash">;
  env?: NodeJS.ProcessEnv;
}): Promise<{ exit: number; stdout: string; stderr: string; files: number; ms: number } | undefined> {
  if (process.platform === "win32") return undefined;
  const id = daemonId(home, worktree, cwd);
  const sockPath = socketFile(id);
  const mPath = metaFile(home, id);

  const startDaemon = async (): Promise<boolean> => {
    rmSync(sockPath, { force: true });
    mkdirSync(metaDir(home), { recursive: true });
    const args = [
      cliFile,
      "vitest-daemon",
      "--socket", sockPath,
      "--meta", mPath,
      "--root", cwd,
      "--config-hash", configHash,
      ...(maxWorkers ? ["--max-workers", String(maxWorkers)] : []),
    ];
    // Run the daemon under Node (Vitest's native runtime).
    const nodeBin = typeof Bun !== "undefined" ? "node" : process.execPath;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(nodeBin, args, {
        cwd,
        detached: true,
        stdio: "ignore",
        env: { ...env, PROCTOR_HOME: home, PROCTOR_JOB: "1" },
      });
      child.unref();
    } catch {
      return false;
    }
    if (!child.pid) return false;
    return waitForSocketReady(sockPath, child.pid, CONNECT_TIMEOUT_MS);
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const meta = readJson(mPath, DaemonMeta);
    let needsSpawn = !meta || meta.configHash !== configHash || !pidAlive(meta.pid) || !existsSync(sockPath);
    if (meta && meta.configHash !== configHash && pidAlive(meta.pid)) {
      try { process.kill(meta.pid, "SIGTERM"); } catch { /* already gone */ }
      needsSpawn = true;
    }
    if (needsSpawn) {
      const ready = await startDaemon();
      if (!ready) return undefined;
    }
    try {
      const resp = await sendSocketRequest(sockPath, { ...req, configHash });
      if (resp.type === "done") return { exit: resp.exit, stdout: resp.stdout, stderr: resp.stderr, files: resp.files, ms: resp.ms };
      if (resp.type === "restart") continue;
      return undefined;
    } catch {
      if (attempt === 0) {
        rmSync(sockPath, { force: true });
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

/** Stops all running warm Vitest daemons registered under `home`. */
export function stopVitestDaemons(home: string): number {
  const dir = metaDir(home);
  if (!existsSync(dir)) return 0;
  let stopped = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    const meta = readJson(p, DaemonMeta);
    if (meta) {
      if (pidAlive(meta.pid)) {
        try { process.kill(meta.pid, "SIGTERM"); stopped++; } catch { /* ignore */ }
      }
      rmSync(meta.socketPath, { force: true });
    }
    rmSync(p, { force: true });
  }
  return stopped;
}

/**
 * Entry point for `proctor vitest-daemon ...`: boots a single persistent `createVitest`
 * instance and serves run requests over a Unix domain socket until idle or killed.
 */
export async function runVitestDaemonServer(argv: string[]): Promise<never> {
  const flagOf = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const sockPath = flagOf("--socket");
  const mPath = flagOf("--meta");
  const root = flagOf("--root");
  const expectedConfigHash = flagOf("--config-hash") ?? "";
  const maxWorkersRaw = flagOf("--max-workers");
  const maxWorkers = maxWorkersRaw ? Number(maxWorkersRaw) : undefined;
  const idleMs = Number(flagOf("--idle-ms")) || DEFAULT_IDLE_MS;

  if (!sockPath || !mPath || !root) process.exit(2);

  const mod = await importVitestNode(root);
  if (!mod) process.exit(3);

  let vitest: VitestInstance;
  try {
    vitest = await mod.createVitest(
      "test",
      {
        root,
        watch: true,
        standalone: true,
        ...(maxWorkers && Number.isFinite(maxWorkers) ? { maxWorkers } : {}),
      },
      { server: { watch: null } },
    );
    if (typeof vitest.standalone === "function") await vitest.standalone();
    else if (typeof vitest.init === "function") await vitest.init();
    vitest.watcher?.unregisterWatcher?.();
  } catch {
    process.exit(3);
  }

  let closing = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let server: net.Server | undefined;

  const cleanupAndExit = async (code = 0) => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearTimeout(idleTimer);
    try { server?.close(); } catch { /* ignore */ }
    rmSync(sockPath, { force: true });
    rmSync(mPath, { force: true });
    try { await vitest.close(); } catch { /* ignore */ }
    process.exit(code);
  };

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { void cleanupAndExit(0); }, idleMs);
    idleTimer.unref?.();
  };
  resetIdle();

  process.on("SIGTERM", () => { void cleanupAndExit(0); });
  process.on("SIGINT", () => { void cleanupAndExit(0); });

  let queue: Promise<void> = Promise.resolve();
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);

  const handleRequest = async (req: VitestDaemonRequest): Promise<VitestDaemonResponse> => {
    resetIdle();
    if (req.configHash !== expectedConfigHash) {
      setTimeout(() => { void cleanupAndExit(0); }, 20);
      return { type: "restart" };
    }
    const t0 = Date.now();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const captureOut = (chunk: string | Uint8Array): boolean => {
      outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };
    const captureErr = (chunk: string | Uint8Array): boolean => {
      errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };

    const toInvalidate = new Set<string>([...(req.dirtyFiles ?? []), ...(req.changedFiles ?? [])]);
    for (const f of toInvalidate) {
      try { vitest.invalidateFile(f); } catch { /* ignore */ }
    }

    process.stdout.write = captureOut as typeof process.stdout.write;
    process.stderr.write = captureErr as typeof process.stderr.write;
    try {
      let specs: unknown[];
      if (req.mode === "related" && req.changedFiles && req.changedFiles.length > 0) {
        vitest.config.related = req.changedFiles;
        specs = await vitest.getRelevantTestSpecifications();
      } else if (req.mode === "files" && req.files && req.files.length > 0) {
        vitest.config.related = undefined;
        vitest.clearSpecificationsCache?.();
        specs = await vitest.globTestSpecifications(req.files);
      } else {
        vitest.config.related = undefined;
        vitest.clearSpecificationsCache?.();
        specs = await vitest.globTestSpecifications();
      }

      if (specs.length === 0) {
        const exit = req.passWithNoTests || req.mode === "related" ? 0 : 1;
        return { type: "done", exit, stdout: outChunks.join(""), stderr: errChunks.join(""), files: 0, ms: Date.now() - t0 };
      }

      const res = await vitest.runTestSpecifications(specs, true);
      const passed = res.testModules.every((m) => m.ok()) && !(res.unhandledErrors && res.unhandledErrors.length > 0);
      process.exitCode = 0;
      return {
        type: "done",
        exit: passed ? 0 : 1,
        stdout: outChunks.join(""),
        stderr: errChunks.join(""),
        files: specs.length,
        ms: Date.now() - t0,
      };
    } catch (err) {
      return { type: "fallback", reason: err instanceof Error ? err.message : String(err) };
    } finally {
      process.stdout.write = origOutWrite;
      process.stderr.write = origErrWrite;
      process.exitCode = 0;
    }
  };

  rmSync(sockPath, { force: true });
  server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let req: VitestDaemonRequest;
      try {
        req = JSON.parse(line) as VitestDaemonRequest;
      } catch {
        conn.end(`${JSON.stringify({ type: "fallback", reason: "bad-json" })}\n`);
        return;
      }
      queue = queue.then(async () => {
        const resp = await handleRequest(req);
        try { conn.end(`${JSON.stringify(resp)}\n`); } catch { /* client gone */ }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(sockPath, () => resolve());
  });
  writeAtomic(mPath, JSON.stringify({ pid: process.pid, socketPath: sockPath, cwd: root, configHash: expectedConfigHash } satisfies DaemonMeta));

  // Keep process alive while server listens.
  await new Promise(() => {});
  process.exit(0);
}
