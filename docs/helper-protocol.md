# proctor-helper protocol

`proctor-helper` is a small native binary that gives `src/tree.js` what Node can't on Windows: a process tree that is contained, outlives proctor and can be measured. `src/tree.d.ts` is the JS side of this contract.

## Finding the binary

1. `PROCTOR_HELPER`, when set, is the path to the binary.
2. Otherwise the optional dependency `@valuinn/proctor-<process.platform>-<process.arch>` provides `bin/proctor-helper` (`proctor-helper.exe` on Windows).
3. Phase 1 needs it on Windows only. macOS and Linux keep the process-group adapter.

## `proctor-helper run [options] -- <argv...>`

Starts `argv` as a tree and waits for the whole tree, not only the direct child.

Options:

- `--usage`: report peak memory and CPU time in the exit event.
- `--background`: run the tree at below-normal priority.
- `--control <name>`: the helper creates this named pipe (`\\.\pipe\<name>`) or Unix socket and serves the control channel on it.

Windows behaviour:

- Creates a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and without breakaway flags, and starts the command inside it with `PROC_THREAD_ATTRIBUTE_JOB_LIST`, so no descendant can start outside the job.
- Passes only its stdin, stdout and stderr to the command (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`).
- Resolves the command through `PATH` and `PATHEXT`. Runs `.cmd`/`.bat` through `cmd.exe /d /s /c` with cmd.exe escaping (the rules cross-spawn uses).
- Ignores console control events itself. The tree stops only on a `stop` request or when the helper dies, and the helper's death ends the job.
- Exits once the job's active process count reaches zero, with the direct child's exit code.

Exit codes of the helper itself: `127` the command was not found, `126` it could not start, `125` the helper failed (message on stderr). Otherwise the direct child's code.

### Control channel

Newline-delimited JSON. The channel closing never stops the tree, because proctor may be killed while its job runs.

Helper to proctor:

- `{"event":"started","pid":<command pid>}`
- `{"event":"exit","code":<int>,"peakMemMb":<int>,"cpuMs":<int>,"wallMs":<int>}`. `peakMemMb` is the job's peak committed memory, not RSS.

Proctor to helper:

- `{"op":"stop","graceMs":<int>}`: ask the tree to exit (send `CTRL_BREAK_EVENT` where the console allows it), then `TerminateJobObject` after `graceMs`.

## `proctor-helper start-time <pid>`

Prints when process `pid` started, in epoch milliseconds (`GetProcessTimes` creation time), or `0` when it is gone or can't be opened. Exit code 0 either way.

## `proctor-helper health`

Prints one JSON object of raw machine readings. `src/pressure.ts` turns them into tiers and diffs the CPU ticks between calls.

```json
{"totalBytes":0,"availBytes":0,"commitTotalBytes":0,"commitLimitBytes":0,"idleTicks":0,"kernelTicks":0,"userTicks":0}
```

Sources: `GlobalMemoryStatusEx`, `GetPerformanceInfo`, `GetSystemTimes`.
