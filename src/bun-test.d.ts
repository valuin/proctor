/** A repo script that wraps `bun test`, declared in package.json `proctor.testRunner`. */
export type TestRunner = {
  command: string[];
  /** Globs, from the package directory, of files the runner reads that no test imports. */
  inputs: string[];
};

export type ExpandedBunTest = {
  bunBin: string;
  runner?: TestRunner;
  expandedFromScript?: string;
  scriptEnv: Record<string, string>;
  passThroughFlags: string[];
  keyFlags: string[];
  ignorePatterns: string[];
  positionals: string[];
  requestedParallel?: number;
  timingsPath?: string;
};

export type WorkspaceTestTarget = {
  name: string;
  cwd: string;
  expanded: ExpandedBunTest;
};

export type WorkspacePackageInfo = {
  name: string;
  relDir: string;
  absDir: string;
  scripts: Record<string, string>;
};

export declare function tokenizeSimpleCommand(script: string): string[] | undefined;
export declare function globToRegExp(glob: string): RegExp;
export declare function discoverWorkspacePackages(rootDir: string, workspacesField: unknown): WorkspacePackageInfo[];
export declare function expandBunTestCommand(args: { argv: string[]; cwd: string }): ExpandedBunTest | undefined;
export declare function expandBunWorkspaceTestCommand(args: {
  argv: string[];
  cwd: string;
}): WorkspaceTestTarget[] | undefined;
export declare function discoverTestFiles(args: {
  worktree: string;
  cwd: string;
  positionals?: string[];
  ignorePatterns?: string[];
}): string[];
