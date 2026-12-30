<p align="center">
  <img src="docs/readme/agents.png" alt="Case study: six agents testing different edits in the Excalidraw repo at the same time. plain vitest took 794 s, 4,282 CPU s, and 22.2 GB per batch; proctor took 394 s, 1,714 CPU s, and 5.4 GB. A concurrent tsc run took 779 s plain and 22 s under proctor." width="100%">
</p>

# <img src="docs/readme/logo.svg" alt="" width="40" align="top"> proctor

When several coding agents share one machine, each runs its own checks (`bun test`, `tsc`, `oxlint`, e2e suites) in its own worktree. Nothing coordinates them, so a one-second lint competes with a five-minute test suite for CPU, the machine starts swapping, and a check that passed in one worktree runs again on the same files in the next.

proctor schedules every check on the machine. Fast checks and heavy ones get separate slots, a check that already passed on the same files replays its output, and heavy runs can go to a remote host when the heavy lane is full. Agents keep running `bun test`, and shims on `PATH` hand the command to proctor.

<p align="center">
  <img src="docs/readme/flow.png" alt="Without proctor, six agents start their checks at once, four on the local machine and two on a remote host over rsync and ssh. With proctor, the bun, bunx and npx shims send every check to one scheduler. It picks a fast or heavy lane, sends heavy runs to a remote host when the heavy lane is full (0.94 s instead of 24.9 s), replays checks that already passed (0.09 s instead of 5.18 s), and gives each lane its own slots: tsc took 22 s instead of 779 s while six agents ran vitest, and peak memory fell from 22.2 GB to 5.4 GB." width="100%">
</p>

Commands, flags and environment variables may change before `1.0`.

## Results

| Scenario | Without proctor | With proctor |
| --- | --- | --- |
| Lint during a test suite | competes with the suite for CPU | runs in the fast lane without waiting for tests |
| Same check in another worktree | runs again in full | replays the passing output in **0.09 s** |
| Five heavy suites at once | all five compete for CPU and memory | take turns for slots, and test workers scale with memory pressure |
| Local heavy slots full | the run waits, or the machine swaps | goes to [your remote host](#send-heavy-runs-to-a-remote-host), if you set one up (**about 1 s** on top of the test) |
| Remote host paused | the run fails until someone starts the host | proctor runs your `PROCTOR_REMOTE_WAKE` command and retries |
| Test database between runs | rebuilt every run, or left running | kept warm, then stopped after 15 min idle |

From 27 November to 14 December 2026, proctor scheduled **13,355 runs** from coding agents across **over 50 repositories and 450 worktrees** on one laptop. It replayed **1,028 checks** from the cache (in whole or in part) and saved **6.2 hours** of check time. To check the cache, every tenth hit ran for real instead of replaying. 1 of those 87 runs came out different from the saved pass.

The chart at the top is a case study: six coding agents each test a different edit in the Excalidraw repo at the same time. proctor narrows each run to the tests its edit can reach (`vitest related`), replays passing runs from other worktrees, and shares one worker budget across the batch. Without proctor, the six suites pushed load to around 80 and every agent timed out in all three rounds. Under proctor, none did.

<p align="center">
  <img src="docs/readme/agents-bun.png" alt="Six agents testing codebuff's common package with bun in parallel: plain bun test took 59 s, 220 CPU s, and 5.4 GB per batch; proctor took 14 s, 50 CPU s, and 2.6 GB." width="100%">
</p>

The same six edits on a bun repo. proctor records which files each test file reads and replays test files whose inputs haven't changed, so a README edit reruns only the files it can't trace (9 of 370 here) and the ones that failed last time. This works best for tests that run in-process. Suites that mostly spawn other programs such as `git` or `ffmpeg` can't be traced, so they gain little.

## Install

### With your coding agent

proctor ships an agent skill that installs and sets it up:

```sh
npx skills add valuin/proctor
```

Then ask your agent to "set up proctor". It checks Node and your shell, writes the shims `PATH` line and `PROCTOR_SLOTS=auto` where agent shells read them, checks both from a fresh shell, and suggests habits to add to your repo's `AGENTS.md`. Ask it to "set up a remote host for proctor" to send heavy runs to a VM or sandbox over SSH. The skill is [`skills/proctor/SKILL.md`](skills/proctor/SKILL.md), so you can read what it will do first.

### Manually

You need:

- macOS, Linux or Windows (x64 or arm64). Memory-pressure scaling reads macOS kernel counters, so on Linux and Windows proctor always treats pressure as normal.
- Node.js 22.18 or later.
- `git`, which proctor uses to hash working trees for the cache.
- Docker, only if you use `proctor sweep`.

Install the package globally, put its `shims` folder first on `PATH` and turn on slot caps. Coding agents usually run commands in non-interactive shells, which read `~/.zshenv` but not `~/.zshrc`, so use `~/.zshenv` for zsh (`~/.bashrc` and `~/.profile` for bash):

```sh
npm i -g @valuinn/proctor
echo "export PATH=\"$(npm root -g)/@valuinn/proctor/shims:\$PATH\"" >> ~/.zshenv
echo 'export PROCTOR_SLOTS=auto' >> ~/.zshenv
```

Slot caps are off until `PROCTOR_SLOTS` is set, so without the last line nothing queues. Open a new terminal and check from a non-interactive shell: `zsh -c 'which bun; proctor status'` should print a path ending in `shims/bun` and non-zero lane caps. The `shims` folder holds the `proctor` command and the `bun`, `bunx` and `npx` shims, so checks go through proctor without changing any scripts. The `echo` writes out the path `npm root -g` prints now, so run it again if you switch Node versions with a version manager.

Commands proctor doesn't schedule go straight to the real tool. [The shims](#the-shims) lists what gets routed.

To upgrade, wait for active runs to finish, then run `npm i -g @valuinn/proctor@latest`.

To work on proctor itself, clone it and put the clone's `shims` folder first on `PATH` instead. The clone runs the TypeScript source directly.

On Windows there are no shims yet, so skip the `PATH` step and run checks as `proctor run -- <command>`. `npm i -g` also installs `proctor-helper` for your CPU as an optional dependency (`@valuinn/proctor-win32-x64` or `-arm64`). Each run starts under it: the helper holds the run's processes in a Job Object, so stopping the run stops every process it started, and the run keeps its slot if proctor itself is killed. `PROCTOR_HELPER=<path>` points at another build of the helper. [docs/helper-protocol.md](docs/helper-protocol.md) describes what it does.

## Run checks

With the shims on `PATH`, keep running checks the way you already do. `bun test`, `bun run lint` and `bunx tsc` all go through proctor.

The shims only catch commands found through `PATH`. Wrap anything else in `proctor run`, such as a tool run by path, a script file or `node --test`:

```sh
proctor run -- node_modules/.bin/tsc --noEmit   # fast lane, doesn't wait behind tests
proctor run -- bun scripts/e2e.ts              # heavy lane
proctor run -- node --test                     # heavy lane
```

To see what's going on:

```sh
proctor status      # active runs by lane, memory pressure and slot caps
proctor report      # cache hit rate and time saved
proctor last-fail   # this worktree's newest failed run and the command to rerun it
```

## Send heavy runs to a remote host

<p align="center">
  <img src="docs/readme/remote.png" alt="proctor's remote-git script runs a heavy test on a remote host in 0.94 s, against 24.9 s for rsync and ssh per run. With one file edited it takes 1.11 s against 26.4 s." width="100%">
</p>

When every local heavy slot is busy, proctor can send the next heavy run to a remote host instead of making it wait. Any host you can reach over SSH works, such as a VM or a cloud sandbox:

```sh
export PROCTOR_REMOTE="$(npm root -g)/@valuinn/proctor/scripts/remote-git"
export PROCTOR_REMOTE_HOST=build-vm                                  # a host from ~/.ssh/config
export PROCTOR_REMOTE_WAKE="<your command that resumes build-vm>"   # optional
```

`remote-git` keeps one SSH connection open between runs, sends only the git objects the host doesn't have yet, and does the sync and the check in one SSH command, so a run costs one round trip on top of the test. Most of the gain in the chart is network latency. From Jakarta through instabox's SSH gateway in Oregon (about 230 ms per TCP connect) to a VM in Frankfurt, `rsync + ssh` opens six SSH connections per run at about 3.6 s each, while `remote-git` takes about 0.7 s on its open connection. A closer host makes both faster and narrows the gap.

Runs stay local while a heavy slot is free, because the local machine is usually faster than a small VM. To send runs to the host anyway, use `PROCTOR_REMOTE_FORCE`, `PROCTOR_REMOTE_E2E` or `PROCTOR_REMOTE_IDLE` from [Remote lane](#remote-lane).

### When the remote host doesn't respond

- If the host doesn't answer, proctor runs `PROCTOR_REMOTE_WAKE` once and tries again. On a paused instabox VM:

  ```
  run 1   host paused, woken by PROCTOR_REMOTE_WAKE   13.0 s
  run 2   connection opens again                      4.6 s
  run 3   kept connection                             0.8 s
  ```

- If the host can't start the run (its disk is full, for example), or the upload takes longer than 60 s, the run goes back to the local machine and `runs.jsonl` logs `fallback: "local"`. A run you sent with `--remote` exits with code 75 instead, which means it never started remotely.
- Passing remote runs are cached under the remote host's runtime, so they never replay for local runs, and local passes never replay remotely.

### Pools of auto-sleeping sandboxes

For E2B-compatible sandboxes that sleep when idle, point `PROCTOR_REMOTE` at a wrapper that:

1. wakes a paused sandbox, or claims a free one from a pool of identical sandboxes, over a WebSocket SSH `ProxyCommand`
2. sets `PROCTOR_REMOTE_HOST=<sandbox>` and `PROCTOR_REMOTE_RUNTIME_HOST=<pool-name>`, so cached passes are shared across the pool
3. hands off to `scripts/remote-git`

Leave `PROCTOR_REMOTE_IDLE` unset when the sandbox is billed per second and sleeping is free.

## When a cached pass looks wrong

The cache key covers the whole working tree, the HEAD commit, the command, the folder inside the worktree, the runtime version, the environment (except session, terminal and token variables), gitignored files such as `.env` and generated code, and whether dependencies are installed. It doesn't cover outside state, such as what's in a running database, or hidden gitignored folders like `.turbo`.

So a pass can replay after something outside the key changed. When that happens:

- Rerun the check with `--no-cas` to skip the cache for that run.
- Run `proctor cas clear` to drop every saved pass.
- If your test script rebuilds a database from files such as migrations, list those files in `testRunner.inputs` (see [Per-file test cache](#per-file-test-cache)) so a change to them reruns the tests.

Every tenth hit runs for real to catch this. A result that doesn't match deletes the saved pass and shows up in `proctor report`.

## Reference

### `proctor run [--lane fast|heavy] [--tier inner|gate] [--no-cas] [--remote] [--hybrid] [--] <command...>`

Runs a check, tees its output, and adds a line to `runs.jsonl` in `~/Library/Caches/proctor` (`~/.cache/proctor` on Linux and Windows, or `PROCTOR_HOME`). That folder is `<home>` below. Commands proctor runs as they are on this machine (not per-file `bun test`, Vitest, compound, sharded, workspace or remote runs) also log `peakRssMb` and `avgCores`: the peak memory and mean CPU use in cores of the run's processes, including browsers and others that leave its process group, sampled every 2 s. A process that starts and ends between two samples is missed. On Windows both come from the Job Object when the run ends, and `peakRssMb` there is peak committed memory, not resident memory.

`--tier gate` (or `PROCTOR_TIER=gate`) marks a merge-gate run, the final check before you merge. A run marked this way skips the cache (unless `PROCTOR_CAS=force`) and runs Playwright with no failure cap.

#### Following a run

Each invocation has a `runId`. A remote attempt and its local fallback share it, with different `attemptId` values. Match both IDs to the pool's lease and release records. Proctor passes them to adapters in `TRACEPARENT` (`00-<runId>-<attemptId>-01`). A runtime probe has a separate attempt ID. Hybrid runs keep each remote attempt under `hybrid.attempts[]`, including attempts that fell back. Count distinct run IDs for requests. Exclude cache hits, joins and skips when counting executions.

`proctor.version` is the package label. `proctor.revision` is the checkout HEAD when known. Compare `proctor.digest` to distinguish source or compiled files even when a label or revision was reused. The Git adapter records its own `adapterDigest` because a wrapper can select a different installation. Older rows and adapters can lack this evidence.

- `at` records the start of scheduling and `finishedAt` records completion. For a whole local command, `waitMs` includes preparation and `queueMs` measures the time spent acquiring a slot. A local fallback also sets `remoteFallback: true`.
- `localOnly: true` marks commands kept here by the platform policy. `remoteCooldown: true` records a temporary pause for a command, executable or adapter in `cooldownScope`. A `routing` prediction records the local lane, expected wait when known, available durations, decision and mode. Predictions without a remote median are excluded from the estimated time gained.
- `prepareMs` covers the remote cache probe, hashing and claim together. `ms` on a remote attempt measures the adapter round trip separately.
- `remoteReport.startupMs` runs from Git adapter setup to the host's ready acknowledgment, or until setup failed. It includes `connectMs`, `snapshotMs` and observed `slotWaitMs` and `worktreeWaitMs`. These are portions of startup. `retries` records retried protocol outcomes in order.
- `executionMs` runs from acknowledgment to adapter completion, including output and teardown. A lost connection can truncate this observation. Missing means no observed start. `stage` and optional `reason` explain the last protocol state. Exit status and fallback remain authoritative.

For a single invocation, replace the example ID and use the paths for your machine. The projection leaves out arguments and working directories.

```sh
jq -c --arg id 'RUN_ID' 'select(.runId == $id) |
  {at, attemptId, kind, repo, remote, fallback, exit, code, proctor, osbox,
   templateVersion, waitMs, prepareMs, ms, remoteReport, attempts: .hybrid.attempts}' \
  ~/Library/Caches/proctor/runs.jsonl ~/.cache/osbox/events/*.jsonl
```

#### Lanes

- `fast`: `bun run check|lint|typecheck|format|knip`, `oxlint`, `tsrs`, `tsgo`, `tsc`, `biome`, `eslint`, `prettier`, `knip`.
- `heavy`: `bun test`, `bun run test*`, `bun run e2e*`, `bun run build*`, `playwright`, `vitest`, `jest`.
- Each lane has its own slot pool (`<home>/lane-slots/fast` and `<home>/lane-slots/heavy`), so fast checks don't queue behind test or e2e runs.
- `PROCTOR_SLOTS=off|auto|<N>` sets the heavy lane (`PROCTOR_HEAVY_SLOTS` overrides it). When slots are on, the fast lane gets its own `auto` pool of 2 to 6 (`PROCTOR_FAST_SLOTS` overrides it).
- A `bun scripts/run-e2e.ts` entry point shares browser admission with package scripts and Playwright. Set `proctor.e2eMaxLoadPerCore` in the root package.json (e.g. 0.75) to wait for the five-minute load before acquiring slots. `E2E_MAX_LOAD` overrides the absolute ceiling. A 15-minute timeout exits 75. A scheduled child receives `PROCTOR_E2E_ADMITTED=1` when this policy applied. Use `PROCTOR_WORKERS` for the Playwright worker count.
- Set `PROCTOR_RECEIPT` to a per-run JSONL path to collect queue and run durations, route and exit status without arguments. A remote duration includes transport. A 75 with the adapter's `nobin` receipt pauses automatic routing for that adapter, host, working directory and command for one minute. When the adapter identifies a missing direct executable, the pause also covers other arguments to that executable. Wrappers like `env` keep the exact command scope. Other 75s and transport loss (255) pause that adapter and host for a minute. Only a confirmed failure to start allows local fallback. Explicit `--remote` can probe during that minute.
- E2e runs (`bun run e2e*` except `e2e:serve`, and `playwright test`) run one at a time inside the heavy lane while other heavy runs carry on. Change this with `PROCTOR_E2E_SLOTS=<N>|off`.
- Pick a lane with `--lane` or `PROCTOR_LANE=fast|heavy`, or per script in `package.json`: `"proctor": { "lanes": { "check": "heavy" } }`.
- A repo can name a planner for a script, so a run with nothing to do ends without a slot or a host: `"proctor": { "plan": { "e2e:affected": "bun scripts/e2e-affected.ts --plan" } }`. proctor runs it with the script's own arguments and reads the last line it prints:
  - `{"run": false, "reason": "all 277 tests proven"}` ends the run as a pass.
  - `{"run": true, "script": "e2e", "tests": ["[desktop] › login.e2e.ts:12:7 › signs in"]}` also lets `PROCTOR_REMOTE_SPLIT` send only those tests.
  - A planner that fails or prints anything else changes nothing. `PROCTOR_PLAN=off` skips it.
- Without a declaration, a fast-named command whose recent local runs in that package took over a minute moves to the heavy lane. The median uses up to 20 successful whole runs and requires at least three. Each project, package directory, command and tier has its own history. The package path is relative to the worktree. Diff-scoped `*:affected` scripts stay in `fast`.
- A heavy command whose recent runs took 15 seconds or less (the same median) waits in the fast lane, so it doesn't queue behind a suite. Its log line keeps `lane: "heavy"` and adds `admittedLane: "fast"`. Browser runs, `*:affected` scripts and a lane you picked are left alone.
- A plain `bun test` naming one or two existing test files in a checkout can take a fast slot even before it has a median. This also works with per-file selection off. The shortcut excludes flags, gates, explicit lanes and runs with a known slow median.
- With automatic fast slots, **backfill** can admit one extra inner job when all heavy slots are occupied on arrival. It uses a separate lease, leaves every fast slot available and requires no fast holders or waiters. Explicit lanes and browser runs are excluded. Set `PROCTOR_BACKFILL=off` to disable it.
  - Timed `/usr/bin/time -l -o FILE bun test …` and timed `bun run test[:…]` jobs need normal memory pressure. Their history groups changing report destinations in the same repo and package while matching test arguments and the pass cache’s environment fingerprint. Affected scripts are excluded. At least three successful samples are required. The latest 20 durations must each be at most 15 seconds. A missing or invalid timing header, a failure, or a measurement over one average core or 1 GiB peak memory clears eligibility.
  - With automatic heavy slots too, `proctor run -- bunx oxfmt --write FILE…` or `--check FILE…` can qualify on the first run. Proctor checks for a local formatter and up to four explicit small source files totaling at most 256 KiB. Directories and glob patterns stay on the ordinary path.
  - Foreground `bun`, `node` and `python3` scripts inside or outside Git can also qualify with automatic slots. The last two matching runs in the last 256 KiB of the run log must be under an hour old, successful and 0.2–5 seconds long, with measured usage at most one average core and 512 MiB. The log stores a fingerprint of the directory, arguments, script metadata, tool search path and filtered environment. Missing measurements keep the job in its lane.
  - Proctor reserves CPU for the full fast pool plus the forecast. For formatters and scripts it also checks free memory, swap activity and compression. A stable elevated compression level is allowed if the forecast fits without raising the pressure tier. The log keeps `lane: "heavy"` and records `admittedLane: "backfill"`. Estimates cannot bound a job whose workload changes.

#### macOS QoS clamping

- `PROCTOR_CLAMP` is `off` by default, so runs aren't throttled with macOS `taskpolicy -c utility`.
- Set `PROCTOR_CLAMP=on|hourly` to clamp background worktrees. Foreground runs are never clamped.
- Other programs can lower your checks too: a battery saver, or an app that runs builds in the background. On macOS a job lowered to background priority runs several times slower, and tests with a timeout start failing. `proctor status` says how many active jobs are in that state, and `runs.jsonl` logs `throttled`, the share of the run spent there (0 to 1).
- `PROCTOR_QOS=ac` puts each job proctor starts back at normal priority while the Mac is on mains power, checking once a second. `PROCTOR_QOS=normal` does it on battery as well. The default, `inherit`, changes nothing. Speculative `proctor shadow` runs stay in the background.

#### Memory pressure and workers

- On macOS, proctor rates memory pressure as `normal`, `elevated`, `warn` or `critical` from `kern.memorystatus_vm_pressure_level` and `vm_stat` (compressor occupancy, swapout and compression rates).
- On Linux and Windows pressure is always `normal`. Windows also reports a load average of 0, so slot counts there don't shrink when the machine is busy.
- It sets `--parallel=<W>` on `bun test` and exports `PROCTOR_WORKERS` from the number of heavy runs and the current pressure. Change this with `PROCTOR_PARALLEL=off|<N>`.
- It sets `GOMAXPROCS` (a third of the cores for background runs, at least 4) and `GOMEMLIMIT` (`2GiB` to `8GiB`, scaled to RAM and pressure) unless they're already set.

#### Test Postgres sweeper

- `proctor sweep [--dry-run] [--max-age <minutes>]` removes idle `postgres:*` containers whose names match test, review, PR, `t3-*-db-*`, `bench-*`, `proctor-*` or `ephemeral-*` patterns (`_` works like `-` after those three), that are older than 120 min by default, and that have no client connected. A container it can't ask is left alone.
- It skips app databases, shared or PgRoll daemons, and containers labeled `proctor.keep=true`.
- It also runs in the background at most once every 30 min during heavy runs. Turn that off with `PROCTOR_SWEEP=off`.

#### Pass cache

- Passing (`exit === 0`) results are saved in `~/.cache/proctor/verdicts/` (`PROCTOR_CAS_DIR` overrides it, and with `PROCTOR_HOME` set they go in `<PROCTOR_HOME>/verdicts`).
- A run that matches an earlier pass in any worktree replays its saved stdout and stderr. Set `PROCTOR_CAS=on|shadow|off|force` to control this (`shadow` saves passes without replaying them).
- The key covers the command (ignoring `--parallel=N`), the folder inside the worktree, the runtime version, the HEAD commit, the environment, and a hash of the whole working tree: tracked and untracked files, hashed directly so your git index isn't touched. Single-file `bun test <file>` runs use the same tree hash, because tests can read files they don't import, such as migrations or fixtures.
- Gitignored files count too: `.env` files and generated sources by content (by size and modification time above 2 MB), and each `node_modules` by whether it's installed. Hidden folders, report folders, logs and build caches are left out.
- Environment variables count except session, terminal, token and agent variables (`PATH`, `TERM*`, `SSH_*`, `PROCTOR_*`, anything with `SESSION` or `TOKEN` in its name, and similar).
- Outside state such as a running database isn't in the key, so a change there can replay a stale pass. See [When a cached pass looks wrong](#when-a-cached-pass-looks-wrong).
- One hit in every `PROCTOR_CAS_VERIFY` (10 by default, `0` turns it off) runs instead of replaying and logs `cas: "verify"` with `casVerify: "match"` or `"mismatch"`. A mismatch deletes the saved pass and shows up in `proctor report`.
- A merge-gate run logs `inputKey`, the key its inputs would have, and never replays by it. Rows with the same `inputKey` are gates that ran again on unchanged files.
- Merge-gate runs skip the cache unless `PROCTOR_CAS=force`: `PROCTOR_TIER=gate`, `playwright`, `e2e*` and `bun run land`.
- For a diff-scoped script (`test:affected`, `check:affected`), the key also covers the commits of origin's default branch, `main` and any branch its arguments name.
- Commands that write output files skip it too: `bun run build*`, and `tsc` or `tsgo` without `--noEmit`.
- Full output is teed as it runs to `<home>/logs/<timestamp>-<pid>.log`. proctor keeps 30 days of them (about 3 GB at 2,000 runs a day) and clears older ones at most once an hour.

#### Per-file test cache

- Plain `bun test` and `bun run test*` scripts that call `bun test` directly cache each test file's pass against the files it read.
- A saved pass also depends on `package.json`, `bunfig.toml`, `tsconfig.json` and every `.env*` file, both at the root and in the folder the tests run from, and on files named by `--env-file` or `--tsconfig-override`. A test that runs another program (`Bun.spawn`, `Bun.$`, `child_process`) is keyed on the whole tree.
- By default the tests in one file run together, in order. If no test relies on an earlier one in its file, set `PROCTOR_SHARD_MIN_MS=10000` to split a file that takes 10 s or more across free cores.
- If a repo's test script wraps `bun test` (to start a test database, say), declare the wrapper in `package.json`:

  ```json
  "proctor": {
    "testRunner": {
      "command": "bun scripts/test-with-db.ts",
      "inputs": ["scripts/test-with-db.ts", "packages/db/drizzle/**"]
    }
  }
  ```

- Any `test*` script that starts with `command` and names test paths runs the uncached files as `<command> <bun test flags> <files>`, with flags in `--flag=value` form. Your wrapper has to pass those arguments on to `bun test`.
- `inputs` lists globs, relative to the package folder, of files the runner reads outside test imports, such as migrations behind a seeded database. Changing a matching file reruns every test that uses that runner.
- Don't pass `--no-isolate` while `PROCTOR_TRACE_DIR` is set. Each file needs its own module cache to be traced, and Bun keeps `--no-isolate` even after `--isolate`. Results are still correct, but only the last file of each batch gets cached.
- Without test paths, the runner picks its own suites and proctor caches the run as a whole.

#### Warm services

- A repo can keep a service such as a test database running between checks by declaring it in `package.json`:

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

- Each `proctor run` in that repo passes `env` to the command and holds a lease under `<home>/warm/` while it runs.
- Once every lease is released and `idleMinutes` (15 by default) have passed since the last run ended, a detached reaper runs `stop` from the worktree root.
- Your scripts keep the service's state fresh. proctor keys cached passes on files, not on what's in the service, so rebuild that state when its inputs change and list those paths in `testRunner.inputs`.
- Set `PROCTOR_WARM=off` to run without `env` and without a lease.

#### Remote lane

- With `PROCTOR_REMOTE=<program>` set, heavy runs in any repo (or only the repos in comma-separated `PROCTOR_REMOTE_REPOS`) go to `<program>` when other heavy runs are queued or every heavy slot is busy, or for an e2e run, when it would wait for an e2e slot. Runs stay local while a heavy slot is free, and so do `bun test` commands that name one or two files, since those may hit the per-file cache or use the fast lane.
- Set `PROCTOR_REMOTE_LOCAL=zsh,time,swift` to keep tools that rely on this machine here, even with `PROCTOR_REMOTE_FORCE=1`. Proctor checks the executable before contacting the adapter, including straightforward `env NAME=value command` forms. A relative path such as `./tools/swift` remains a separate command. Explicit `--remote` and `--hybrid` override the list.
- For ordinary overflow, `PROCTOR_ROUTING=on` (default) compares local duration plus expected slot wait with remote duration including setup. Each median needs three successful whole runs. With only a short local median, a free fast slot wins. When slots are busy, proctor needs enough known, unexpired finish estimates to make room under the current cap. A queue or too few estimates keeps remote overflow available. Local cached passes still require the usual recheck and verification sampling.
- `PROCTOR_ROUTING=shadow` records predictions while sending overflow as usual. `off` skips predictions. Explicit routes, pinned lanes, gates, affected scripts, browser runs, splits, compound commands and per-file selection keep their own routing rules.
- proctor calls `<program> <worktree> -- <command...>` with `PROCTOR_REMOTE_CWD` set to the folder inside the worktree and `PROCTOR_REMOTE_CACHE` set to `<home>/remote`, then exits with `<program>`'s exit code.
- Exit code 75 means the run didn't start remotely (the host didn't answer or the upload timed out). Overflow runs then run locally and log `fallback: "local"` in `runs.jsonl`. Runs sent with `--remote` exit 75.
- `proctor run --remote` sends that run in any lane. It needs `PROCTOR_REMOTE` (and the repo in `PROCTOR_REMOTE_REPOS`, if that's set), and exits with an error instead of running locally when either is missing.
- Remote runs skip local warm services and the per-file cache. Their `runs.jsonl` line records `remote` (`asked`, `e2e`, `forced`, `queued`, `full` or `idle`) and `waitMs: 0`. A `--hybrid` run records `remote: "hybrid"` with its local queue wait.
- Before sending a cacheable run, proctor calls `<program> --runtime <worktree> -- <bin>`, where `<bin>` is the command's first word. `<program>` prints one line naming the host and `<bin>`'s version (for example `build-vm Linux x86_64 1.3.4`), and that line takes the place of the local runtime version in the cache key. Remote passes replay only for remote runs that print the same line. Hits replay without syncing, misses tee output to `<home>/logs` and save passes as usual, and sampled `PROCTOR_CAS_VERIFY` hits rerun remotely.
- If `--runtime` exits non-zero or prints nothing, the run goes remote without caching. Merge-gate runs (including `--tier gate`) and commands that write output files skip both the cache and `--runtime`.
- `PROCTOR_REMOTE_CORES=<N>` sets `--parallel=<N>` on `bun test` commands sent remotely, including `bun run test*` when that script is just `bun test …` (no env prefix, runner or pre/post script), which goes as that `bun test`. A `--parallel` already given stays as it is. An e2e run gets the number as `PROCTOR_WORKERS`.
- An e2e run sent remotely gets `PROCTOR_REMOTE_JOB=1`, so a suite that holds back on a shared machine can use the whole host.
- `PROCTOR_REMOTE_FORCE=1` sends every heavy run of a listed repo remotely, including runs started by shims, where you can't add `--remote`.
- `PROCTOR_REMOTE_E2E=<repos>` (comma-separated, or `all`) sends every e2e run of those repos (`e2e`, `e2e:*` scripts, or `playwright test`) remotely in any lane, while unit tests follow the usual rules. Use it when the remote host runs browser tests more reliably than a busy local machine.
- `PROCTOR_REMOTE_IDLE=<command>` sends a heavy run that would otherwise stay local (a free lane, not a short `bun test`, not an e2e run outside `PROCTOR_REMOTE_E2E`) to the remote host when `<command>` exits 0 within 3 s. Use it for hosts billed by the started hour that are already up with paid time left.
- `scripts/remote-git` does this over SSH to `PROCTOR_REMOTE_HOST`:
  - It keeps one SSH connection per host open between runs (`PROCTOR_REMOTE_PERSIST`, `10m` by default), snapshots the working tree as git objects, sends only the objects the host lacks, and checks out into `~/proctor/<repo>/<worktree name>`. When HEAD moves, it sends HEAD and its last 30 commits.
  - `bun install` runs only when `bun.lock` or a `package.json` changed. Files left by earlier runs are removed unless `.gitignore` covers them.
  - When the host has under 2 GiB of disk free, worktrees under `~/proctor` that no run used for an hour are removed, oldest first, before the run starts. The next run from one of them sends it again.
  - Files the run changed or created come back into your worktree, and proctor lists them. For ignored files, only what the run wrote in a test report folder (`playwright-report`, `test-results`, `.report`, `.results` and similar) comes back. Name more in `package.json` as git pathspecs: `"proctor": { "artifacts": ["out/*.json"] }`. A file you edited, created or deleted during the run stays as you left it, and the run's copy goes to a folder proctor names. Nothing is deleted on your machine. Reports over `PROCTOR_REMOTE_FILES_LIMIT` megabytes in total (`100` by default) stay on the host. `PROCTOR_REMOTE_FILES=off` turns all of this off. A file of 32 KB or more is sent only when no run in the last week brought the same content to this machine, so screenshots that look the same in every run cost nothing after the first.
  - The host gets origin's default branch, your branch's upstream, your local copy of the default branch, and any branch the command names, with enough history to find where HEAD left them. So `git diff origin/main...HEAD` gives the same answer there. A branch more than 500 commits from HEAD stays behind, and proctor says so.
  - The sync and the run share one SSH command, so each run costs one round trip on top of the check. One run at a time uses each remote worktree, and `PROCTOR_REMOTE_SLOTS` caps runs on the host (a number, `off`, or a quarter of the cores by default). Extra runs wait on the host.
  - It sends tracked files, untracked files, and gitignored files such as `.env` and generated sources. Gitignored hidden folders, report folders and `node_modules` stay local.
  - If HEAD shares history with `origin` (its upstream or `origin/HEAD`), the host fetches that pushed commit from `origin`, so only newer objects upload from your machine. If the fetch fails (for example, the host has no access to the repo), everything uploads from your machine and fetching is skipped for an hour. Turn it off with `PROCTOR_REMOTE_FETCH=off`.
  - The host fetches with its own git credentials unless `PROCTOR_REMOTE_TOKEN` names a command that prints a token for the origin URL it gets. The host's `bun install` uses the same token for dependencies that come from git: their `git+ssh://` and `git@host:` URLs on the origin's host go over https, so a private dependency in the same GitHub App installation installs without an SSH key on the host. The token is minted on your machine, sent over the SSH connection and never stored on the host. `scripts/github-app-token` is such a command: it prints a read-only GitHub App token, valid for an hour and reused until 5 minutes before it expires. It needs `PROCTOR_GITHUB_APP_ID`, the app's private key at `~/.config/proctor/github-app.pem` (or `PROCTOR_GITHUB_APP_KEY`), and the app installed on the repo's owner.
  - Uploads that take longer than `PROCTOR_REMOTE_UPLOAD_LIMIT` seconds (`60` by default, `0` for no limit) stop with exit 75, so overflow runs fall back to the local machine.
  - A run that hears nothing from the host for `PROCTOR_REMOTE_SILENT_LIMIT` seconds (`900` by default, `0` or `off` for no limit) is stopped, and the message names the stage it went quiet in. Waiting for a slot doesn't count. Before the job starts it exits 75, so the run falls back to the local machine; once the job runs it exits 124.
  - Git LFS files arrive as pointers, submodules arrive as empty folders, and the remote command gets no stdin, because stdin carries the git objects.
  - `PROCTOR_REMOTE_SSH` sets the SSH command (it must accept OpenSSH `-o` options), `PROCTOR_REMOTE_WAKE` sets the command that resumes a paused host, and `PROCTOR_REMOTE_TIMING=1` prints how long connect, snapshot, sync and run took.
  - `--runtime` prints the host name (or `PROCTOR_REMOTE_RUNTIME_HOST`, to share passes across a pool of identical hosts), `uname -sm`, and the first line of `<bin> --version`.
- `scripts/remote-rsync` uses `rsync` with a new SSH connection for each step. It sends every gitignored file except `node_modules` and forwards stdin, and takes about 25 s per run through an SSH gateway where `remote-git` takes about 1 s.

#### Playwright e2e

- On non-gate Playwright runs (`bun run e2e*`, `playwright test`), proctor saves failure logs, runs the spec files that failed last time first (then the rest of the suite, so none are skipped), and adds `--max-failures=2`. Change this with `PROCTOR_E2E_MAX_FAILURES=<N>|off` and `PROCTOR_E2E_FAIL_FIRST=on|off`. Merge-gate runs (`--tier gate` or `PROCTOR_TIER=gate`) always run with no failure cap.
- When a repo has a traced spec manifest (`<home>/e2e-rts/<repo>.json` or `.proctor/e2e-rts.json`), non-gate runs use it to pick specs (`PROCTOR_E2E_RTS=on|off`): docs-only edits skip the suite, and route or feature edits run only the specs they reach. A change to an unmapped, shared-core or config file runs the full suite.
- `PROCTOR_REMOTE_SPLIT=<N>` (off by default) spreads one remote run over up to N hosts at once, for the scripts a repo names in `proctor.split`. `PROCTOR_REMOTE` then has to give each run a host of its own, as a sandbox pool does.

  ```json
  "proctor": {
    "split": {
      "e2e": { "together": ["^\\[setup\\]|@needs-setup"], "reports": "e2e/.blob-report" }
    }
  }
  ```

  - The script has to pass its arguments on to Playwright. proctor lists the tests here, packs them by how long each took before (`<home>/e2e-durations/<repo>.json`) and sends each host its part as a `--test-list`. It uses one host per 2 minutes of test time at most.
  - `PROCTOR_REMOTE_BATCHES=auto` tries two pieces per host on large suites when at least two of the last three clean runs at that concurrency had a slowest shard more than a minute, half the median and twice measured setup behind the median. It returns to a single wave after a failed, retried or slower trial. The automatic trial skips runs with forwarded arguments or planner-selected tests. Set `1` for one wave or `2`, `3` or `4` to request more pieces explicitly.
  - An available worker takes the next piece. With four hosts and two pieces each, up to four of the eight pieces run at once. Each dispatch can lease a different box. Playwright keeps dependent groups together and may use fewer pieces for short suites. A split logs the concurrency cap in `split.hosts`, planned pieces in `split.pieces`, and attempts including retries in `split.shards`. Each remote attempt includes its own `attemptId` and any adapter timing receipt.
  - `together` lists patterns of Playwright's own test lines (`[project] › spec:line:column › title`). All tests that match one pattern run on one host. Use it for tests that need something another test makes.
  - `reports` names an ignored folder for each host's part of the report (Playwright's blob format, in a folder a remote run brings back). proctor joins the parts with `playwright merge-reports`.
  - Each Playwright dispatch gives the adapter `PROCTOR_REMOTE_TEST_COUNT`, the number of tests on that list. An adapter can use it to spend more time picking a worker for a large batch. A retry carries its own smaller count.
  - Each test needs a matching result line. A closing total alone cannot prove the right tests ran. Proctor separates JSON server logs attached to a duration and records `recovered`, `counted` and `unreported` on each shard. Tests without a result go out once more and run here when no host takes them. A retry cannot erase a reported failure.
  - A script that ends with `bun test …` can be split too: `"split": { "test": {} }`. Each host gets `--shard=<i>/<N>`, and Bun shares the files out by the script's `--timings` file. When some files must not share a host, name the repo's own command instead: `"test": { "shard": "bun scripts/test-shard.ts {shard}" }`. It gets the script's arguments and has to print Bun's line, `<i>/<N>: running <files>/<all> test files`. The run passes only when every shard passed and the files they ran add up to all of them. Such a script goes to the hosts when it would go to one, for example with `--remote` or when the heavy lane is full.
  - proctor reads `proctor.split` and lists the tests in the folder the command runs in. In a monorepo, put it in the `package.json` of the package that has Playwright, and run the script there.
  - A run with its own `--shard`, `--test-list`, `--last-failed`, `--reporter` or `--repeat-each` goes to one host as usual. So does one whose tests can't be listed. proctor prints why.
- `--hybrid` and `PROCTOR_REMOTE_HYBRID=<repos>|all` split Playwright into `--shard=1/N..N/N` and run the shards at once across local slots and `PROCTOR_REMOTE`. A remote shard that exits 75 runs locally.

### Other commands

- `proctor status`: active runs by lane, memory pressure, slot caps and cache stats.
- `proctor report [--since <date>]`: passing runs by lane, cache hit rate, time saved and verify mismatches.
- `proctor report --usage [--since <date>] [--until <date>] [--json]` compares local and remote work. The window selects requests by start time, inclusive at the start and exclusive at the end. Use ISO dates with an offset for local time. Repeat `--exclude-repo <name>` to omit fixture repositories. JSON includes every project, Proctor build, command comparison and OSBox build/template group.
  - Each request has one final result. Failed remote starts and local fallbacks count separately as work. Replays, joins, skips and failed unscoped runs from the filesystem root are separated out. Older logs use reconstructed times where possible and omit aggregate timings that cannot be reconstructed.
  - Overflow overlap counts a successful remote-only overflow that fits inside one other heavy job's local wait with over one second left. Historical waits include preparation and require a whole-command resource sample. Older remote completions require a matching OSBox release. Overlap measures concurrency. Estimated net time compares actual completion with the other route's prediction, which may be wrong. A negative value means the chosen route took longer than the estimate for the alternative.
  - The same-command comparison uses at least three successful whole commands on each side. It groups by project, package, command and tier, prints a short label and hash, and omits arguments. Input changes and different machine loads can affect the comparison.
  - OSBox events default to `$OSBOX_CACHE_DIR/events` or `~/.cache/osbox/events` under the usual cache root. With a custom `PROCTOR_HOME`, supply `--osbox-events <directory>` or set `OSBOX_CACHE_DIR`. Runs and attempts match by trace IDs. Older splits match by parent run ID. Unmatched or missing box time stays unpriced.
  - OSBox start times cover recorded `up` events matched to the run, attempt, slot and box. Warm, resumed and newly created boxes are reported separately. A lease without an observed start contributes no timing sample.
  - Pass `--hourly-usd <box rate>` for estimated spend. Shared lease time counts once per box. The idle model uses the timeout recorded by the Git adapter under OSBox, defaulting to 30 minutes for missing receipts. Override the whole window with `--idle-minutes <minutes>` or `OSBOX_IDLE_MS`. Idle stops at a recorded pause, replacement, removal or the end of the window. Other known leases are excluded from idle. Use `--billed-usd <amount>` to report a bill for the selected work separately. Cost per pass includes the cost of failures and uses successful remote-only results as the denominator.
- `proctor sweep [--dry-run] [--max-age <minutes>]`: list or remove idle test Postgres containers.
- `proctor cas <stats|clear>`: show or clear the pass cache.
- `proctor last-fail`: this worktree's newest failed run, with the command, exit status, failing test files and failure lines from the log, whether it has passed since, and the command to run it again.
- `proctor warm [list|stop [<name>] [--force]]`: list warm services with their active runs and idle time, or stop them (`--force` stops one that a run still holds).

### The shims

`shims/bun` routes these commands through `proctor run` and passes everything else to the real tool. `shims/bunx` and `shims/npx` are symlinks to `shims/bun`, and `shims/proctor` is a symlink to the CLI.

- `bun test`
- `bun run <script>` for `check`, `test`, `typecheck`, `lint`, `e2e`, `build` (each with its `:` forms, except the service and watch suffixes below) and `knip`, including behind `--filter`: `bun run --filter web typecheck`, `bun --filter web run test`
- `bun x <tool>`, `bunx <tool>` and `npx <tool>` for `tsc`, `tsgo`, `tsrs`, `oxlint`, `eslint`, `biome`, `prettier`, `knip`, `vitest`, `jest` and `playwright test`

Watch and interactive modes pass straight through: `--watch`, `--watchAll`, `--hot`, `--ui` and `*:watch` scripts. So do service scripts (`*:up`, `*:down`, `*:status`, `*:start` and `*:stop`). Scripts started inside a proctor run see `PROCTOR_JOB=1` and pass through too.

### `takeSlot`

```ts
import { takeSlot } from "@valuinn/proctor";

const release = await takeSlot({ priority: 60_000 });
try {
  await runSuite();
} finally {
  release();
}
```

`takeSlot` waits for one of a set of slots that its callers share across repositories, so suites started outside `proctor run` take turns. These slots are separate from `proctor run`'s lanes. `priority` is the expected duration in milliseconds. Shorter runs go first, and a run that has waited long enough moves ahead of shorter ones. `count` sets the pool size (a quarter of the cores by default, at most 4, and `0` turns the budget off).
