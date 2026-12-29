// Proctor sets PROCTOR_* on the jobs it runs; the tests must see the clean env CI has. PROCTOR_HOME
// stays, so a scratch folder stays in effect, and so does what src/preload.ts reads after this file.
const KEEP = new Set(["PROCTOR_HOME", "PROCTOR_TRACE_DIR", "PROCTOR_WORKTREE", "PROCTOR_FILE_SHARD"]);
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PROCTOR_") && !KEEP.has(name)) delete process.env[name];
}
// A test that starts proctor must not sweep this machine's real containers.
process.env.PROCTOR_SWEEP = "off";
export {};
