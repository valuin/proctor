import type { GateTier } from "./cas.d.ts";
import type { GitPlace } from "./runs.d.ts";

export type FileTrace = {
  v: 1;
  file: string;
  files: string[];
  missing: string[];
  dirs: string[];
  untraceable: string | null;
};

export type FileVerdict = {
  v: 1;
  key: string;
  file: string;
  repo?: string;
  exit: 0;
  ms: number;
  tests: number;
  assertions: number;
  skipped: number;
  at: string;
};

export type JunitFileResult = {
  file: string;
  tests: number;
  assertions: number;
  failures: number;
  errors: number;
  skipped: number;
  ms: number;
  passed: boolean;
};

export declare function rtsModeOf(env?: NodeJS.ProcessEnv): "on" | "off";

export declare class FileHasher {
  worktree: string;
  fileHashes: Map<string, string | null>;
  fileMtimes: Map<string, number | null>;
  dirHashes: Map<string, string | null>;
  constructor(worktree: string);
  hashFile(rel: string): string | null;
  exists(rel: string): boolean;
  mtimeMs(rel: string): number | null;
  hashDir(rel: string): string | null;
}

export declare function computeBaseContextHash(args: {
  worktree: string;
  cwd: string;
  bunBin: string;
  keyFlags: string[];
  runner?: import("./bun-test.d.ts").TestRunner;
  env?: NodeJS.ProcessEnv;
  hasher: FileHasher;
}): Promise<string>;

export declare function computeTraceVerdictKey(args: {
  baseContextHash: string;
  trace: FileTrace;
  hasher: FileHasher;
}): string | undefined;

export declare function readFileTrace(casDir: string, repoId: string, relFile: string): FileTrace | undefined;
export declare function writeFileTrace(casDir: string, repoId: string, trace: FileTrace): boolean;
export declare function readFileVerdict(casDir: string, verdictKey: string): FileVerdict | undefined;
export declare function writeFileVerdict(
  casDir: string,
  verdictKey: string,
  verdict: Omit<FileVerdict, "v" | "key" | "at"> & { at?: string },
): boolean;
export declare function dropFileVerdict(casDir: string, verdictKey: string): void;
export declare function claimFileKey(casDir: string, verdictKey: string): { leader: boolean; holder?: number };
export declare function releaseFileKey(casDir: string, verdictKey: string): void;
export declare function traceStableAcrossRun(
  trace: FileTrace,
  preHasher: FileHasher,
  postHasher: FileHasher,
  runStartedMs: number,
): boolean;
export declare function parseJunitReport(xmlText: string): Map<string, JunitFileResult>;
export declare function makeWholeTreeKeyFactory(args: {
  argv: string[];
  cwd: string;
  place: GitPlace;
  tier: GateTier;
  env: NodeJS.ProcessEnv;
}): (relFile: string) => Promise<string | undefined>;
export declare function loadFileTimings(home: string, repoId: string): Record<string, number>;
export declare function saveFileTimings(home: string, repoId: string, updates: Record<string, number>): void;
export declare function rtsStats(casDir: string): { verdictCount: number; traceCount: number; totalBytes: number };
