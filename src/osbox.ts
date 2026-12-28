// OSBox evidence for a report. Each trace names a remote attempt. Several
// attempts can occupy the same paid sandbox at the same time.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { jsonLines } from "./store.ts";

const text = v.optional(v.string());
const Event = v.object({
  at: v.string(), kind: v.picklist(["lease", "release", "pause", "down", "gone", "up"]),
  runId: text, attemptId: text, slot: v.number(), cachedSandboxId: text, id: text, replaced: text,
  ms: v.optional(v.number()), steal: v.optional(v.number()), dedicated: v.optional(v.boolean()),
  osbox: v.optional(v.object({ digest: text, revision: text })), templateVersion: text,
});
type Event = v.InferOutput<typeof Event>;

export type Lease = {
  start: number; end: number; box: string; attemptId: string; build: string; template: string;
  steal?: number; dedicated?: boolean;
};
type Window = { since: number; until: number; idleMs: number };
type Interval = { start: number; end: number };

/** Union of time on one physical billing unit, clipped to the reporting window. */
function covered(intervals: Interval[], { since, until }: Window) {
  let through = since;
  let ms = 0;
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    ms += Math.max(0, Math.min(end, until) - Math.max(start, through));
    through = Math.max(through, end);
  }
  return ms;
}

function eventsIn(dir: string, window: Window) {
  const events: Event[] = [];
  let files = 0;
  let unreadable = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return { events, files, unreadable: (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : 1 };
  }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    const day = Date.parse(name.slice(0, 10));
    if (day + 86_400_000 < window.since || day >= window.until + 86_400_000) continue;
    try {
      for (const event of jsonLines(readFileSync(path.join(dir, name), "utf8"), Event)) events.push(event);
      files++;
    } catch {
      unreadable++;
    }
  }
  return { events: events.sort((a, b) => a.at.localeCompare(b.at)), files, unreadable };
}

/** An undefined set means a legacy split logged only the parent run ID.
 * A normal job always has to match both IDs. */
export function matchLeases(dir: string | undefined, traces: Map<string, Set<string> | undefined>, window: Window) {
  const { events, files, unreadable } = dir && traces.size ? eventsIn(dir, window) : { events: [], files: 0, unreadable: 0 };
  const starts = new Map<string, Event>();
  const matched = new Map<string, Lease[]>();
  const stops = new Map<string, number[]>();
  const occupied = new Map<string, Interval[]>();
  const seen = new Set<string>();
  let missingBox = 0;
  for (const event of events) {
    const { kind, runId, attemptId, slot, ms } = event;
    const end = Date.parse(event.at);
    if (!Number.isFinite(end)) continue;
    if (kind !== "lease" && kind !== "release") {
      const id = kind === "up" ? event.replaced : event.id;
      if (id) {
        const times = stops.get(id) ?? [];
        times.push(end);
        stops.set(id, times);
      }
      continue;
    }
    const key = `${runId}/${attemptId}/${slot}`;
    if (kind === "lease") {
      if (runId && attemptId && traces.has(runId)) starts.set(key, event);
      continue;
    }
    if (ms === undefined || ms < 0) continue;
    const start = end - ms;
    const box = event.cachedSandboxId;
    if (box) {
      const intervals = occupied.get(box) ?? [];
      intervals.push({ start, end });
      occupied.set(box, intervals);
    }
    // Leases from other clients may have no Proctor trace, but still occupy the box.
    if (!runId || !attemptId || seen.has(key + "/" + end)) continue;
    seen.add(key + "/" + end);
    const ids = traces.get(runId);
    if (!traces.has(runId) || (ids && !ids.has(attemptId))) continue;
    const lease = starts.get(key);
    starts.delete(key);
    const rows = matched.get(runId) ?? [];
    if (!box) missingBox++;
    rows.push({
      start, end, attemptId, box: box ?? "", steal: lease?.steal, dedicated: event.dedicated,
      build: event.osbox?.digest ?? event.osbox?.revision ?? "unknown",
      template: event.templateVersion ?? "unknown",
    });
    matched.set(runId, rows);
  }

  // Model at most one idle timeout after each release, stopping early on an
  // observed pause or destruction. Never bill other callers' leases as idle.
  const boxes = new Map<string, Lease[]>();
  for (const lease of [...matched.values()].flat()) {
    if (!lease.box) continue;
    const leases = boxes.get(lease.box) ?? [];
    leases.push(lease);
    boxes.set(lease.box, leases);
  }
  let activeMs = 0;
  let estimatedIdleMs = 0;
  for (const [box, leases] of boxes) {
    const busy = occupied.get(box)!;
    activeMs += covered(leases, window);
    const tails = leases.map(({ end }) => ({
      start: end, end: Math.min(end + window.idleMs, stops.get(box)?.find((at) => at >= end) ?? Infinity),
    }));
    estimatedIdleMs += covered([...busy, ...tails], window) - covered(busy, window);
  }
  return { matched, files, unreadable, missingBox, boxes: boxes.size, activeMs, estimatedIdleMs };
}
