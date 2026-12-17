// How proctor keeps state in files: each is written whole or not at all, read back only
// when it still has the shape its schema says, and changed in place only under its lease
// so two processes updating it at once do not lose either change.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { acquireWithin, whileBusy } from "./lease.js";

export type Schema = v.GenericSchema;

/** Writes `file` whole: a reader sees the old contents or the new, never part of either. */
export function writeAtomic(file: string, data: string | Uint8Array, { mode }: { mode?: number } = {}): void {
  mkdirSync(path.dirname(file), { recursive: true });
  // Unique across threads, which share a pid, and created only if absent, so no writer
  // ever renames a file another writer still has open.
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: "wx", ...(mode !== undefined && { mode }) });
    // Windows refuses now and then to replace a file another process has open.
    whileBusy(() => renameSync(tmp, file));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** `text` as JSON of `schema`'s shape, or undefined when it is not. */
export function decode<S extends Schema>(schema: S, text: string): v.InferOutput<S> | undefined {
  try {
    const parsed = v.safeParse(schema, JSON.parse(text));
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `file` as JSON of `schema`'s shape, or undefined when it is missing or is not. A file
 * that is there but cannot be read throws, so an update never replaces what it did not read.
 */
export function readJson<S extends Schema>(file: string, schema: S): v.InferOutput<S> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return decode(schema, text);
}

/** How long an update waits for another process's update of the same file before skipping. */
const UPDATE_WAIT_MS = 2_000;

/**
 * Replaces `file` with `change` of what it holds, under `<file>.lock` so concurrent
 * updates apply one after another. Returns false, changing nothing, when another process
 * held the file for longer than `UPDATE_WAIT_MS`: every caller keeps a best-effort record.
 */
export function updateJson<S extends Schema>(
  file: string,
  schema: S,
  change: (current: v.InferOutput<S> | undefined) => v.InferOutput<S>,
): boolean {
  const lock = acquireWithin(`${file}.lock`, UPDATE_WAIT_MS);
  if (!lock.held) return false;
  try {
    writeAtomic(file, JSON.stringify(change(readJson(file, schema))));
    return true;
  } finally {
    lock.release();
  }
}

/** The rows of a JSON-lines file that have `schema`'s shape, newest last; torn or foreign lines are skipped. */
export function jsonLines<S extends Schema>(text: string, schema: S, keep: (line: string) => boolean = () => true): v.InferOutput<S>[] {
  return text.split("\n").flatMap((line) => {
    if (!line || !keep(line)) return [];
    const row = decode(schema, line);
    return row === undefined ? [] : [row];
  });
}
