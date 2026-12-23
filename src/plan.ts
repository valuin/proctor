// Asks a repository's planner what a run would do before it queues or goes to a host. A package
// names one per script in its `proctor.plan`: a cheap command that takes the run's own arguments
// and ends its stdout with a line of JSON.
//
//   {"run": false, "reason": "all 277 tests proven"}
//   {"run": true, "script": "e2e:isolated", "tests": ["[desktop] › login.e2e.ts › signs in"]}
//
// With `tests`, `script` is the one that runs them. A planner that fails or says anything else
// leaves the run as it was: a plan saves work and never decides a failure.
import { spawnSync } from "node:child_process";

import * as v from "valibot";

import { forwardedAfter } from "./command.ts";
import type { Invocation } from "./invocation.ts";
import { decode } from "./store.ts";

const TIMEOUT_MS = 120_000;

const Plan = v.object({
  run: v.boolean(),
  reason: v.optional(v.string()),
  script: v.optional(v.string()),
  tests: v.optional(v.array(v.string())),
});
export type Plan = v.InferOutput<typeof Plan>;

export function planOf({ argv, script }: Invocation, plans: Record<string, string | undefined> | undefined, cwd: string): Plan | undefined {
  const command = script && plans?.[script.name];
  if (!command) return undefined;
  const asked = spawnSync("sh", ["-c", `${command} "$@"`, script.name, ...forwardedAfter(argv, script.at + 1)], {
    cwd,
    // The planner's own checks pass straight through the shims.
    env: { ...process.env, PROCTOR_JOB: "1" },
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 16 << 20,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return asked.status === 0 ? decode(Plan, asked.stdout.trim().split("\n").at(-1) ?? "") : undefined;
}
