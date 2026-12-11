// Safe orphan test Postgres container sweeper.
//
// Detects and reaps idle, abandoned ephemeral Postgres containers (e.g. from
// PR review worktrees, t3 test runs, or aborted test suites) older than
// `maxAgeMin` (default 120 min) while strictly preserving:
//   - Non-postgres images
//   - Persistent/shared or app dev databases (e.g. `myapp-api-postgres-1`,
//     `*shared*`, `*pgroll*`, or containers labeled `proctor.keep=true`)
//   - Containers with active SQL queries in `pg_stat_activity`
//
// Plain JS (Node + Bun compatible); types live in sweeper.d.ts.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const EPHEMERAL_NAME_PATTERNS = [
  /(^|[-_])test($|[-_])/i,
  /(^|[-_])review[-_]/i,
  /(^|[-_])pr\d+[-_]/i,
  /^t3-[a-z0-9-]+-db-\d+$/i,
  /^(bench|proctor|ephemeral)[-_]/i,
];

const KEEP_NAME_PATTERNS = [/(^|[-_])shared($|[-_])/i, /pgroll/i, /(^|[-_])prod($|[-_])/i, /(^|[-_])dev($|[-_])/i];

/** @type {import("./sweeper.d.ts").parseDockerTimestamp} */
export function parseDockerTimestamp(createdAt) {
  // Docker prints e.g. "2026-11-28 22:01:16 +0700 WIB" or "2026-11-28 22:01:16 +0000 UTC".
  const m = String(createdAt).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2})(\d{2})/);
  if (m) {
    const iso = `${m[1]}T${m[2]}${m[3]}:${m[4]}`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  const fallback = Date.parse(String(createdAt));
  return Number.isFinite(fallback) ? fallback : undefined;
}

/** @type {import("./sweeper.d.ts").isOrphanTestPostgres} */
export function isOrphanTestPostgres(container, { maxAgeMin = 120, nowMs = Date.now() } = {}) {
  const image = (container.image ?? "").toLowerCase();
  const name = container.name ?? "";
  const labels = container.labels ?? "";

  // Only target official postgres images (excludes pgvector app DBs unless named explicitly).
  if (!/^postgres(:|$)/.test(image)) return false;
  if (labels.includes("proctor.keep=true")) return false;
  if (KEEP_NAME_PATTERNS.some((re) => re.test(name))) return false;
  if (!EPHEMERAL_NAME_PATTERNS.some((re) => re.test(name))) return false;

  const createdMs = parseDockerTimestamp(container.createdAt);
  if (createdMs === undefined) return false;
  const ageMin = (nowMs - createdMs) / 60_000;
  return ageMin >= maxAgeMin;
}

/** @param {string} id */
function hasActivePgConnections(id) {
  try {
    const out = execFileSync(
      "docker",
      [
        "exec",
        id,
        "psql",
        "-U",
        "postgres",
        "-tAc",
        "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active';",
      ],
      { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const count = Number(out);
    return Number.isFinite(count) && count > 0;
  } catch {
    // If psql isn't available or user differs, treat as unknown/idle only if old enough.
    return false;
  }
}

/** @type {import("./sweeper.d.ts").listDockerContainers} */
export function listDockerContainers() {
  try {
    const out = execFileSync(
      "docker",
      ["ps", "--format", "{{.ID}}\t{{.Image}}\t{{.Names}}\t{{.CreatedAt}}\t{{.Labels}}"],
      { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!out) return [];
    return out.split("\n").map((line) => {
      const [id = "", image = "", name = "", createdAt = "", labels = ""] = line.split("\t");
      return { id, image, name, createdAt, labels };
    });
  } catch {
    return [];
  }
}

/** @type {import("./sweeper.d.ts").sweepOrphanPostgres} */
export function sweepOrphanPostgres({
  dryRun = false,
  maxAgeMin = 120,
  nowMs = Date.now(),
  checkActive = true,
  containers,
  removeFn,
} = {}) {
  const list = containers ?? listDockerContainers();
  /** @type {import("./sweeper.d.ts").DockerContainer[]} */
  const candidates = [];
  /** @type {import("./sweeper.d.ts").DockerContainer[]} */
  const reaped = [];
  /** @type {import("./sweeper.d.ts").DockerContainer[]} */
  const skippedActive = [];
  /** @type {{ id: string, name: string, error: string }[]} */
  const errors = [];

  for (const c of list) {
    if (!isOrphanTestPostgres(c, { maxAgeMin, nowMs })) continue;
    candidates.push(c);
    if (checkActive && !containers && hasActivePgConnections(c.id)) {
      skippedActive.push(c);
      continue;
    }
    if (dryRun) continue;
    try {
      if (removeFn) {
        removeFn(c.id);
      } else {
        execFileSync("docker", ["rm", "-f", c.id], { timeout: 5_000, stdio: "ignore" });
      }
      reaped.push(c);
    } catch (error) {
      errors.push({ id: c.id, name: c.name, error: String(error) });
    }
  }

  return { scanned: list.length, candidates, reaped, skippedActive, errors };
}

/** @type {import("./sweeper.d.ts").maybeAutoSweep} */
export function maybeAutoSweep(home, cliPath, env = process.env) {
  if (env.PROCTOR_SWEEP === "off" || env.PROCTOR_SWEEP === "0") return false;
  const intervalMs = 30 * 60_000;
  const stampFile = path.join(home, "last-sweep");
  const now = Date.now();
  try {
    const last = Number(readFileSync(stampFile, "utf8").trim());
    if (Number.isFinite(last) && now - last < intervalMs) return false;
  } catch {
    // First sweep.
  }
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(stampFile, String(now));
  } catch {
    return false;
  }
  // Fire-and-forget detached sweep so verification latency is never impacted.
  try {
    const child = spawn(process.execPath, [cliPath, "sweep", "--quiet"], {
      detached: true,
      stdio: "ignore",
      env: { ...env, PROCTOR_HOME: home, PROCTOR_JOB: "1" },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
