//! End-to-end checks of docs/helper-protocol.md on a real Windows machine (CI: windows-latest).
//! Each test runs the built `proctor-helper` with `proctor-fixture` as the command.
#![cfg(windows)]

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

const HELPER: &str = env!("CARGO_BIN_EXE_proctor-helper");
const FIXTURE: &str = env!("CARGO_BIN_EXE_proctor-fixture");
/// How Node's `spawn({ detached: true })` starts the helper: no console of its own.
const DETACHED_PROCESS: u32 = 0x0000_0008;
const STOPPED_EXIT_CODE: i32 = 1;

fn scratch(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "proctor-helper-{tag}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn pipe_name(tag: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("proctor-helper-test-{tag}-{}-{nanos}", std::process::id())
}

fn helper() -> Command {
    let mut cmd = Command::new(HELPER);
    cmd.stdin(Stdio::null());
    cmd
}

fn detached(mut cmd: Command) -> Command {
    cmd.creation_flags(DETACHED_PROCESS);
    cmd
}

fn wait_timeout(child: &mut Child, limit: Duration) -> Option<ExitStatus> {
    let start = Instant::now();
    while start.elapsed() < limit {
        if let Some(status) = child.try_wait().unwrap() {
            return Some(status);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

fn alive(pid: u32) -> bool {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    let mut code = 0u32;
    let ok = unsafe { GetExitCodeProcess(handle, &mut code) } != 0;
    unsafe { CloseHandle(handle) };
    ok && code == STILL_ACTIVE as u32
}

fn wait_for_pids(pidfile: &Path, count: usize) -> Vec<u32> {
    let start = Instant::now();
    loop {
        let pids: Vec<u32> = std::fs::read_to_string(pidfile)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect();
        if pids.len() >= count {
            return pids;
        }
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "only {pids:?} of {count} started"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn all_dead_within(pids: &[u32], limit: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < limit {
        if pids.iter().all(|&p| !alive(p)) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// A control-channel client.
struct Client {
    reader: BufReader<File>,
    writer: File,
}

impl Client {
    fn connect(name: &str) -> Client {
        let path = format!(r"\\.\pipe\{name}");
        let start = Instant::now();
        let file = loop {
            match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => break file,
                Err(e) => {
                    assert!(
                        start.elapsed() < Duration::from_secs(20),
                        "connect {path}: {e}"
                    );
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        };
        Client {
            writer: file.try_clone().unwrap(),
            reader: BufReader::new(file),
        }
    }

    fn line(&mut self) -> String {
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        line
    }

    fn send(&mut self, line: &str) {
        self.writer
            .write_all(format!("{line}\n").as_bytes())
            .unwrap();
    }
}

fn started_pid(line: &str) -> u32 {
    assert!(line.starts_with(r#"{"event":"started","pid":"#), "{line}");
    line.trim()
        .trim_end_matches('}')
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

#[test]
fn passes_the_exit_code_through() {
    for code in [0, 42] {
        let status = helper()
            .args(["run", "--", FIXTURE, "exit", &code.to_string()])
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(code));
    }
}

#[test]
fn a_missing_command_exits_127() {
    let status = helper()
        .args(["run", "--", "proctor-no-such-command-anywhere"])
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(127));
}

#[test]
fn waits_for_grandchildren_and_reports_the_direct_childs_code() {
    let start = Instant::now();
    let status = helper()
        .args(["run", "--", FIXTURE, "orphan", "1500", "3"])
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(3));
    assert!(
        start.elapsed() >= Duration::from_millis(1400),
        "exited after {:?}",
        start.elapsed()
    );
}

#[test]
fn stop_terminates_a_tree_that_ignores_ctrl_break() {
    let dir = scratch("stop");
    let pidfile = dir.join("pids");
    let name = pipe_name("stop");
    let mut cmd = detached(helper());
    cmd.args(["run", "--usage", "--control", &name, "--", FIXTURE, "tree"])
        .arg(&pidfile)
        .arg("2");
    let mut helper = cmd.spawn().unwrap();
    let mut client = Client::connect(&name);
    let direct = started_pid(&client.line());
    let pids = wait_for_pids(&pidfile, 3);
    assert!(pids.contains(&direct), "{direct} not in {pids:?}");

    let stop_sent = Instant::now();
    client.send(r#"{"op":"stop","graceMs":500}"#);
    let exit = client.line();
    assert!(
        stop_sent.elapsed() >= Duration::from_millis(450),
        "stopped before the grace ran out"
    );
    assert!(
        exit.starts_with(&format!(
            r#"{{"event":"exit","code":{STOPPED_EXIT_CODE},"peakMemMb":"#
        )),
        "{exit}"
    );
    assert!(
        exit.contains(r#""cpuMs":"#) && exit.contains(r#""wallMs":"#),
        "{exit}"
    );

    let status = wait_timeout(&mut helper, Duration::from_secs(10)).expect("helper still running");
    assert_eq!(status.code(), Some(STOPPED_EXIT_CODE));
    assert!(
        all_dead_within(&pids, Duration::from_secs(5)),
        "survivors among {pids:?}"
    );
}

#[test]
fn stop_sends_ctrl_break_before_terminating() {
    let dir = scratch("break");
    let marker = dir.join("marker");
    let name = pipe_name("break");
    let mut cmd = detached(helper());
    cmd.args(["run", "--control", &name, "--", FIXTURE, "graceful"])
        .arg(&marker);
    let mut helper = cmd.spawn().unwrap();
    let mut client = Client::connect(&name);
    started_pid(&client.line());
    wait_for_pids(&dir.join("marker.pid"), 1);

    let stop_sent = Instant::now();
    client.send(r#"{"op":"stop","graceMs":15000}"#);
    let exit = client.line();
    assert!(
        stop_sent.elapsed() < Duration::from_secs(10),
        "waited for the grace, so no break arrived"
    );
    assert!(exit.starts_with(r#"{"event":"exit","code":0,"#), "{exit}");
    assert_eq!(std::fs::read_to_string(&marker).unwrap(), "break");
    let status = wait_timeout(&mut helper, Duration::from_secs(10)).expect("helper still running");
    assert_eq!(status.code(), Some(0));
}

#[test]
fn killing_the_helper_kills_the_tree() {
    let dir = scratch("kill");
    let pidfile = dir.join("pids");
    let mut helper = detached(helper())
        .args(["run", "--", FIXTURE, "tree"])
        .arg(&pidfile)
        .arg("2")
        .spawn()
        .unwrap();
    let pids = wait_for_pids(&pidfile, 3);
    helper.kill().unwrap();
    helper.wait().unwrap();
    assert!(
        all_dead_within(&pids, Duration::from_secs(5)),
        "survivors among {pids:?}"
    );
}

#[test]
fn control_pipe_eof_leaves_the_tree_running() {
    let dir = scratch("eof");
    let pidfile = dir.join("pids");
    let name = pipe_name("eof");
    let mut cmd = detached(helper());
    cmd.args(["run", "--control", &name, "--", FIXTURE, "tree"])
        .arg(&pidfile)
        .arg("1");
    let mut helper = cmd.spawn().unwrap();
    let mut client = Client::connect(&name);
    let direct = started_pid(&client.line());
    let pids = wait_for_pids(&pidfile, 2);
    drop(client);

    std::thread::sleep(Duration::from_secs(1));
    assert!(
        helper.try_wait().unwrap().is_none(),
        "the helper exited when the pipe closed"
    );
    assert!(
        pids.iter().all(|&p| alive(p)),
        "the tree died when the pipe closed"
    );

    // A later proctor can reconnect, learns the pid again, and can still stop the tree.
    let mut again = Client::connect(&name);
    assert_eq!(started_pid(&again.line()), direct);
    again.send(r#"{"op":"stop","graceMs":0}"#);
    assert!(again.line().starts_with(r#"{"event":"exit","#));
    wait_timeout(&mut helper, Duration::from_secs(10)).expect("helper still running");
    assert!(
        all_dead_within(&pids, Duration::from_secs(5)),
        "survivors among {pids:?}"
    );
}

#[test]
fn start_time_matches_the_process_creation_time() {
    let now_ms = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    };
    let before = now_ms();
    let mut sleeper = Command::new(FIXTURE)
        .args(["sleep", "30000"])
        .spawn()
        .unwrap();
    let after = now_ms();
    let pid = sleeper.id().to_string();
    let read = || {
        let out = helper().args(["start-time", &pid]).output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout)
            .unwrap()
            .trim()
            .parse::<u64>()
            .unwrap()
    };
    let started = read();
    assert!(
        started + 100 >= before && started <= after + 100,
        "start {started} outside [{before}, {after}]"
    );
    assert_eq!(read(), started, "the start time is stable");
    sleeper.kill().unwrap();
    sleeper.wait().unwrap();
    drop(sleeper);
    assert_eq!(read(), 0, "an exited process reads as 0");
}

/// A `.cmd` in a directory with a space, called with arguments cmd.exe would otherwise
/// reinterpret, hands every argument to the program it starts unchanged.
#[test]
fn batch_file_arguments_survive_cmd() {
    let dir = scratch("batch").join("dir with space");
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("echo args.cmd");
    std::fs::write(&script, format!("@\"{FIXTURE}\" argv %*\r\n")).unwrap();
    let args = [
        "a b",
        "x\"y",
        "&",
        "a&b",
        "a|b",
        "<in>",
        "^",
        "100%",
        "%PATH%",
        "!bang!",
        "(x)",
        "",
        "trail\\",
        "\\\"q\\\"",
        "semi;colon",
        "comma,",
        "tab\there",
        "ünï",
    ];
    let out = helper()
        .args(["run", "--"])
        .arg(&script)
        .args(args)
        .stdout(Stdio::piped())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    let printed: Vec<&str> = stdout
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .collect();
    assert_eq!(&printed[..printed.len() - 1], &args[..]);
}

#[test]
fn a_batch_file_resolves_through_path_and_pathext() {
    let dir = scratch("pathext").join("bin dir");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("echoargs.cmd"),
        format!("@\"{FIXTURE}\" argv %*\r\n"),
    )
    .unwrap();
    let path = format!("{};{}", dir.display(), std::env::var("PATH").unwrap());
    let out = helper()
        .env("PATH", path)
        .args(["run", "--", "echoargs", "one", "two words"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(
        String::from_utf8(out.stdout).unwrap().replace("\r\n", "\n"),
        "one\ntwo words\n"
    );
}

#[test]
fn background_runs_the_tree_below_normal_priority() {
    let out = helper()
        .args(["run", "--background", "--", FIXTURE, "priority"])
        .output()
        .unwrap();
    assert!(out.status.success());
    // BELOW_NORMAL_PRIORITY_CLASS
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "16384");
}

#[test]
fn health_prints_machine_readings() {
    let out = helper().arg("health").output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    for key in [
        "totalBytes",
        "availBytes",
        "commitTotalBytes",
        "commitLimitBytes",
        "idleTicks",
        "kernelTicks",
        "userTicks",
    ] {
        assert!(
            text.contains(&format!("\"{key}\":")),
            "{key} missing from {text}"
        );
    }
    assert!(!text.contains("\"totalBytes\":0,"), "{text}");
}

#[test]
fn a_taken_pipe_name_fails_with_125() {
    let dir = scratch("taken");
    let name = pipe_name("taken");
    let mut first = detached(helper())
        .args(["run", "--control", &name, "--", FIXTURE, "tree"])
        .arg(dir.join("pids"))
        .arg("0")
        .spawn()
        .unwrap();
    let _client = Client::connect(&name);
    let status = helper()
        .args(["run", "--control", &name, "--", FIXTURE, "exit", "0"])
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(125));
    first.kill().unwrap();
    first.wait().unwrap();
}

/// The helper tears its pipe down with a connect still pending (no client ever came), both after
/// the command exits and when it never starts.
#[test]
fn exits_cleanly_with_a_connect_pending() {
    let status = helper()
        .args([
            "run",
            "--control",
            &pipe_name("noclient"),
            "--",
            FIXTURE,
            "exit",
            "5",
        ])
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(5));
    let status = helper()
        .args([
            "run",
            "--control",
            &pipe_name("nostart"),
            "--",
            "proctor-no-such-command-anywhere",
        ])
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(127));
}

/// The helper tears its pipe down with a read pending: the client is connected but never writes.
#[test]
fn exits_cleanly_with_a_read_pending() {
    for _ in 0..5 {
        let name = pipe_name("silent");
        let mut helper = detached(helper())
            .args(["run", "--control", &name, "--", FIXTURE, "sleep", "1000"])
            .spawn()
            .unwrap();
        let mut client = Client::connect(&name);
        started_pid(&client.line());
        assert!(client.line().starts_with(r#"{"event":"exit","code":0,"#));
        let status =
            wait_timeout(&mut helper, Duration::from_secs(10)).expect("helper still running");
        assert_eq!(status.code(), Some(0));
    }
}
