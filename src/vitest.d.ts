import type { GateTier } from "./cas.d.ts";

export type ExpandedVitest = {
  binPrefix: string[];
  expandedFromScript?: string;
  scriptEnv: Record<string, string>;
  passThroughFlags: string[];
  keyFlags: string[];
  positionals: string[];
  requestedMaxWorkers?: string;
  hasCustomCache: boolean;
  canSelect: boolean;
};

export type WorkspaceVitestTarget =
  | {
      kind: "vitest";
      name: string;
      cwd: string;
      pkgArgv: string[];
      expanded: ExpandedVitest;
    }
  | {
      kind: "passthrough";
      name: string;
      cwd: string;
      pkgArgv: string[];
      scriptEnv: Record<string, string>;
    };

export type VitestBaseline = {
  v: 1;
  head: string;
  configHash: string;
  dirtyFiles: Record<string, string>;
};

export type VitestSelection = {
  mode: "full" | "related";
  reason: string;
  changedFiles?: string[];
  statePath: string;
  headStatePath?: string;
  snapshot?: VitestBaseline;
};

export declare function resolveLocalVitestBin(cwd: string): string | undefined;
export declare function expandVitestCommand(args: { argv: string[]; cwd: string }): ExpandedVitest | undefined;
export declare function expandVitestWorkspaceCommand(args: {
  argv: string[];
  cwd: string;
}): WorkspaceVitestTarget[] | undefined;
export declare function vitestVersionOf(binPrefix: string[], cwd: string): Promise<{ raw: string; major: number }>;
export declare function vitestCacheDir(home: string, worktree: string, relCwd: string): string;
export declare function vitestStatePath(home: string, worktree: string, relCwd: string, keyFlags: string[]): string;
export declare function vitestHeadStatePath(
  home: string,
  repo: string,
  relCwd: string,
  keyFlags: string[],
  head: string,
): string;
export type VitestWorkspaceContext = {
  worktree: string;
  getGitState(): Promise<{ head: string; dirtyFiles: Record<string, string> } | undefined>;
  getIgnoredHash(): Promise<string>;
  getAllPackages(): { name: string; relDir: string; absDir: string; scripts: Record<string, string> }[];
};

export declare function createVitestWorkspaceContext(worktree: string): VitestWorkspaceContext;
export declare function computeVitestPackageKey(args: {
  worktree: string;
  cwd: string;
  repo?: string;
  expanded: ExpandedVitest;
  env: NodeJS.ProcessEnv;
  vitestVersion: string;
  workspaceCtx?: VitestWorkspaceContext;
}): Promise<string | undefined>;
export declare function computeVitestSelection(args: {
  home: string;
  worktree: string;
  cwd: string;
  repo?: string;
  expanded: ExpandedVitest;
  env: NodeJS.ProcessEnv;
  vitestVersion: string;
  tier?: GateTier;
  workspaceCtx?: VitestWorkspaceContext;
}): Promise<VitestSelection>;
export declare function saveVitestState(statePath: string, snapshot: VitestBaseline, headStatePath?: string): void;
export declare function vitestSnapshotStable(worktree: string, snapshot: VitestBaseline): Promise<boolean>;
export declare function buildVitestArgv(args: {
  expanded: ExpandedVitest;
  selection: VitestSelection;
  worktree: string;
  maxWorkers?: number;
  cacheDir?: string;
  vitestMajor: number;
}): string[];
