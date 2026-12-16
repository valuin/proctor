<p align="center">
  <img src="docs/readme/hero.png" alt="With proctor, a check that already passed comes back in 0.09 s instead of 5.18 s, and a heavy test on a remote box takes 0.94 s instead of 24.9 s. Each run that has to execute costs 81 ms more." width="100%">
</p>

# proctor

When several coding agents share one laptop, each checks its own worktree: `bun test`, `tsc`, `oxlint`, e2e
suites. Nothing coordinates them, so a one-second lint fights a five-minute suite for CPU, the laptop swaps, and
a check that passed in one worktree runs again in the next, on the same files.

proctor puts every check on the machine through one queue. It decides which check runs now and with what
budget, replays a check that already passed on the same files, and sends heavy suites to a remote box when the
laptop is full. Agents keep typing `bun test`, and the shims hand the command to proctor.

## Before and after

| | Without proctor | With proctor |
| --- | --- | --- |
| A lint while a test suite runs | fights the suite for CPU | runs at once in its own fast lane, never queued behind tests |
| The same check in a second worktree | runs again in full | replays the passing output in **0.09 s** |
| Five heavy suites at once | all five fight for CPU and memory | they take turns, and test workers scale with memory pressure |
| The laptop is full | the job waits, or the laptop swaps | the job goes to a remote box, **~1 s** on top of the test |
| The remote box is paused | the run fails until someone starts the box | proctor wakes it and retries |
| A test database between runs | rebuilt every run, or left running | kept warm, stopped once nobody has used it for 15 min |

From 27 November to 14 December 2026, proctor scheduled **13,355 runs** from coding agents working in **over 50
repositories and 450 worktrees** on one laptop. **1,028 checks were replayed** from the cache, in whole or in part, saving **6.2
hours** of check time. Every tenth replay reran for real to test the cache: 1 of 87 disagreed.

<p align="center">
  <img src="docs/readme/agents.png" alt="Six agents testing excalidraw at once: plain vitest took 794 s, 4,282 CPU seconds and 22.2 GB per batch, proctor took 394 s, 1,714 CPU seconds and 5.4 GB. A tsc run started alongside took 779 s plain and 22 s under proctor." width="100%">
</p>

Six agents editing the same repo all run its tests. proctor runs only the tests each edit can reach
(`vitest related`), replays passes another worktree already got, and gives the batch one worker budget. Without
it, the six suites oversubscribed the machine (load around 80) and every agent's run failed on timeouts in all
three rounds; under proctor none did, and a `tsc` started alongside finished in 22 s instead of 13 minutes.

<p align="center">
  <img src="docs/readme/agents-bun.png" alt="Six agents testing codebuff's common package with bun at once: plain bun test took 59 s, 220 CPU seconds and 5.4 GB per batch, proctor took 14 s, 50 CPU seconds and 2.6 GB." width="100%">
</p>

The same six edits on a bun repo. proctor traces which files each test file reads and replays a file whose
inputs didn't change, so a README edit reruns only the files it can't trace (9 of 370 here) and the ones that last failed. This works best
when tests run in-process: a suite whose tests mostly spawn `git` or `ffmpeg` can't be traced and gains little.

## Quick start

```sh
git clone https://github.com/valuin/proctor.git ~/proctor
ln -s ~/proctor/src/proctor.js ~/.local/bin/proctor
export PATH="$HOME/proctor/shims:$PATH"   # route bun, bunx and npx checks through proctor
```

```sh
proctor run -- bun test        # heavy lane, logged, cached on pass
proctor run -- tsc --noEmit    # fast lane, never waits behind tests
proctor status                 # what runs now, by lane
proctor report                 # cache hit rate and time saved
```

With the shims on `PATH`, plain `bun test` or `bunx tsc` does the same, so neither your agents nor your scripts
change.

## Remote box

<p align="center">
  <img src="docs/readme/remote.png" alt="proctor's remote-git link runs a heavy test on a remote box in 0.94 s, against 24.9 s for rsync and ssh per run. With one file edited it takes 1.11 s against 26.4 s." width="100%">
</p>

When every heavy slot is taken, proctor sends the next heavy job to a remote box instead of making it wait. Any
host you can reach over SSH works, from a VM to a cloud sandbox:

```sh
export PROCTOR_REMOTE=~/proctor/scripts/remote-git
export PROCTOR_REMOTE_HOST=my-box                  # an ssh host
export PROCTOR_REMOTE_WAKE="<your command that resumes my-box>"   # optional
```

- **One SSH connection stays open between runs.** Only the git objects the box doesn't have yet travel, and
  the sync and the job go in one SSH command, so a run costs one round trip on top of the test.
- **Most of the time saved is network.** The chart was measured from Jakarta, through instabox's SSH gateway in
  Oregon (about 230 ms per TCP connect), to a VM in Frankfurt. The rsync + ssh script opens six SSH connections per run, about 3.6 s each over that
  distance. remote-git needs about 0.7 s, a few round trips on its kept connection. A box closer to you makes both arms faster and the gap smaller.
- **A paused box wakes up on its own.** When the host doesn't answer, proctor runs `PROCTOR_REMOTE_WAKE` once
  and tries again. Measured on a paused instabox VM:

  ```
  run 1   box paused, woken by PROCTOR_REMOTE_WAKE   13.0 s
  run 2   connection opens again                     4.6 s
  run 3   kept connection                            0.8 s
  ```

- **A slow or unreachable box never strands a job.** When the box can't start it, or the upload runs past 60 s,
  the job runs here instead, and its log line says so.
- **Remote passes are cached too**, keyed on the remote machine, so they never replay for a local run.
- **Auto-sleeping sandboxes (E2B-compatible) work out of the box.** Point `PROCTOR_REMOTE` at a thin wrapper that wakes a paused sandbox (or claims a free slot from a pool of identical sandboxes) over a WebSocket SSH `ProxyCommand`, sets `PROCTOR_REMOTE_HOST=<slot>` and `PROCTOR_REMOTE_RUNTIME_HOST=<pool-name>` so verdicts share across slots, and delegates to `scripts/remote-git`. Leave `PROCTOR_REMOTE_IDLE` unset when billing is per-second with free sleep.

Every setting is under [Reference](#reference), item 8.

## Principles

- **Fast feedback never waits for slow feedback.** A lint or typecheck has its own lane and never queues behind
  a five-minute test suite.
- **A replayed pass has to be one you would trust.** The cache key covers the whole working tree and the
  environment, not only the files a test imports. Every tenth hit runs for real to measure how often a replay
  would have been wrong, and merge-gate runs are never replayed.
- **The machine's state sets the budget.** Slot counts, test parallelism and Go memory limits follow live memory
  pressure, not a number picked once.
- **Stay out of the way.** The shims pass every command proctor doesn't schedule straight to the tool, and a
  repository declares only its exceptions, in its own `package.json`.
- **Leave nothing running.** Warm services stop once idle, and the sweeper removes only test databases that are
  old and have no active queries.

This is `0.1.0`, the first public release. Commands, flags and environment variables may change before `1.0`.

## Requirements

- macOS or Linux. Memory-pressure readings use macOS's kernel counters; on Linux every run sees normal pressure.
- Node.js 22.18 or later to run the CLI (it runs its TypeScript source directly), and git (the result cache hashes the working tree).
- Docker, only for `proctor sweep`.

## Install

```sh
git clone https://github.com/valuin/proctor.git ~/proctor
ln -s ~/proctor/src/proctor.js ~/.local/bin/proctor
```

To route `bun`, `bunx` and `npx` checks through proctor without changing any
scripts, put the shims first on `PATH` (in `~/.zshrc` or `~/.bashrc`):

```sh
export PATH="$HOME/proctor/shims:$PATH"
```

The shims pass every command proctor doesn't schedule straight to the real tool (see [The shims](#the-shims)).

The CLI runs from a clone, not from `node_modules`: Node does not run TypeScript there. The npm package
holds only the slot budget for test runners (see [`takeSlot`](#takeslot)).

To upgrade, let running proctor jobs finish, pull, and point the `proctor` link at `src/proctor.js` (0.1.0
had `src/cli.js`). A run started by an older proctor marks its slots and claims in a format this one does not
read, so it would be counted as gone after 10 seconds.

## Reference

### `proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--hybrid] [--] <command...>`

Runs a verification job, tees output, and appends a line to
`runs.jsonl` in `~/Library/Caches/proctor` (`~/.cache/proctor` on Linux;
`PROCTOR_HOME` overrides it).
A job run as given (not through the per-file test paths) also logs `peakRssMb` and `avgCores`: its process group's peak resident memory and mean CPU use in cores, sampled every 5 s.

1. **2-lane scheduling (`fast` vs `heavy`).**
   - `fast`: `bun run check|lint|typecheck|format|knip`, `oxlint`, `tsrs`, `tsgo`, `tsc`, `biome`, `eslint`, `prettier`, `knip`.
   - `heavy`: `bun test`, `bun run test*`, `bun run e2e*`, `bun run build*`, `playwright`, `vitest`, `jest`.
   - Each lane has its own slot pool (`<home>/lane-slots/fast` and `<home>/lane-slots/heavy`) so fast checks never queue behind long test/e2e runs.
   - `PROCTOR_SLOTS=off|auto|<N>` controls the heavy lane (`PROCTOR_HEAVY_SLOTS` overrides it). When slots are enabled, the fast lane gets an independent `auto` (`2..6`) pool (`PROCTOR_FAST_SLOTS` overrides it).
   - End-to-end runs (`bun run e2e*` except `e2e:serve`, and `playwright test`) go one at a time inside the heavy lane, and other heavy jobs still run beside the one that is up. `PROCTOR_E2E_SLOTS=<N>|off` changes that.
   - `PROCTOR_LANE=fast|heavy` or `--lane` overrides lane classification.
   - A repository can declare a lane per script in its package.json: `"proctor": { "lanes": { "check": "heavy" } }`.
   - Without a declaration, a fast-named command whose last runs in that repository took over a minute (middle of the newest 20 in `runs.jsonl`) runs in the heavy lane. A diff-scoped `*:affected` script stays fast.

2. **No `taskpolicy -c utility` slowdown by default.**
   - `PROCTOR_CLAMP` defaults to `off` so active agent verification runs are never starved by macOS utility QoS throttling.
   - Foreground runs are never clamped. `PROCTOR_CLAMP=on|hourly` remains available as an explicit opt-in for background worktrees.

3. **Real XNU memory pressure + dynamic worker & Go memory budgeting.**
   - Replaces the broken `kern.memorystatus_level` trigger with `kern.memorystatus_vm_pressure_level` (`1=normal`, `2=warn`, `4=critical`) plus `vm_stat` compressor occupancy ratio and swapout/compression delta rates (`normal`, `elevated`, `warn`, `critical`).
   - Dynamically budgets `--parallel=<W>` on `bun test` (and exports `PROCTOR_WORKERS`) across concurrent heavy jobs and current memory pressure (`PROCTOR_PARALLEL=off|<N>` overrides).
   - Sets `GOMAXPROCS` (background jobs, a third of cores, min 4) and `GOMEMLIMIT` (`2GiB`–`8GiB` scaled to physical RAM and pressure tier) unless already set.

4. **Safe orphan Postgres container sweeper.**
   - `proctor sweep [--dry-run] [--max-age <minutes>]` detects and reaps idle ephemeral test/review Postgres containers (`postgres:*` matching test/review/PR/`t3-*-db-*` patterns, older than 120 min by default, with 0 active queries in `pg_stat_activity`).
   - Strictly spares non-test app databases, shared/PgRoll daemons, and containers labeled `proctor.keep=true`.
   - Runs opportunistically in the background at most once every 30 min on heavy-lane runs (`PROCTOR_SWEEP=off` disables).

5. **`proctor-cas`: a cross-worktree cache of passing verdicts, plus output teeing.**
   - Stores passing (`exit === 0`) verdicts atomically in `~/.cache/proctor/verdicts/` (`PROCTOR_CAS_DIR` overrides; isolated under `<PROCTOR_HOME>/verdicts` when `PROCTOR_HOME` is set).
   - A run identical to an earlier pass, in any worktree, replays its saved stdout/stderr in **0 ms** (`PROCTOR_CAS=on|shadow|off|force`; `shadow` saves verdicts without replaying them).
   - The key is the command (ignoring `--parallel=N`), the cwd relative to the worktree, the runtime version and a hash of the whole working tree (tracked plus untracked files that aren't gitignored, hashed through a temporary index so the real one is untouched). This holds for single-file `bun test <file>` runs too, since a test can read files it never imports, such as migrations or fixtures.
   - **Not in the key:** environment variables, gitignored files (`.env`, generated code, `node_modules` beyond the tracked lockfile) and outside state such as a running database. A change in any of these can replay a pass that no longer holds.
   - To measure that, one hit in every `PROCTOR_CAS_VERIFY` (default 10, `0` turns it off) runs for real instead of replaying. The log records `cas: "verify"` with `casVerify: "match"` or `"mismatch"`. A mismatch also deletes the saved verdict, and `proctor report` lists every mismatch.
   - Merge-gate runs are never replayed: `PROCTOR_TIER=gate`, `playwright`, `e2e*` and `bun run land` bypass the cache unless `PROCTOR_CAS=force`.
   - A command run for the files it writes is never replayed either: `bun run build*`, and `tsc` or `tsgo` without `--noEmit` on the command line.
   - Real-time output teeing writes full logs to `<home>/logs/<timestamp>-<pid>.log` (auto-rotated to 100 files).

6. **Per-file test cache through a repo's own test runner.**
   - `bun test` and `bun run test*` scripts that are plain `bun test …` cache each test file's pass on the files it read.
   - A repo whose test script wraps `bun test` (to start a test database first, say) declares the wrapper:

     ```json
     "proctor": {
       "testRunner": {
         "command": "bun scripts/test-with-db.ts",
         "inputs": ["scripts/test-with-db.ts", "packages/db/drizzle/**"]
       }
     }
     ```

   - A `test*` script that starts with `command` and names test paths then runs its uncached files as `<command> <bun test flags> <files>`, so the runner must pass its arguments on to `bun test`. Flags go in `--flag=value` form.
   - `inputs` are globs, from the package directory, of files the runner reads that no test imports, such as migrations behind a seeded database. Changing one re-runs every test that goes through the runner.
   - Each file needs its own module cache for its trace, so the runner must not pass `--no-isolate` while `PROCTOR_TRACE_DIR` is set. Bun keeps `--no-isolate` even after `--isolate`. A runner that does pass it still gets correct results, but only the last file of each batch is cached.
   - Without test paths the runner picks its own suites, and proctor caches the run whole.

7. **Warm services, stopped once idle.**
   - A repo can keep a service such as a test database running between runs, started by its own scripts:

     ```json
     "proctor": {
       "warm": {
         "postgres": {
           "env": { "TEST_DB_REUSE": "1" },
           "stop": "bun scripts/test-with-db.ts --stop-warm",
           "idleMinutes": 15
         }
       }
     }
     ```

   - Every `proctor run` in that repo passes `env` to its job and holds a lease on the service while it runs (`<home>/warm/`).
   - A detached reaper runs `stop` from the worktree root once no run holds the lease and the last one ended `idleMinutes` ago (default 15). It exits when no lease is left, so nothing keeps running after that.
   - The service's own scripts own its freshness: proctor keys cached verdicts on the files, not on the service, so the scripts must rebuild state whose inputs changed (with `testRunner.inputs` naming those inputs).
   - `PROCTOR_WARM=off` runs without the warm env and takes no lease.

8. **Remote lane, for jobs that would wait.**
   - With `PROCTOR_REMOTE=<program>` set, a heavy job in any repo (or only the repos named in `PROCTOR_REMOTE_REPOS`, comma-separated, when it is set) runs on the program instead of here when other heavy jobs already wait for a slot or every heavy slot is held. A free heavy lane still runs it here, since a laptop is usually faster than a small VM. So does a `bun test` that names one or two test files: the per-file cache may answer it here, and short tests take the fast lane.
   - Proctor calls `<program> <worktree> -- <command...>` with `PROCTOR_REMOTE_CWD` set to the folder inside the worktree it ran from, and `PROCTOR_REMOTE_CACHE` set to `<home>/remote`, then exits with the program's exit code.
   - When the program exits 75, the job never started there (the host was unreachable, or the upload took too long). A job the heavy lane sent then runs here instead, and its `runs.jsonl` line carries `fallback: "local"`. A `--remote` job exits 75.
   - `proctor run --remote` sends that one job in any lane. It needs `PROCTOR_REMOTE` (and the repo in `PROCTOR_REMOTE_REPOS`, when that is set), and exits with an error rather than run the job here otherwise.
   - The job skips local warm services and the per-file cache. Its `runs.jsonl` line carries `remote` (`asked`, `queued`, `full` or `forced`) and `waitMs: 0`.
   - A remote pass is cached like a local one, but keyed on the remote machine. Before it ships a job `proctor-cas` could cache, proctor calls `<program> --runtime <worktree> -- <bin>`, where `<bin>` is the command's first word. The program prints one line naming the machine and `<bin>`'s version there, such as `box Linux x86_64 1.3.4`. That line takes the place of the local runtime version in the key, so a remote pass replays only for a remote run whose program prints the same line, never for a run here, and a run here never replays for a remote one. A hit replays the output without syncing anything. A miss tees the output to `<home>/logs` and stores a pass the same way a local run does, and a sampled `PROCTOR_CAS_VERIFY` hit reruns on the remote.
   - When the program exits non-zero or prints nothing for `--runtime`, the run goes to the remote uncached. Merge-gate runs, including `--tier gate`, and commands run for the files they write skip the cache and the `--runtime` call.
   - `PROCTOR_REMOTE_CORES=<N>` sets `--parallel=<N>` on a direct `bun test` sent remotely; a `--parallel` a package script hard-codes is left as written.
   - `PROCTOR_REMOTE_FORCE=1` sends every heavy job of a listed repo, including ones the shims start, where `--remote` can't be added.
   - `PROCTOR_REMOTE_E2E=<repos>` (comma-separated, or `all`) sends every e2e run of those repos (an `e2e` or `e2e:*` package script, or `playwright test`) in any lane, while their unit tests keep the rules above. For a host that runs browser tests more steadily than this machine under load.
   - `PROCTOR_REMOTE_IDLE=<command>` sends a heavy job that would run here (a free lane, not a brief `bun test`, not an e2e run the host isn't named for) when the command exits 0 within 3 seconds. For a host billed by the started hour: the command says the host is up, idle and has paid time left, so the job costs nothing more there.
   - `scripts/remote-git` is one such program, for a host reached over SSH (`PROCTOR_REMOTE_HOST`). It keeps one SSH connection per host open between runs (`PROCTOR_REMOTE_PERSIST`, default `10m`) and sends the worktree as git objects: each run snapshots the working tree as a tree, sends only the objects the remote lacks since the last run, and checks that tree out in `~/proctor/<repo>/<worktree name>`. HEAD and its last 30 commits go along when HEAD moved. `bun install` runs only when `bun.lock` or a `package.json` changed. Files an earlier job left there are removed first, unless the tree's `.gitignore` covers them. The sync and the job are one SSH command, so a run costs one round trip on top of the job. One job at a time runs in each remote worktree, and only so many at once on the host (`PROCTOR_REMOTE_SLOTS`: a whole number, `off`, or by default a quarter of its cores); a job past that waits there for a slot.
     - What travels is what `proctor-cas` keys on: tracked and untracked files, plus gitignored files such as `.env` and generated sources. Gitignored hidden folders, report folders and `node_modules` stay here.
     - When HEAD shares history with `origin` (its upstream or `origin/HEAD`), the host fetches that pushed commit from `origin` itself, and only the objects since it travel from here. When the host can't fetch it (no access to the repo, say), everything travels from here and the host isn't asked to fetch again for an hour. `PROCTOR_REMOTE_FETCH=off` turns fetching off.
     - An upload still running after `PROCTOR_REMOTE_UPLOAD_LIMIT` seconds (default `60`, `0` for no limit) is stopped and the program exits 75, so a slow link runs the job here instead.
     - Files travel as git stores them: one behind a clean filter (Git LFS) arrives as its pointer, and a submodule as an empty folder.
     - The job reads no input, since its stdin carries the objects.
     - `PROCTOR_REMOTE_SSH` sets the SSH command (it must take OpenSSH's `-o` options) and `PROCTOR_REMOTE_WAKE` a command that resumes a paused host. `PROCTOR_REMOTE_TIMING=1` prints how long connecting, the snapshot, the sync and the job took.
     - Its `--runtime` line is the host name (or `PROCTOR_REMOTE_RUNTIME_HOST`, when set so a pool of identical hosts shares remote verdicts), `uname -sm` and the first line of `<bin> --version`.
   - `scripts/remote-rsync` does the same job with `rsync` and a new SSH connection for each step. It sends every gitignored file except `node_modules` and passes the job's stdin through, at about 25 s a run through an SSH gateway where `remote-git` takes about 1 s.

9. **Playwright E2E fail-first, bundle-graph E2E-RTS and hybrid sharding.**
   - **Fail-first + `--max-failures`:** On non-gate Playwright runs (`bun run e2e*`, `playwright test`), proctor saves failure logs, puts spec files that failed on the previous run first (ahead of the rest of the suite so zero specs are skipped), and injects `--max-failures=2` (`PROCTOR_E2E_MAX_FAILURES=<N>|off`, `PROCTOR_E2E_FAIL_FIRST=on|off`). Explicit merge-gate runs (`--tier gate` or `PROCTOR_TIER=gate`) always run uncapped.
   - **E2E-RTS (`PROCTOR_E2E_RTS=on|off`):** When a repo has a traced spec manifest (`<home>/e2e-rts/<repo>.json` or `.proctor/e2e-rts.json`), non-gate runs skip docs-only edits and narrow route/feature edits to affected specs, falling back to the full suite whenever any unmapped, shared-core or config file changed.
   - **Hybrid local + remote sharding (`--hybrid`, `PROCTOR_REMOTE_HYBRID=<repos>|all`):** Splits Playwright `--shard=1/N..N/N` concurrently across local slots and `PROCTOR_REMOTE` (falling back locally if a remote shard exits 75).

### Other CLI commands

- `proctor status` — live active jobs by lane, XNU memory pressure, slot caps, and CAS cache stats.
- `proctor report [--since <date>]` — passing run summary with lane breakdown, CAS hit rate, time saved and verify mismatches.
- `proctor sweep [--dry-run] [--max-age <minutes>]` — inspect or reap idle orphan test Postgres containers.
- `proctor cas <stats|clear>` — inspect or clear the CAS verdict cache.
- `proctor last-fail` — this worktree's newest failed run: the command, how it ended, its failing test files and failure lines from the log, whether it has passed since, and the exact command to run it again.
- `proctor warm [list|stop [<name>] [--force]]` — list warm services with their users and idle time, or stop them now (`--force` stops one a run still holds).

### The shims

`shims/bun` sends these through `proctor run` and passes everything else straight to the real tool.
`shims/bunx` and `shims/npx` are links to it.

- `bun test`
- `bun run <script>` for `check`, `test`, `typecheck`, `lint`, `e2e` and `build` (each with its `:` forms) and `knip`,
  also behind `--filter`: `bun run --filter web typecheck`, `bun --filter web run test`
- `bun x <tool>`, `bunx <tool>` and `npx <tool>` for `tsc`, `tsgo`, `tsrs`, `oxlint`, `eslint`, `biome`, `prettier`,
  `knip`, `vitest`, `jest` and `playwright test`

A run that never finishes goes straight through: `--watch`, `--watchAll`, `--hot`, `--ui` and `*:watch` scripts.
Scripts invoked inside a proctor job see `PROCTOR_JOB=1` and pass straight through.

A shim only sees a command found through `PATH`. A tool run by its path (`node_modules/.bin/tsc`), a script file
(`bun scripts/e2e.ts`) or `node --test` reaches proctor only as `proctor run -- <command>`.

### `takeSlot`

```ts
import { takeSlot } from "@valuin/proctor";

const release = await takeSlot({ priority: 60_000 });
try {
  await runSuite();
} finally {
  release();
}
```

`takeSlot` waits for one of the machine's heavy slots, so a suite started outside `proctor run` still counts against the same budget.
`priority` is the job's estimated work in milliseconds: shorter jobs go first, and a job that has waited long enough goes ahead of shorter ones.
`count` sets the pool size (default a quarter of the cores, at most 4; `0` turns the budget off).
