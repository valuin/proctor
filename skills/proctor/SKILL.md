---
name: proctor
description: >-
  Install, configure and use proctor (`@valuinn/proctor`), the machine-wide scheduler that queues test, typecheck, lint and e2e runs across every repo, worktree and agent on one machine, replays passes it has already seen, and can send heavy runs to a remote SSH host. Use when someone wants to install or set up proctor, when several agents or worktrees run checks at once and the machine swaps or stalls, when they mention its shims, slots, lanes, `PROCTOR_*` variables, a cached pass that replayed, `proctor status`/`report`/`last-fail`, or want test runs offloaded to a VM or sandbox over SSH, even if they don't name proctor.
---

# proctor

proctor sits in front of `bun`, `bunx` and `npx` through shims on `PATH`. Every check goes through one queue per machine: fast checks (lint, typecheck) get their own lane so they never wait behind tests, heavy runs share a budget sized from cores and memory pressure, and a pass already seen in another worktree replays in under 0.1 s. The README (`$(npm root -g)/@valuinn/proctor/README.md`, or github.com/valuin/proctor) is the reference; this skill is the setup path and the habits that keep a busy machine healthy.

Pick the branch from what the person asked:

- **Install**: "set up proctor", "my machine dies when agents run tests". → Install, then Configure.
- **Remote host**: "send tests to my VM", "use a sandbox for e2e". → Remote host (needs Install done).
- **Day to day**: how to run checks, why a pass replayed, how to time something. → Working with proctor.
- **Something's wrong**: → Troubleshooting.

## Install

1. **Check the prerequisites**: Node 22.18 or later (`node -v`), `git`, and the person's OS. Docker only matters for `proctor sweep`.
2. **Install the package**: `npm i -g @valuinn/proctor`.
3. **Put the shims first on `PATH`** (macOS and Linux). The line has to reach every shell that runs checks, and agent harnesses mostly start *non-interactive* shells, which read `~/.zshenv` (zsh) or `BASH_ENV`, not `~/.zshrc`. So write it to `~/.zshenv` for zsh users, `~/.bashrc` plus `~/.profile` for bash:

   ```sh
   echo "export PATH=\"$(npm root -g)/@valuinn/proctor/shims:\$PATH\"" >> ~/.zshenv
   ```

   The path is resolved now, so rerun this after switching Node versions with a version manager (nvm, mise, fnm), or the shims point at the old install.
4. **Windows** has no shims yet. Skip step 3 and run checks as `proctor run -- <command>`. `npm i -g` also brings `proctor-helper` (`@valuinn/proctor-win32-x64` or `-arm64`), which holds each run's processes in a Job Object. If `proctor run -- node -e 0` prints `no proctor-helper for win32-…`, the platform package didn't install; reinstall, or point `PROCTOR_HELPER` at a helper binary.

Done when, in a fresh non-interactive shell (`zsh -c 'which bun; proctor status'`), `which bun` prints a path ending in `@valuinn/proctor/shims/bun` and `proctor status` prints lane caps. On Windows: `proctor run -- node -e 0` exits 0.

## Configure

Slot caps are **off** by default, so a fresh install queues nothing. Turn them on in the same file as the `PATH` line:

```sh
export PROCTOR_SLOTS=auto      # heavy lane sized from cores and memory pressure; fast lane gets its own pool
```

Leave the rest at defaults until something calls for it. The ones people reach for:

| Variable | When |
|---|---|
| `PROCTOR_E2E_SLOTS=<N>` | e2e suites that can safely run more than one at a time (default 1) |
| `PROCTOR_PARALLEL=off\|<N>` | override the `--parallel` proctor adds to `bun test` |
| `"proctor": { "lanes": { "check": "heavy" } }` in `package.json` | a script proctor puts in the wrong lane |

Done when `proctor status` shows non-zero fast and heavy caps in a fresh shell.

## Working with proctor

These habits are what keep several agents on one machine from undoing each other's work. Put the ones that apply into the repo's `AGENTS.md` / `CLAUDE.md` when you set proctor up, so every agent reads them.

- **Run checks the normal way.** `bun test`, `bun run typecheck`, `bunx tsc` go through the shims. Anything the shims can't see (a tool by path, `node --test`, a script file) goes through `proctor run -- <command>`. A shim that catches nothing is a missing `PATH` line, not a reason to bypass proctor.
- **One throttle.** proctor already queues every check machine-wide. Extra locks, lane files or "wait for the other agent" logic on top queue the same job twice.
- **Wait for your own runs.** A subagent's background tasks die when its turn ends, so a suite it started in the background is killed unrecorded. Run long suites in the foreground (or block on them) before ending the turn.
- **One log per agent.** Send output to a path only that agent writes (its scratchpad, or a name with the agent or lane in it). A shared `test.log` is truncated by the next run.
- **Stop processes by port**, e.g. `kill $(lsof -tiTCP:5173 -sTCP:LISTEN)`. `pkill -f vite` or `pkill -f playwright` also kills every other agent's servers.
- **Copy commands, not their overrides.** An inline `PROCTOR_REMOTE=` or `PROCTOR_LANE=` copied from another session turns off routing the environment set on purpose.
- **Read replays for what they are.** A cached pass prints the earlier run's output and logs `cas: hit`. To make a run real: `proctor run --no-cas -- <command>`, or `--tier gate` for the final check before a merge (gates never replay). The cache key covers the working tree, HEAD, gitignored inputs, the tool's version and the environment.
- **Find the failure, not the scrollback.** `proctor last-fail` prints this worktree's newest failed run and the command to rerun it. `proctor report` shows hit rate and time saved; `proctor status` shows what's running per lane.
- **Time things as jobs.** For a benchmark, `proctor run --no-cas -- <command>` and read `ms` (run time) and `waitMs` (queue wait) from the run's line in `runs.jsonl`. If a timing tool sets per-run environment variables (hyperfine sets `HYPERFINE_ITERATION` and `HYPERFINE_RANDOMIZED_ENVIRONMENT_OFFSET`), unset them, because the environment is part of the cache key and every run becomes a miss.
- **Suites started outside a shim** can take turns among themselves with `takeSlot` from `@valuinn/proctor`, whose slots are separate from `proctor run`'s (see the README).

## Remote host

When every local heavy slot is busy, proctor can send the next heavy run to any host it can reach over SSH, instead of making it wait. Runs stay local while a heavy slot is free.

1. **Prepare the host**: a Linux or macOS machine with `git`, the same runtimes the repo's checks need (Node, Bun, Playwright browsers for e2e), and key-based SSH. Docker only if the checks start containers.
2. **Add it to `~/.ssh/config`** with a short `Host` name, and confirm `ssh <host> 'git --version && bun --version'` works without a password prompt.
3. **Point proctor at it**, in the same env file as before:

   ```sh
   export PROCTOR_REMOTE="$(npm root -g)/@valuinn/proctor/scripts/remote-git"
   export PROCTOR_REMOTE_HOST=<host>                       # the Host from ~/.ssh/config
   export PROCTOR_REMOTE_WAKE="<command that resumes it>"  # only for hosts that sleep
   ```

   `remote-git` keeps one SSH connection open, sends only the git objects the host lacks, and runs the sync and the check in one round trip. If the repo pulls private git dependencies on the host, see `PROCTOR_REMOTE_TOKEN` in the README.
4. **Decide what goes remote beyond overflow**: `PROCTOR_REMOTE_E2E=<repo>,<repo>` sends those repos' e2e runs there always; `PROCTOR_REMOTE_FORCE` sends every heavy run. `PROCTOR_REMOTE_IDLE=<command>` is only for hosts billed by the started hour that are already up; leave it unset for per-second billing.
5. **Sandboxes that sleep when idle** (E2B-compatible providers such as OpenScale): put a pool wrapper in front of `remote-git`, as the README's "Pools of auto-sleeping sandboxes" section describes. [osbox](https://github.com/valuin/osbox) is one that claims and wakes pooled boxes. With per-second billing, shorten `PROCTOR_REMOTE_PERSIST` (for example `60s`): an open SSH connection keeps a box awake.
6. **Split long suites over several hosts** (needs a pool, so each run gets a host of its own): export `PROCTOR_REMOTE_SPLIT=4`, then name the scripts in the repo's `package.json`:

   ```json
   "proctor": {
     "split": {
       "e2e": { "together": ["^\\[setup\\]"], "reports": "e2e/.blob-report" },
       "test": {}
     }
   }
   ```

   `together` keeps tests that need each other on one host, and only the person or the specs can tell you which those are. Put the block in the package that has Playwright and run the script from its folder. The README's `PROCTOR_REMOTE_SPLIT` entry has the rules. It works when the run prints `<n> tests on <h> hosts` and `<n>` is the whole suite.

Done when `proctor run --remote -- <one heavy check>` exits with the check's own result and its line in `<home>/runs.jsonl` (`proctor status` prints `<home>`) carries a `remote` field, the reason it went remote. Exit code 75 means the run never started on the host: check SSH, then the host's toolchain.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `which bun` isn't the shim inside an agent | `PATH` line is in `~/.zshrc`, which non-interactive shells skip; move it to `~/.zshenv` |
| Nothing ever queues | `PROCTOR_SLOTS` unset (caps are off by default) |
| A run passed instantly with old output | a replay (`cas: hit`); rerun with `--no-cas` if you need it real |
| Every run is a cache miss | something changes per run in the environment or the tree (a timing tool's env var, a generated file the check writes) |
| `proctor run --remote` exits 75 | never started on the host: SSH, `PROCTOR_REMOTE_HOST`, or a missing runtime there |
| A remote run fell back to local | host unreachable or upload over 60 s; `runs.jsonl` shows `fallback: "local"` |
| A long suite still goes to one host | the output says `<script> is not split over <h> hosts: <why>`; no such line means the `package.json` where it ran doesn't name the script in `proctor.split`, or `PROCTOR_REMOTE_SPLIT` is unset |
| Shims point at a deleted Node version | rerun the `echo … >> ~/.zshenv` line after switching Node, and remove the old line |
| proctor's own test suite fails under the shims | clear `PROCTOR_*` variables before running it, or tests read the live config |
