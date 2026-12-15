import { expect, test } from "bun:test";

import { isOrphanTestPostgres, parseDockerTimestamp, sweepOrphanPostgres } from "../src/sweeper.ts";

const NOW = Date.parse("2026-11-29T17:30:00+07:00");

test("parseDockerTimestamp parses Docker CreatedAt format with timezone", () => {
  expect(parseDockerTimestamp("2026-11-28 22:01:16 +0700 WIB")).toBe(Date.parse("2026-11-28T22:01:16+07:00"));
  expect(parseDockerTimestamp("2026-11-29 10:00:00 +0000 UTC")).toBe(Date.parse("2026-11-29T10:00:00+00:00"));
  expect(parseDockerTimestamp("not-a-date")).toBeUndefined();
});

test("isOrphanTestPostgres targets old ephemeral test/review Postgres containers only", () => {
  const cases = [
    // Orphaned test/review containers (>2h old) -> MUST reap
    {
      c: { id: "1", image: "postgres:17", name: "myapp-208-test", createdAt: "2026-11-28 22:01:16 +0700 WIB" },
      want: true,
    },
    {
      c: { id: "2", image: "postgres:17", name: "myapp-pr158-zdv2en", createdAt: "2026-11-27 20:03:09 +0700 WIB" },
      want: true,
    },
    {
      c: { id: "3", image: "postgres:17-alpine", name: "shop-review-r9jw5a", createdAt: "2026-11-27 20:02:26 +0700 WIB" },
      want: true,
    },
    {
      c: {
        id: "4",
        image: "postgres:17-alpine",
        name: "t3-75c68820-0e9217f388799664-db-1",
        createdAt: "2026-11-26 03:31:06 +0700 WIB",
      },
      want: true,
    },
    // Young container (<2h old) -> MUST NOT reap
    {
      c: { id: "5", image: "postgres:17", name: "myapp-new-test", createdAt: "2026-11-29 17:00:00 +0700 WIB" },
      want: false,
    },
    // Non-test app DBs & shared PgRoll daemons -> MUST NOT reap
    {
      c: {
        id: "6",
        image: "pgvector/pgvector:pg18",
        name: "myapp-api-postgres-1",
        createdAt: "2026-11-26 03:31:06 +0700 WIB",
      },
      want: false,
    },
    {
      c: { id: "7", image: "postgres:17", name: "myapp-pg17-shared", createdAt: "2026-11-26 03:31:06 +0700 WIB" },
      want: false,
    },
    {
      c: { id: "8", image: "postgres:17", name: "pgroll-lease-test", createdAt: "2026-11-26 03:31:06 +0700 WIB" },
      want: false,
    },
    {
      c: {
        id: "9",
        image: "postgres:17",
        name: "myapp-208-test",
        createdAt: "2026-11-26 03:31:06 +0700 WIB",
        labels: "proctor.keep=true",
      },
      want: false,
    },
    {
      c: { id: "10", image: "redis:latest", name: "myapp-test-redis", createdAt: "2026-11-26 03:31:06 +0700 WIB" },
      want: false,
    },
  ];
  for (const { c, want } of cases) {
    expect(isOrphanTestPostgres(c, { maxAgeMin: 120, nowMs: NOW })).toBe(want);
  }
});

test("sweepOrphanPostgres supports dry-run and invokes removeFn only for candidates", () => {
  const containers = [
    { id: "old1", image: "postgres:17", name: "myapp-208-test", createdAt: "2026-11-28 22:01:16 +0700 WIB" },
    { id: "keep1", image: "postgres:17", name: "myapp-pg17-shared", createdAt: "2026-11-28 22:01:16 +0700 WIB" },
  ];
  const dryRemoved: string[] = [];
  const dry = sweepOrphanPostgres({
    dryRun: true,
    maxAgeMin: 120,
    nowMs: NOW,
    containers,
    removeFn: (id) => dryRemoved.push(id),
  });
  expect(dry.candidates.map((c) => c.id)).toEqual(["old1"]);
  expect(dry.reaped).toEqual([]);
  expect(dryRemoved).toEqual([]);

  const removed: string[] = [];
  const live = sweepOrphanPostgres({
    dryRun: false,
    maxAgeMin: 120,
    nowMs: NOW,
    containers,
    removeFn: (id) => removed.push(id),
  });
  expect(live.reaped.map((c) => c.id)).toEqual(["old1"]);
  expect(removed).toEqual(["old1"]);
});
