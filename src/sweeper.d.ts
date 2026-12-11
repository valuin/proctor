export interface DockerContainer {
  id: string;
  image: string;
  name: string;
  createdAt: string;
  labels?: string;
}

export interface SweepResult {
  scanned: number;
  candidates: DockerContainer[];
  reaped: DockerContainer[];
  skippedActive: DockerContainer[];
  errors: { id: string; name: string; error: string }[];
}

export function parseDockerTimestamp(createdAt: string): number | undefined;

export function isOrphanTestPostgres(
  container: DockerContainer,
  options?: { maxAgeMin?: number; nowMs?: number },
): boolean;

export function listDockerContainers(): DockerContainer[];

export function sweepOrphanPostgres(options?: {
  dryRun?: boolean;
  maxAgeMin?: number;
  nowMs?: number;
  checkActive?: boolean;
  containers?: DockerContainer[];
  removeFn?: (id: string) => void;
}): SweepResult;

export function maybeAutoSweep(home: string, cliPath: string, env?: NodeJS.ProcessEnv): boolean;
