# proctor-helper

The native half of [docs/helper-protocol.md](../docs/helper-protocol.md): on Windows it holds a
command's process tree in a Job Object so the tree is contained, outlives proctor and can be
measured. `src/tree.js` starts it detached and talks to it over a named pipe.

## Layout

| File | What only it knows |
|---|---|
| `src/cmdline.rs` | PATH/PATHEXT resolution and the command-line quoting (MSVCRT for programs, cmd.exe escaping for `.cmd`/`.bat`) |
| `src/json.rs` | The control messages' shapes |
| `src/win/job.rs` | The Job Object's limits and accounting, and the completion port everything waits on |
| `src/win/spawn.rs` | How the command starts inside the job (job list, handle list, creation flags) |
| `src/win/control.rs` | The named pipe's lifecycle (listen, read, reconnect, write) |
| `src/win/console.rs` | Ignoring console events, and delivering `CTRL_BREAK_EVENT` to the tree |
| `src/win/run.rs` | The `run` lifecycle: running, stopping, terminated, exit |
| `src/win/probe.rs` | `start-time` and `health` readings |
| `src/bin/proctor-fixture.rs` | Test-only stand-in command (not shipped) |
| `fake-helper.mjs` | A Node stand-in for macOS/Linux tests of the JS side (see below) |

## Behaviour the protocol leaves open

- **Exit code of a terminated tree**: when a stop's grace runs out, `TerminateJobObject` gives
  every process exit code `1`, so the helper exits `1` and the exit event says `"code":1`.
- **Exit event fields**: `peakMemMb` and `cpuMs` appear only with `--usage`; `code` and `wallMs`
  always. A code above `i32::MAX` (an NTSTATUS such as `0xC000013A`) is written as the negative
  `i32`, as Node reports it.
- **Reconnecting**: the pipe serves one client at a time. When the client closes, the helper
  listens again; every new connection first receives `started` (once the command has a pid). A
  second helper given a pipe name already in use exits `125`.
- **Connecting**: the pipe exists before the command starts, but not before the helper process
  runs, so a client retries `ERROR_FILE_NOT_FOUND` (and `ERROR_PIPE_BUSY`) briefly.
- **Graceful stop**: the command starts with `CREATE_NEW_PROCESS_GROUP`. A helper with a console
  sends `CTRL_BREAK_EVENT` to that group; a detached helper (no console) starts the command with a
  hidden console of its own (`CREATE_NO_WINDOW`), and `stop` briefly attaches to it to send the
  break. `graceMs: 0` skips the break and terminates at once.
- **Resolution**: `PATH` only, not the current directory. A name with a directory part is not
  searched. `.cmd`/`.bat` run as `%SystemRoot%\System32\cmd.exe /e:ON /v:OFF /d /s /c ""<file>" <args>"`
  with the escaping Rust's standard library uses since BatBadBut; arguments holding a line break
  or NUL are refused (exit 126).
- **Background**: `--background` is a job limit (`JOB_OBJECT_LIMIT_PRIORITY_CLASS`, below normal),
  so it binds every descendant.
- **POSIX**: every subcommand exits 125. proctor keeps its process-group adapter there.

## Using it from JS (Lane B)

```js
import { controlPath, helperPath } from "./helper.js";

const exe = helperPath(); // PROCTOR_HELPER, else @valuinn/proctor-<platform>-<arch>/bin/proctor-helper(.exe), else undefined
const name = `proctor-${process.pid}-${nonce}`;
const helper = spawn(exe, ["run", "--usage", "--control", name, "--", ...argv], {
  detached: true, // no console and no libuv job: the tree outlives proctor
  stdio,
  env,
  cwd,
  windowsHide: true,
});
// connect to controlPath(name) with a short retry; read {"event":"started","pid"} for the keeper,
// send {"op":"stop","graceMs":N}\n to stop, read {"event":"exit",...} for usage.
// The helper's own exit code is the command's code (127/126/125 for its own failures).
```

`keeperAlive({ pid, start })` and `startOf(pid)` on Windows: `proctor-helper start-time <pid>`.

For tests on macOS/Linux, `PROCTOR_HELPER=native/fake-helper.mjs` speaks the same protocol over a
Unix socket at `controlPath(name)`, holding the tree as a process group. Its header lists what it
does not reproduce (kill on close, real usage numbers).

## Build and test

```sh
cd native
cargo fmt --check
cargo clippy --target x86_64-pc-windows-msvc --all-targets -- -D warnings
cargo test                       # unit tests anywhere; tests/windows.rs runs only on Windows
cargo build --release --target x86_64-pc-windows-msvc --bin proctor-helper
```

CI (`.github/workflows/helper.yml`) runs all of it on `windows-latest`, cross-builds arm64, and
uploads each binary as `npm/win32-<arch>/` with `bin/proctor-helper.exe` in place.

## Publishing (manual, not automated)

Download the two CI artifacts into `npm/win32-x64/` and `npm/win32-arm64/`, then from each
folder run `npm publish --access public`, before publishing `@valuinn/proctor` itself (its
`optionalDependencies` pin the same version; `test/helper.test.ts` keeps the versions in step).
