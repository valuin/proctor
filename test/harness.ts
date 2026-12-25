import { execFileSync } from "node:child_process";

export function gitInit(dir: string) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

export function gitCommitAll(dir: string, msg: string) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

export function cleanEnv(home: string, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    PROCTOR_HOME: home,
    PROCTOR_SWEEP: "off",
    PROCTOR_CAS_VERIFY: "0",
    PROCTOR_SLOTS: "off",
    PROCTOR_CLAMP: "off",
    PROCTOR_REMOTE: "",
    ...extra,
  };
}
