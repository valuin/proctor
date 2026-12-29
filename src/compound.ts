// Parallel + per-step cached + fail-fast runner for compound `&&` verification scripts.
// Only strictly read-only static checkers parallelize; any mutating/emitting/unknown step is a barrier.
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

import { casKeyFromSnapshot, MAX_VERDICT_STREAM_BYTES, readVerdict, type VerdictKey, type WorktreeSnap, writeVerdict } from "./cas.ts";
import { hasHooks, readPackage, tokenizeSimpleCommand, splitEnvWords } from "./command.ts";
import type { CasMode, GateTier } from "./config.ts";
import { runtimeVersionOf, worktreeSnapshot } from "./hash.ts";
import { inFamily, type Invocation, invocationOf, isLauncher, isPackageManager, plainScript } from "./invocation.ts";
import { qosLift } from "./pressure.ts";
import { type Arm, commandFor, type GitPlace } from "./runs.ts";
import { spawnTree, type Tree } from "./tree.js";

export type CompoundStep = { argv: string[]; env: Record<string, string>; pure: boolean };
type CompoundStage = { kind: "parallel"; steps: CompoundStep[] } | { kind: "barrier"; step: CompoundStep };
export type CompoundPlan = { script: string; stages: CompoundStage[]; totalSteps: number };

/** Splits a shell `&&` chain outside quotes; returns undefined on pipes, `||`, `;`, redirections, subshells, or newlines. */
export function splitAndChain(script: string): string[] | undefined {
  const s = script.trim();
  if (!s || /[\n\r|;<>`$()]/.test(s)) return undefined;
  const segments: string[] = [];
  let cur = "", quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i];
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "\\" && i + 1 < s.length) {
      cur += ch + s[++i];
    } else if (ch === "&") {
      if (s[i + 1] !== "&" || !cur.trim()) return undefined;
      segments.push(cur.trim());
      cur = "";
      i++;
    } else {
      cur += ch;
    }
  }
  if (quote || !cur.trim()) return undefined;
  segments.push(cur.trim());
  return segments.length >= 2 ? segments : undefined;
}

const MUTATING_FLAGS = new Set([
  "--fix", "--fix-suggestions", "--fix-dangerously", "--fix-dry-run", "--write", "-w",
  "--apply", "--apply-unsafe", "-U", "--update-all", "-i", "--interactive",
  "--watch", "--hot", "--ui", "--help", "-h", "--version",
]);

/** True ONLY for known strictly read-only static verification commands. */
export function isPureReadOnlyCheck({ argv, launches }: Invocation): boolean {
  if (!launches || argv.some((a) => MUTATING_FLAGS.has(a) || a.startsWith("--output-file") || a === "-o")) return false;
  const bin = launches.tool;
  const args = argv.slice(launches.at + 1);
  if (bin === "oxlint" || bin === "eslint" || bin === "knip") return true;
  if (bin === "oxfmt") return args.includes("--check") || args.includes("-c");
  if (bin === "prettier") return args.includes("--check") || args.includes("-l") || args.includes("--list-different");
  if (bin === "tsc" || bin === "tsgo" || bin === "tsrs") {
    return args.includes("--noEmit") && !args.includes("--build") && !args.includes("-b") && !args.includes("--incremental");
  }
  if (bin === "biome") return args[0] === "check" || args[0] === "lint" || args[0] === "ci";
  return (bin === "ast-grep" || bin === "sg") && args[0] === "scan";
}

/** Words the shell acts on itself. As a program of its own, `cd` would change nothing and `export` wouldn't start. */
const SHELL_WORDS = new Set([
  "cd", "pushd", "popd", "export", "unset", "source", ".", "eval", "exec", "set", "shopt", "exit", "return", "trap", "umask", "ulimit",
  "alias", "unalias", "read", "command", "builtin", "local", "declare", "typeset", "readonly", "wait", "shift", ":", "!", "{", "[[",
  "if", "for", "while", "until", "case", "function",
]);

/** One step's words, or undefined when only a shell can run it. */
function parseStepTokens(raw: string): { env: Record<string, string>; argv: string[] } | undefined {
  const tokens = tokenizeSimpleCommand(raw);
  if (!tokens?.length) return undefined;
  const { env, argv } = splitEnvWords(tokens);
  return argv[0] !== undefined && !SHELL_WORDS.has(argv[0]) ? { env, argv } : undefined;
}

/** Expands a `bun run <check|lint|typecheck|format>` `&&` chain into parallel pure stages and sequential barriers. */
export function expandCompoundCheck({ inv, cwd }: { inv: Invocation; cwd: string }): CompoundPlan | undefined {
  if (inv.exe !== "bun" || inv.argv.length !== 3) return undefined;
  const scriptName = plainScript(inv);
  if (!scriptName || !(scriptName === "knip" || ["check", "lint", "typecheck", "format"].some((f) => inFamily(scriptName, f)))) return undefined;
  const pkg = readPackage(cwd);
  if (!pkg?.scripts || typeof pkg.scripts[scriptName] !== "string" || !splitAndChain(pkg.scripts[scriptName])) return undefined;

  const flatten = (name: string, inheritedEnv: Record<string, string>, seen: Set<string>): CompoundStep[] | undefined => {
    if (seen.size > 4 || hasHooks(pkg, name)) return undefined;
    const body = pkg.scripts?.[name];
    if (typeof body !== "string") return undefined;
    const segments = splitAndChain(body);
    if (!segments) {
      const single = parseStepTokens(body);
      if (!single) return undefined;
      return [{ argv: single.argv, env: { ...inheritedEnv, ...single.env }, pure: isPureReadOnlyCheck(invocationOf(single.argv)) }];
    }
    const nextSeen = new Set([...seen, name]);
    const out: CompoundStep[] = [];
    for (const seg of segments) {
      const parsed = parseStepTokens(seg);
      if (!parsed) return undefined;
      const mergedEnv = { ...inheritedEnv, ...parsed.env };
      const segInv = invocationOf(parsed.argv);
      const sub = isPackageManager(segInv.exe) && segInv.argv.length === 3 ? plainScript(segInv) : undefined;
      if (sub && typeof pkg.scripts?.[sub] === "string" && !nextSeen.has(sub)) {
        const nested = flatten(sub, mergedEnv, nextSeen);
        if (nested) { out.push(...nested); continue; }
      }
      out.push({ argv: parsed.argv, env: mergedEnv, pure: isPureReadOnlyCheck(segInv) });
    }
    return out;
  };

  const steps = flatten(scriptName, {}, new Set());
  if (!steps) return undefined;
  const stages: CompoundStage[] = [];
  let pureRun: CompoundStep[] = [];
  const flush = () => {
    if (pureRun.length >= 2) stages.push({ kind: "parallel", steps: pureRun });
    else if (pureRun.length === 1) stages.push({ kind: "barrier", step: pureRun[0]! });
    pureRun = [];
  };
  for (const step of steps) {
    if (step.pure) pureRun.push(step);
    else { flush(); stages.push({ kind: "barrier", step }); }
  }
  flush();
  return stages.some((st) => st.kind === "parallel") ? { script: scriptName, stages, totalSteps: steps.length } : undefined;
}

export function resolveScriptCommand(argv: string[], cwd: string): string[] {
  const bin = argv[0];
  if (!bin || bin.includes("/") || bin.includes("\\")) return argv;
  const inv = invocationOf(argv);
  if (isPackageManager(inv.exe) || isLauncher(inv.exe)) return argv;
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (let dir = path.resolve(cwd); ; ) {
    const candidate = path.join(dir, "node_modules", ".bin", `${bin}${ext}`);
    if (existsSync(candidate)) return [candidate, ...argv.slice(1)];
    const parent = path.dirname(dir);
    if (parent === dir) return argv;
    dir = parent;
  }
}

function scriptPathEnv(cwd: string, baseEnv: NodeJS.ProcessEnv): string {
  const bins: string[] = [];
  for (let dir = path.resolve(cwd); ; ) {
    const cand = path.join(dir, "node_modules", ".bin");
    if (existsSync(cand)) bins.push(cand);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return bins.length ? `${bins.join(path.delimiter)}${baseEnv.PATH ? path.delimiter + baseEnv.PATH : ""}` : (baseEnv.PATH ?? "");
}

type StepOutcome = { step: CompoundStep; exit: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; ms: number; cached: boolean; casKey?: VerdictKey };

async function runCapturedStep(argv: string[], cwd: string, env: NodeJS.ProcessEnv, activeTrees: Set<Tree>) {
  const started = Date.now();
  const tree = spawnTree(argv, { cwd, env, stdio: "pipe", usage: false, lift: qosLift() });
  activeTrees.add(tree);
  const out: Buffer[] = [], err: Buffer[] = [];
  let outN = 0, errN = 0;
  tree.stdout?.on("data", (c: Buffer) => { if (outN + c.length <= MAX_VERDICT_STREAM_BYTES) { out.push(c); outN += c.length; } });
  tree.stderr?.on("data", (c: Buffer) => { if (errN + c.length <= MAX_VERDICT_STREAM_BYTES) { err.push(c); errN += c.length; } });
  try {
    const { code, signal } = await tree.exited;
    return { code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err), ms: Date.now() - started };
  } finally {
    activeTrees.delete(tree);
  }
}

export async function executeCompoundPlan({
  plan, cwd, place, role, arm, tier, casMode, casDir, verifying, baseEnv, initialSnapshot,
}: {
  plan: CompoundPlan; cwd: string; place: GitPlace; role: "fg" | "bg"; arm: Arm; tier: GateTier;
  casMode: CasMode; casDir: string; verifying: boolean; baseEnv: NodeJS.ProcessEnv; initialSnapshot?: WorktreeSnap;
}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; hitSteps: number; ranSteps: number; postSnapshot?: WorktreeSnap }> {
  const activeTrees = new Set<Tree>();
  let gotSignal: NodeJS.Signals | null = null;
  const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (sig: NodeJS.Signals) => { gotSignal = sig; for (const t of activeTrees) t.stop(sig); };
  for (const sig of forwarded) process.on(sig, onSignal);

  const replaying = (casMode === "on" || casMode === "force") && !verifying && tier !== "gate";
  const storing = casMode !== "off" && tier !== "gate";
  const pathEnv = scriptPathEnv(cwd, baseEnv);
  const allStdout: Buffer[] = [], allStderr: Buffer[] = [];
  let hitSteps = 0, ranSteps = 0, snapshot = initialSnapshot, lastPostSnap: WorktreeSnap | undefined;
  let finalCode: number | null = 0, finalSignal: NodeJS.Signals | null = null;

  const emit = (o: StepOutcome) => {
    if (o.stdout.length) { process.stdout.write(o.stdout); allStdout.push(o.stdout); }
    if (o.stderr.length) { process.stderr.write(o.stderr); allStderr.push(o.stderr); }
  };

  try {
    for (const stage of plan.stages) {
      if (gotSignal) break;
      if (stage.kind === "barrier") {
        const { step } = stage;
        const res = await runCapturedStep(commandFor(resolveScriptCommand(step.argv, cwd), role, arm), cwd, { ...baseEnv, PATH: pathEnv, ...step.env }, activeTrees);
        ranSteps++;
        snapshot = lastPostSnap = undefined;
        emit({ step, exit: res.code, signal: res.signal, stdout: res.stdout, stderr: res.stderr, ms: res.ms, cached: false });
        if (res.signal || res.code !== 0) { finalCode = res.code; finalSignal = res.signal; break; }
        continue;
      }

      snapshot ??= await worktreeSnapshot(place.worktree, baseEnv, place);
      const stepPlans = await Promise.all(stage.steps.map(async (step) => {
        const resolved = resolveScriptCommand(step.argv, cwd);
        const stepInv = invocationOf(step.argv);
        const stepEnv = { ...baseEnv, PATH: pathEnv, ...step.env };
        // Key with caller env (before jobEnv adds GOMEMLIMIT/GOMAXPROCS) so standalone runs share verdicts.
        const keyEnv = { ...process.env, ...step.env };
        let casKey: VerdictKey | undefined;
        if (replaying || storing) {
          const runtime = await runtimeVersionOf(resolved[0] ?? step.argv[0] ?? "", { exe: stepInv.exe, env: keyEnv });
          casKey = casKeyFromSnapshot({ inv: stepInv, cwd, place, tier, env: keyEnv, runtime, snapshot: snapshot! });
        }
        return { step, resolved, stepEnv, casKey, hit: casKey && replaying ? readVerdict(casDir, casKey) : undefined };
      }));

      const outcomes: (StepOutcome | undefined)[] = new Array(stepPlans.length);
      const toRun: number[] = [];
      for (let i = 0; i < stepPlans.length; i++) {
        const sp = stepPlans[i]!;
        if (sp.hit) {
          hitSteps++;
          outcomes[i] = { step: sp.step, exit: 0, signal: null, stdout: sp.hit.stdout, stderr: sp.hit.stderr, ms: 0, cached: true, casKey: sp.casKey };
        } else toRun.push(i);
      }

      let abortedByFailFast = false, firstFailureIdx = -1;
      if (toRun.length > 0) {
        const maxConc = Math.max(2, Math.min(toRun.length, Math.floor(availableParallelism() / 2)));
        let nextIdx = 0;
        await Promise.all(Array.from({ length: maxConc }, async () => {
          while (nextIdx < toRun.length && !gotSignal && !abortedByFailFast) {
            const idx = toRun[nextIdx++]!;
            const sp = stepPlans[idx]!;
            const res = await runCapturedStep(commandFor(sp.resolved, role, arm), cwd, sp.stepEnv, activeTrees);
            ranSteps++;
            const killedSibling = abortedByFailFast && res.signal === "SIGTERM";
            outcomes[idx] = { step: sp.step, exit: res.code, signal: res.signal, stdout: res.stdout, stderr: res.stderr, ms: res.ms, cached: false, casKey: sp.casKey };
            if (!killedSibling && (res.signal || res.code !== 0)) {
              if (firstFailureIdx < 0 || idx < firstFailureIdx) firstFailureIdx = idx;
              if (tier !== "gate" && !abortedByFailFast) {
                abortedByFailFast = true;
                for (const t of activeTrees) t.stop("SIGTERM");
              }
            }
          }
        }));
      }

      const passing = outcomes.filter((o): o is StepOutcome => Boolean(o && !o.cached && o.exit === 0 && !o.signal && o.casKey));
      if (storing && passing.length > 0 && !gotSignal) {
        const postSnap = await worktreeSnapshot(place.worktree, baseEnv, place);
        lastPostSnap = postSnap;
        if (postSnap.treeHash === snapshot.treeHash && postSnap.head === snapshot.head && postSnap.ignoredHash === snapshot.ignoredHash) {
          for (const o of passing) {
            writeVerdict(casDir, o.casKey!, { cmd: o.step.argv.join(" "), repo: place.repo, tier, exit: 0, ms: o.ms, stdout: o.stdout, stderr: o.stderr });
          }
        }
      }

      if (firstFailureIdx >= 0) {
        for (let i = 0; i < outcomes.length; i++) {
          const o = outcomes[i];
          if (o && (i === firstFailureIdx || (o.exit === 0 && !o.signal))) emit(o);
        }
        finalCode = outcomes[firstFailureIdx]!.exit;
        finalSignal = outcomes[firstFailureIdx]!.signal;
        break;
      }
      for (const o of outcomes) if (o) emit(o);
    }
  } finally {
    for (const sig of forwarded) process.off(sig, onSignal);
  }
  return { code: gotSignal ? null : finalCode, signal: gotSignal ?? finalSignal, stdout: Buffer.concat(allStdout), stderr: Buffer.concat(allStderr), hitSteps, ranSteps, postSnapshot: lastPostSnap };
}
