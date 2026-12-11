export type WarmService = {
  /** Variables that turn the warm path on in the repo's own scripts. */
  env?: Record<string, string>;
  /** Shell command, run from the worktree root, that stops the service. */
  stop: string;
  idleMinutes?: number;
};

export type WarmLease = {
  repo: string;
  name: string;
  cwd: string;
  stop: string;
  idleMs: number;
  lastUsed: number;
};

export type WarmStatus = WarmLease & { dir: string; users: number[]; idleForMs: number };

export type StopResult = { name: string; repo: string; outcome: "stopped" | "failed" | "in-use"; detail?: string };

export declare function useWarm(args: {
  home: string;
  cliFile: string;
  repo: string;
  worktree: string;
  config: Record<string, WarmService> | undefined;
  env?: NodeJS.ProcessEnv;
}): { env: Record<string, string>; release: () => void };

export declare function listWarm(home: string, now?: number): WarmStatus[];

export declare function stopWarm(home: string, opts?: { name?: string; force?: boolean }): StopResult[];

export declare function reapWarm(home: string, opts?: { log?: (line: string) => void }): Promise<void>;
