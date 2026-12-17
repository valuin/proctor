//! `start-time` and `health`: one-shot readings of a process and of the machine.

use super::{ticks, Handle};
use std::mem::{size_of, zeroed};
use windows_sys::Win32::Foundation::{FILETIME, STILL_ACTIVE};
use windows_sys::Win32::System::ProcessStatus::{GetPerformanceInfo, PERFORMANCE_INFORMATION};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, GetProcessTimes, GetSystemTimes, OpenProcess,
    PROCESS_QUERY_LIMITED_INFORMATION,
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

/// Raw machine readings; `src/pressure.ts` turns them into tiers.
pub struct Health {
    pub total_bytes: u64,
    pub avail_bytes: u64,
    pub commit_total_bytes: u64,
    pub commit_limit_bytes: u64,
    /// `GetSystemTimes` in 100 ns ticks. Kernel time includes idle time.
    pub idle_ticks: u64,
    pub kernel_ticks: u64,
    pub user_ticks: u64,
}

impl Health {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"totalBytes\":{},\"availBytes\":{},\"commitTotalBytes\":{},\"commitLimitBytes\":{},\"idleTicks\":{},\"kernelTicks\":{},\"userTicks\":{}}}",
            self.total_bytes,
            self.avail_bytes,
            self.commit_total_bytes,
            self.commit_limit_bytes,
            self.idle_ticks,
            self.kernel_ticks,
            self.user_ticks
        )
    }
}

pub fn health() -> std::io::Result<Health> {
    let mut memory: MEMORYSTATUSEX = unsafe { zeroed() };
    memory.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut perf: PERFORMANCE_INFORMATION = unsafe { zeroed() };
    perf.cb = size_of::<PERFORMANCE_INFORMATION>() as u32;
    if unsafe { GetPerformanceInfo(&mut perf, perf.cb) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut idle: FILETIME = unsafe { zeroed() };
    let mut kernel: FILETIME = unsafe { zeroed() };
    let mut user: FILETIME = unsafe { zeroed() };
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let page = perf.PageSize as u64;
    Ok(Health {
        total_bytes: memory.ullTotalPhys,
        avail_bytes: memory.ullAvailPhys,
        commit_total_bytes: perf.CommitTotal as u64 * page,
        commit_limit_bytes: perf.CommitLimit as u64 * page,
        idle_ticks: ticks(&idle),
        kernel_ticks: ticks(&kernel),
        user_ticks: ticks(&user),
    })
}
