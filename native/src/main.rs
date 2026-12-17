//! `proctor-helper`: the native side of docs/helper-protocol.md.
//!
//! Subcommands: `run`, `start-time`, `health`. Phase 1 implements them on Windows only; on other
//! platforms each one exits 125 and proctor keeps its process-group adapter.

// Off Windows only the unit tests use the command-line and JSON code.
#![cfg_attr(not(windows), allow(dead_code))]

mod cmdline;
mod json;
#[cfg(windows)]
mod win;

use std::ffi::OsString;

/// Exit code when the command was not found.
pub const EXIT_NOT_FOUND: i32 = 127;
/// Exit code when the command was found but could not start.
pub const EXIT_CANNOT_START: i32 = 126;
/// Exit code when the helper itself failed.
pub const EXIT_HELPER_FAILED: i32 = 125;

/// `run [--usage] [--background] [--control <name>] -- <argv...>`
#[derive(Debug, PartialEq, Eq)]
pub struct RunOptions {
    pub usage: bool,
    pub background: bool,
    pub control: Option<OsString>,
    pub argv: Vec<OsString>,
}

fn parse_run(args: &[OsString]) -> Result<RunOptions, String> {
    let mut opts = RunOptions {
        usage: false,
        background: false,
        control: None,
        argv: Vec::new(),
    };
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.to_str() {
            Some("--usage") => opts.usage = true,
            Some("--background") => opts.background = true,
            Some("--control") => match rest.next() {
                Some(name) if !name.is_empty() => opts.control = Some(name.clone()),
                _ => return Err("--control needs a pipe name".into()),
            },
            Some("--") => {
                opts.argv = rest.cloned().collect();
                break;
            }
            _ => {
                return Err(format!(
                    "unknown option {:?}; put the command after --",
                    arg
                ))
            }
        }
    }
    if opts.argv.is_empty() {
        return Err("no command after --".into());
    }
    Ok(opts)
}

const USAGE: &str =
    "usage: proctor-helper run [--usage] [--background] [--control <name>] -- <argv...>
       proctor-helper start-time <pid>
       proctor-helper health";

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let code = match args.first().and_then(|a| a.to_str()) {
        Some("run") => match parse_run(&args[1..]) {
            Ok(opts) => run(opts),
            Err(message) => fail(&message),
        },
        Some("start-time") => match args.get(1).and_then(|a| a.to_str()?.parse::<u32>().ok()) {
            Some(pid) => start_time(pid),
            None => fail("start-time needs a pid"),
        },
        Some("health") => health(),
        Some("--version") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            0
        }
        _ => fail(USAGE),
    };
    std::process::exit(code);
}

fn fail(message: &str) -> i32 {
    eprintln!("proctor-helper: {message}");
    EXIT_HELPER_FAILED
}

#[cfg(windows)]
fn run(opts: RunOptions) -> i32 {
    win::run::run(opts)
}

#[cfg(windows)]
fn start_time(pid: u32) -> i32 {
    println!("{}", win::probe::start_time_ms(pid));
    0
}

#[cfg(windows)]
fn health() -> i32 {
    match win::probe::health() {
        Ok(h) => {
            println!("{}", h.to_json());
            0
        }
        Err(e) => fail(&format!("health: {e}")),
    }
}

#[cfg(not(windows))]
fn run(_: RunOptions) -> i32 {
    fail("run is implemented on Windows only; proctor uses process groups here")
}

#[cfg(not(windows))]
fn start_time(_: u32) -> i32 {
    fail("start-time is implemented on Windows only")
}

#[cfg(not(windows))]
fn health() -> i32 {
    fail("health is implemented on Windows only")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_options_before_the_separator() {
        let opts = parse_run(&os(&[
            "--usage",
            "--control",
            "p1",
            "--background",
            "--",
            "bun",
            "--usage",
        ]))
        .unwrap();
        assert_eq!(
            opts,
            RunOptions {
                usage: true,
                background: true,
                control: Some("p1".into()),
                argv: os(&["bun", "--usage"]),
            }
        );
    }

    #[test]
    fn rejects_a_command_without_the_separator() {
        assert!(parse_run(&os(&["bun", "test"])).is_err());
        assert!(parse_run(&os(&["--"])).is_err());
        assert!(parse_run(&os(&["--control"])).is_err());
    }
}
