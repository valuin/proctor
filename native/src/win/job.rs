//! The Job Object that holds the command's tree, and the I/O completion port the helper waits on.
//!
//! - `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no breakaway flags: the helper holds the only handle,
//!   so when the helper dies, for any reason, the kernel ends every process in the job.
//! - The job reports to a completion port. `JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` says the tree is
//!   gone; the kernel doesn't guarantee job messages arrive, so `ActiveProcesses` is also polled
//!   (the approach of Buck2's `win/job_object.rs` and watchexec/process-wrap #70).
//! - The control pipe's I/O completes on the same port under its own key, so one thread waits on
//!   both.

use super::Handle;
use std::ffi::c_void;
use std::io;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::time::Duration;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JobObjectAssociateCompletionPortInformation,
    JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
};
use windows_sys::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED,
};

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_OBJECT_LIMIT_PRIORITY_CLASS: u32 = 0x20;
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x4000;
const JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO: u32 = 4;

/// Completion key of the job's own messages.
const JOB_KEY: usize = 1;
/// Completion key of the control pipe.
pub const CONTROL_KEY: usize = 2;

/// What woke a wait on the port.
pub enum Wake {
    /// The job's last process exited.
    JobEmpty,
    /// Another job message (a process started or exited).
    JobMessage,
    /// Overlapped I/O on a handle associated with `key` completed.
    Io { key: usize, ok: bool, bytes: u32 },
    /// Nothing arrived before the timeout.
    Timeout,
}

pub struct Job {
    job: Handle,
    port: Handle,
}

impl Job {
    /// Creates the job and its port. `background` caps every process in the job at below-normal
    /// priority (a job limit, so it also binds processes that raise their own class).
    pub fn new(background: bool) -> io::Result<Job> {
        let job = Handle::checked(unsafe { CreateJobObjectW(null(), null()) })?;
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if background {
            limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            limits.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS;
        }
        set_info(
            &job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(),
        )?;
        let port = Handle::checked(unsafe {
            CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1)
        })?;
        let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: JOB_KEY as _,
            CompletionPort: port.0,
        };
        set_info(
            &job,
            JobObjectAssociateCompletionPortInformation,
            &assoc as *const _ as *const c_void,
            size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>(),
        )?;
        Ok(Job { job, port })
    }

    pub fn handle(&self) -> HANDLE {
        self.job.0
    }

    /// Associates `file` (opened for overlapped I/O) with the port under `key`.
    pub fn watch(&self, file: HANDLE, key: usize) -> io::Result<()> {
        let port = unsafe { CreateIoCompletionPort(file, self.port.0, key, 0) };
        if port.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn wait(&self, timeout: Duration) -> Wake {
        let mut bytes = 0u32;
        let mut key = 0usize;
        let mut overlapped: *mut OVERLAPPED = null_mut();
        let ms = timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
        let ok = unsafe {
            GetQueuedCompletionStatus(self.port.0, &mut bytes, &mut key, &mut overlapped, ms)
        } != 0;
        if !ok && overlapped.is_null() {
            return Wake::Timeout;
        }
        if key == JOB_KEY {
            // For job messages `bytes` carries the message id and `overlapped` a process id.
            if bytes == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                Wake::JobEmpty
            } else {
                Wake::JobMessage
            }
        } else {
            Wake::Io { key, ok, bytes }
        }
    }

    fn accounting(&self) -> JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
        unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut c_void,
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        };
        info
    }

    pub fn active_processes(&self) -> u32 {
        self.accounting().ActiveProcesses
    }

    /// User plus kernel CPU time of every process the job ever held, in ms.
    pub fn cpu_ms(&self) -> u64 {
        let info = self.accounting();
        (info.TotalUserTime as u64 + info.TotalKernelTime as u64) / 10_000
    }

    /// The job's peak committed memory, in MiB.
    pub fn peak_mem_mb(&self) -> u64 {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                null_mut(),
            )
        };
        info.PeakJobMemoryUsed as u64 / (1024 * 1024)
    }

    /// The ids of the processes in the job now (at most 256).
    pub fn process_ids(&self) -> Vec<u32> {
        #[repr(C)]
        struct PidList {
            assigned: u32,
            listed: u32,
            ids: [usize; 256],
        }
        let mut list: PidList = unsafe { zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectBasicProcessIdList,
                &mut list as *mut _ as *mut c_void,
                size_of::<PidList>() as u32,
                null_mut(),
            )
        } != 0;
        // A list too long for the buffer fails with ERROR_MORE_DATA but still fills the buffer.
        let listed = (list.listed as usize).min(list.ids.len());
        if !ok && listed == 0 {
            return Vec::new();
        }
        list.ids[..listed].iter().map(|&id| id as u32).collect()
    }

    /// Ends every process in the job now.
    pub fn terminate(&self, exit_code: u32) {
        unsafe { TerminateJobObject(self.job.0, exit_code) };
    }
}

fn set_info(
    job: &Handle,
    class: windows_sys::Win32::System::JobObjects::JOBOBJECTINFOCLASS,
    info: *const c_void,
    len: usize,
) -> io::Result<()> {
    if unsafe { SetInformationJobObject(job.0, class, info, len as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
