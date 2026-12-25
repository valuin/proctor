//! `start-time`: a one-shot reading of a process.

use super::{ticks, Handle};
use std::mem::zeroed;
use windows_sys::Win32::Foundation::{FILETIME, STILL_ACTIVE};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};

/// FILETIME ticks between 1601-01-01 and 1970-01-01.
const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;

/// When `pid` started, in epoch ms (its `GetProcessTimes` creation time), or 0 when it has exited
/// or can't be opened.
pub fn start_time_ms(pid: u32) -> u64 {
    let Ok(process) =
        Handle::checked(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })
    else {
        return 0;
    };
    // An exited process stays openable while anyone holds a handle to it.
    let mut code = 0u32;
    if unsafe { GetExitCodeProcess(process.0, &mut code) } == 0 || code != STILL_ACTIVE as u32 {
        return 0;
    }
    let mut created: FILETIME = unsafe { zeroed() };
    let mut exited: FILETIME = unsafe { zeroed() };
    let mut kernel: FILETIME = unsafe { zeroed() };
    let mut user: FILETIME = unsafe { zeroed() };
    if unsafe { GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user) } == 0
    {
        return 0;
    }
    ticks(&created).saturating_sub(UNIX_EPOCH_TICKS) / 10_000
}
