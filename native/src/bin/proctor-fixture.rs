//! A stand-in command for tests/windows.rs. Not shipped.
//!
//! - `argv <args...>`: prints each argument on its own line.
//! - `exit <code>`: exits with `code`.
//! - `sleep <ms>`: sleeps, then exits 0.
//! - `orphan <ms> <code>`: starts `sleep <ms>` and exits with `code` at once, leaving a grandchild.
//! - `tree <pidfile> <depth>`: appends its pid to `pidfile`, starts `tree <pidfile> <depth-1>`
//!   while depth > 0, ignores console control events and sleeps forever.
//! - `graceful <marker>`: appends its pid to `<marker>.pid`; on Ctrl+Break writes `marker` and
//!   exits 0, otherwise sleeps forever.
//! - `priority`: prints its priority class.

#[cfg(windows)]
fn main() {
    windows::main()
}

#[cfg(not(windows))]
fn main() {
    eprintln!("proctor-fixture runs on Windows only");
    std::process::exit(2);
}

#[cfg(windows)]
mod windows {
    use std::fs::OpenOptions;
    use std::io::Write;
    use std::process::{Command, Stdio};
    use std::sync::OnceLock;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{BOOL, FALSE, TRUE};
    use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetPriorityClass};

    const CTRL_BREAK_EVENT: u32 = 1;

    static MARKER: OnceLock<String> = OnceLock::new();

    pub fn main() {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let arg = |i: usize| args.get(i).map(String::as_str).unwrap_or("");
        match arg(0) {
            "argv" => {
                let mut out = std::io::stdout().lock();
                for a in &args[1..] {
                    writeln!(out, "{a}").unwrap();
                }
            }
            "exit" => std::process::exit(arg(1).parse().unwrap()),
            "sleep" => std::thread::sleep(Duration::from_millis(arg(1).parse().unwrap())),
            "orphan" => {
                child(&["sleep", arg(1)]);
                std::process::exit(arg(2).parse().unwrap());
            }
            "tree" => {
                unsafe { SetConsoleCtrlHandler(Some(ignore), TRUE) };
                append_pid(arg(1));
                let depth: u32 = arg(2).parse().unwrap();
                if depth > 0 {
                    child(&["tree", arg(1), &(depth - 1).to_string()]);
                }
                sleep_forever();
            }
            "graceful" => {
                MARKER.set(arg(1).to_string()).unwrap();
                unsafe { SetConsoleCtrlHandler(Some(on_break), TRUE) };
                append_pid(&format!("{}.pid", arg(1)));
                sleep_forever();
            }
            "priority" => println!("{}", unsafe { GetPriorityClass(GetCurrentProcess()) }),
            other => {
                eprintln!("proctor-fixture: unknown mode {other:?}");
                std::process::exit(2);
            }
        }
    }

    // Never waited on: the point is a descendant that outlives or runs beside its parent.
    #[allow(clippy::zombie_processes)]
    fn child(args: &[&str]) {
        Command::new(std::env::current_exe().unwrap())
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
    }

    fn append_pid(path: &str) {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(format!("{}\n", std::process::id()).as_bytes())
            .unwrap();
    }

    fn sleep_forever() -> ! {
        loop {
            std::thread::sleep(Duration::from_secs(3600));
        }
    }

    unsafe extern "system" fn ignore(_: u32) -> BOOL {
        TRUE
    }

    unsafe extern "system" fn on_break(ctrl_type: u32) -> BOOL {
        if ctrl_type != CTRL_BREAK_EVENT {
            return FALSE;
        }
        if let Some(marker) = MARKER.get() {
            let _ = std::fs::write(marker, b"break");
        }
        std::process::exit(0);
    }
}
