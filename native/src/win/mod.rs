//! The Windows implementation of docs/helper-protocol.md.

pub mod console;
pub mod control;
pub mod job;
pub mod probe;
pub mod run;
pub mod spawn;

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};

/// An owned kernel handle, closed on drop.
pub struct Handle(pub HANDLE);

impl Handle {
    /// Wraps a handle a Win32 call returned, or the last OS error when it returned null or
    /// `INVALID_HANDLE_VALUE`.
    pub fn checked(raw: HANDLE) -> std::io::Result<Handle> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(Handle(raw))
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// `s` as UTF-16 without a terminator.
pub fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().collect()
}

/// `s` as a NUL-terminated UTF-16 string for a `PCWSTR` argument.
pub fn wide_nul(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// A FILETIME as a count of 100 ns ticks.
pub fn ticks(ft: &windows_sys::Win32::Foundation::FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}
