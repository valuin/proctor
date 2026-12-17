//! `proctor-helper run`: one command's tree from start to the helper's exit.
//!
//! Lifecycle: `Running` until a `stop` arrives, then `Stopping` (a break was sent, the job is
//! terminated at the deadline), then `Terminated`; the loop ends in any state once the job's active
//! process count is zero, and the helper exits with the direct child's code.

use super::console;
use super::control::Control;
use super::job::{Job, Wake, CONTROL_KEY};
use super::spawn::{self, SpawnError};
use crate::json::{self, Request, Usage};
use crate::{RunOptions, EXIT_CANNOT_START, EXIT_HELPER_FAILED, EXIT_NOT_FOUND};
use std::time::{Duration, Instant};

/// How often `ActiveProcesses` is polled in case the job's zero message is lost.
const POLL: Duration = Duration::from_millis(250);
/// The exit code `TerminateJobObject` gives every process when a stop's grace runs out.
pub const STOPPED_EXIT_CODE: u32 = 1;

enum Phase {
    Running,
    Stopping { deadline: Instant },
    Terminated,
}

pub fn run(opts: RunOptions) -> i32 {
    console::ignore_ctrl_events();
    let started_at = Instant::now();
    let job = match Job::new(opts.background) {
        Ok(job) => job,
        Err(e) => return failed(&format!("job object: {e}")),
    };
    // The pipe exists before the command starts, so proctor can connect as soon as the helper runs.
    let mut control = match &opts.control {
        Some(name) => match Control::listen(name, &job) {
            Ok(control) => Some(control),
            Err(e) => return failed(&format!("control pipe {name:?}: {e}")),
        },
        None => None,
    };
    let child = match spawn::spawn(&job, &opts.argv) {
        Ok(child) => child,
        Err(SpawnError::NotFound(name)) => {
            eprintln!("proctor-helper: command not found: {name}");
            return EXIT_NOT_FOUND;
        }
        Err(SpawnError::CannotStart(message)) => {
            eprintln!("proctor-helper: cannot start {:?}: {message}", opts.argv[0]);
            return EXIT_CANNOT_START;
        }
    };
    if let Some(control) = control.as_mut() {
        control.set_started(child.pid);
    }

    let mut phase = Phase::Running;
    loop {
        let timeout = match phase {
            Phase::Stopping { deadline } => {
                POLL.min(deadline.saturating_duration_since(Instant::now()))
            }
            _ => POLL,
        };
        match job.wait(timeout) {
            Wake::JobEmpty => break,
            Wake::Io { key, ok, bytes } if key == CONTROL_KEY => {
                let requests = match control.as_mut() {
                    Some(control) => control.on_completion(ok, bytes),
                    None => Vec::new(),
                };
                for Request::Stop { grace_ms } in requests {
                    phase = stop(phase, grace_ms, &job, child.pid);
                }
            }
            Wake::Io { .. } | Wake::JobMessage | Wake::Timeout => {}
        }
        if let Phase::Stopping { deadline } = phase {
            if Instant::now() >= deadline {
                job.terminate(STOPPED_EXIT_CODE);
                phase = Phase::Terminated;
            }
        }
        if job.active_processes() == 0 {
            break;
        }
    }

    let code = child.exit_code();
    if let Some(control) = control.as_mut() {
        let usage = opts.usage.then(|| Usage {
            peak_mem_mb: job.peak_mem_mb(),
            cpu_ms: job.cpu_ms(),
        });
        let wall_ms = started_at.elapsed().as_millis() as u64;
        control.finish(&json::exit_event(code, usage.as_ref(), wall_ms));
    }
    code as i32
}

/// Applies a stop request: the first one sends the break; any one can bring the deadline closer.
fn stop(phase: Phase, grace_ms: u64, job: &Job, group: u32) -> Phase {
    let deadline = Instant::now() + Duration::from_millis(grace_ms);
    match phase {
        Phase::Running => {
            if grace_ms > 0 {
                console::send_break(group, &job.process_ids());
            }
            Phase::Stopping { deadline }
        }
        Phase::Stopping { deadline: current } => Phase::Stopping {
            deadline: current.min(deadline),
        },
        Phase::Terminated => Phase::Terminated,
    }
}

fn failed(message: &str) -> i32 {
    eprintln!("proctor-helper: {message}");
    EXIT_HELPER_FAILED
}
