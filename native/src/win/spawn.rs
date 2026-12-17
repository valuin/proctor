//! Starting the command inside the job.
//!
//! - `PROC_THREAD_ATTRIBUTE_JOB_LIST` puts the process in the job at creation, so there is no
//!   moment when it, or a child it starts at once, runs outside the job (watchexec/process-wrap
//!   #74; ScoopInstaller/Shim does the same).
//! - `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` limits inheritance to the helper's stdin, stdout and
//!   stderr. In particular the job handle never reaches the tree, so the helper's death always
//!   closes the job's last handle.
//! - Batch files run through `cmd.exe` with the escaping in `cmdline.rs`.

use super::job::Job;
use super::{wide, wide_nul, Handle};
use crate::cmdline;
use std::ffi::{c_void, OsStr, OsString};
use std::io;
use std::mem::{size_of, zeroed};
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, SetHandleInformation, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, UpdateProcThreadAttribute, PROCESS_INFORMATION,
    STARTUPINFOEXW,
};

const HANDLE_FLAG_INHERIT: u32 = 0x1;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const STARTF_USESTDHANDLES: u32 = 0x0000_0100;

pub enum SpawnError {
    /// Nothing on PATH/PATHEXT matched: exit 127.
    NotFound(String),
    /// Found but could not start: exit 126.
    CannotStart(String),
}

/// The started command. Keeps its process handle to read the exit code once the job is empty.
pub struct Child {
    pub pid: u32,
    process: Handle,
}

impl Child {
    pub fn exit_code(&self) -> u32 {
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(self.process.0, &mut code) };
        code
    }
}

/// Starts `argv` in `job`, in a new process group. Without a console of the helper's own the
/// command gets a hidden one, so console programs don't open a window.
pub fn spawn(job: &Job, argv: &[OsString]) -> Result<Child, SpawnError> {
    let (application, mut command_line) = command_line(argv)?;
    let application = wide_nul(application.as_os_str());
    command_line.push(0);

    let stdio = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
        .map(|which| unsafe { GetStdHandle(which) });
    let mut inherited: Vec<HANDLE> = Vec::new();
    for &h in &stdio {
        if h.is_null() || h == INVALID_HANDLE_VALUE || inherited.contains(&h) {
            continue;
        }
        // The handle list takes only inheritable handles; the helper's stdio may not be.
        if unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } != 0 {
            inherited.push(h);
        }
    }
    let jobs = [job.handle()];

    let mut attributes = AttributeList::new(if inherited.is_empty() { 1 } else { 2 })
        .map_err(|e| SpawnError::CannotStart(format!("attribute list: {e}")))?;
    attributes
        .set(
            PROC_THREAD_ATTRIBUTE_JOB_LIST,
            jobs.as_ptr() as *const c_void,
            size_of::<HANDLE>(),
        )
        .map_err(|e| SpawnError::CannotStart(format!("job list: {e}")))?;
    if !inherited.is_empty() {
        attributes
            .set(
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited.as_ptr() as *const c_void,
                inherited.len() * size_of::<HANDLE>(),
            )
            .map_err(|e| SpawnError::CannotStart(format!("handle list: {e}")))?;
    }

    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];
    startup.lpAttributeList = attributes.as_ptr();

    let mut flags =
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP;
    if !super::console::has_console() {
        flags |= CREATE_NO_WINDOW;
    }
    let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
    let ok = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            (!inherited.is_empty()) as i32,
            flags,
            null(),
            null(),
            &startup.StartupInfo,
            &mut info,
        )
    } != 0;
    if !ok {
        let error = unsafe { GetLastError() };
        return Err(SpawnError::CannotStart(
            io::Error::from_raw_os_error(error as i32).to_string(),
        ));
    }
    unsafe { CloseHandle(info.hThread) };
    Ok(Child {
        pid: info.dwProcessId,
        process: Handle(info.hProcess),
    })
}

/// The application path and command line (without its terminator) for `argv`.
fn command_line(argv: &[OsString]) -> Result<(PathBuf, Vec<u16>), SpawnError> {
    let name = &argv[0];
    let path_var = std::env::var_os("PATH");
    let pathext = std::env::var_os("PATHEXT");
    let resolved = cmdline::resolve(name, path_var.as_deref(), pathext.as_deref(), |p| {
        p.is_file()
    })
    .ok_or_else(|| SpawnError::NotFound(name.to_string_lossy().into_owned()))?;
    let args: Vec<Vec<u16>> = argv[1..].iter().map(|a| wide(a)).collect();
    if cmdline::is_batch(&resolved) {
        let line = cmdline::batch_command_line(&wide(resolved.as_os_str()), &args)
            .map_err(|e| SpawnError::CannotStart(e.to_string()))?;
        Ok((system_cmd()?, line))
    } else {
        let line = cmdline::program_command_line(&wide(resolved.as_os_str()), &args);
        Ok((resolved, line))
    }
}

/// `cmd.exe` from the system directory, not `%ComSpec%`, which the job's environment controls.
fn system_cmd() -> Result<PathBuf, SpawnError> {
    let mut buf = [0u16; 260];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return Err(SpawnError::CannotStart(
            "cannot find the system directory".into(),
        ));
    }
    let dir: OsString = std::os::windows::ffi::OsStringExt::from_wide(&buf[..len]);
    Ok(PathBuf::from(dir).join(OsStr::new("cmd.exe")))
}

/// A `PROC_THREAD_ATTRIBUTE_LIST`. The values passed to `set` must outlive `CreateProcessW`.
struct AttributeList {
    buf: Vec<usize>,
}

impl AttributeList {
    fn new(count: u32) -> io::Result<AttributeList> {
        let mut size = 0usize;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        let mut buf = vec![0usize; size.div_ceil(size_of::<usize>())];
        if unsafe { InitializeProcThreadAttributeList(buf.as_mut_ptr() as _, count, 0, &mut size) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(AttributeList { buf })
    }

    fn as_ptr(&mut self) -> windows_sys::Win32::System::Threading::LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buf.as_mut_ptr() as _
    }

    fn set(&mut self, attribute: usize, value: *const c_void, size: usize) -> io::Result<()> {
        let ok = unsafe {
            UpdateProcThreadAttribute(self.as_ptr(), 0, attribute, value, size, null_mut(), null())
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}
