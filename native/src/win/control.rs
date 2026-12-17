//! The control channel: a named pipe the helper serves, newline-delimited JSON both ways.
//!
//! The pipe's lifecycle is `Listening -> Connected -> (client closes) -> Listening`. A client
//! closing never stops the tree, because proctor may be killed while its job runs; a new proctor
//! can connect again, and every connection is told the command's pid first.
//!
//! All pipe I/O is overlapped and completes on the job's port (see `job.rs`), so the run loop waits
//! on the tree and the pipe in one place. Reads post completions; writes wait for themselves and
//! set the low bit of their event so they post none.

use super::job::{Job, CONTROL_KEY};
use super::{wide_nul, Handle};
use crate::json::{self, Request};
use std::ffi::{OsStr, OsString};
use std::io;
use std::mem::zeroed;
use std::ptr::{null, null_mut};
use std::time::Duration;
use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Storage::FileSystem::{FlushFileBuffers, ReadFile, WriteFile};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe};
use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject, INFINITE};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const PIPE_TYPE_BYTE: u32 = 0x0;
const PIPE_READMODE_BYTE: u32 = 0x0;
const PIPE_WAIT: u32 = 0x0;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x8;
const BUFFER: usize = 4096;
/// A line longer than this is dropped rather than buffered without bound.
const MAX_LINE: usize = 64 * 1024;
/// How long a write may wait for a client that stopped reading.
const WRITE_TIMEOUT_MS: u32 = 2000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    /// A `ConnectNamedPipe` is pending.
    Listening,
    /// Connected, a `ReadFile` is pending.
    Reading,
    /// The pipe failed in a way that can't be retried; requests are no longer served.
    Broken,
}

pub struct Control {
    pipe: Handle,
    write_event: Handle,
    /// Signalled when the pending connect or read completes, so `drop` can wait for it.
    read_event: Handle,
    state: State,
    // The kernel writes into these while an operation is pending, so they live on the heap and
    // stay put while `Control` moves.
    overlapped: Box<OVERLAPPED>,
    buf: Box<[u8; BUFFER]>,
    line: Vec<u8>,
    started: Option<u32>,
}

impl Control {
    /// Creates the pipe (failing when another process already serves `name`) and starts listening.
    pub fn listen(name: &OsStr, job: &Job) -> io::Result<Control> {
        let path = wide_nul(&pipe_path(name));
        let pipe = Handle::checked(unsafe {
            CreateNamedPipeW(
                path.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                BUFFER as u32,
                BUFFER as u32,
                0,
                null(),
            )
        })?;
        job.watch(pipe.0, CONTROL_KEY)?;
        let write_event = Handle::checked(unsafe { CreateEventW(null(), 1, 0, null()) })?;
        let read_event = Handle::checked(unsafe { CreateEventW(null(), 1, 0, null()) })?;
        let mut control = Control {
            pipe,
            write_event,
            read_event,
            state: State::Broken,
            overlapped: Box::new(unsafe { zeroed() }),
            buf: Box::new([0; BUFFER]),
            line: Vec::new(),
            started: None,
        };
        control.start_listening();
        Ok(control)
    }

    /// Records the command's pid and tells the client, if one is connected.
    pub fn set_started(&mut self, pid: u32) {
        self.started = Some(pid);
        if self.state == State::Reading {
            self.write(&json::started_event(pid));
        }
    }

    /// Handles a completion with `CONTROL_KEY` and returns the requests it carried.
    pub fn on_completion(&mut self, ok: bool, bytes: u32) -> Vec<Request> {
        let mut requests = Vec::new();
        match self.state {
            State::Listening if ok => self.on_connected(),
            State::Listening => self.reconnect(),
            State::Reading if ok => {
                let mut start = 0;
                let data = &self.buf[..bytes as usize];
                for (i, &b) in data.iter().enumerate() {
                    if b == b'\n' {
                        self.line.extend_from_slice(&data[start..i]);
                        if let Some(r) = std::str::from_utf8(&self.line)
                            .ok()
                            .and_then(json::parse_request)
                        {
                            requests.push(r);
                        }
                        self.line.clear();
                        start = i + 1;
                    }
                }
                self.line.extend_from_slice(&data[start..]);
                if self.line.len() > MAX_LINE {
                    self.line.clear();
                }
                self.start_reading();
            }
            State::Reading => self.reconnect(),
            State::Broken => {}
        }
        requests
    }

    /// Writes the exit event and waits (briefly) until the client has read it, so it isn't lost
    /// when the helper exits right after.
    pub fn finish(&mut self, event: &str) {
        if self.state != State::Reading {
            return;
        }
        self.write(event);
        // FlushFileBuffers on a pipe waits until the client has read everything; a client that
        // stopped reading must not keep the helper alive, so it runs on a thread with a deadline.
        // Past the deadline the thread stays blocked inside the kernel, whose request holds its own
        // reference to the pipe, so dropping `Control` may still close the handle.
        let pipe = self.pipe.0 as usize;
        let (done, wait) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            unsafe { FlushFileBuffers(pipe as HANDLE) };
            let _ = done.send(());
        });
        let _ = wait.recv_timeout(Duration::from_millis(WRITE_TIMEOUT_MS as u64));
    }

    fn start_listening(&mut self) {
        *self.overlapped = unsafe { zeroed() };
        self.overlapped.hEvent = self.read_event.0;
        self.line.clear();
        let ok = unsafe { ConnectNamedPipe(self.pipe.0, &mut *self.overlapped) } != 0;
        let error = unsafe { GetLastError() };
        if ok || error == ERROR_IO_PENDING {
            // A completion will arrive on the port.
            self.state = State::Listening;
        } else if error == ERROR_PIPE_CONNECTED {
            // The client connected before this call; no completion is queued for it.
            self.on_connected();
        } else {
            eprintln!(
                "proctor-helper: control pipe: {}",
                io::Error::from_raw_os_error(error as i32)
            );
            self.state = State::Broken;
        }
    }

    fn on_connected(&mut self) {
        self.state = State::Reading;
        if let Some(pid) = self.started {
            self.write(&json::started_event(pid));
        }
        self.start_reading();
    }

    fn start_reading(&mut self) {
        *self.overlapped = unsafe { zeroed() };
        self.overlapped.hEvent = self.read_event.0;
        let ok = unsafe {
            ReadFile(
                self.pipe.0,
                self.buf.as_mut_ptr(),
                BUFFER as u32,
                null_mut(),
                &mut *self.overlapped,
            )
        } != 0;
        // Success and ERROR_IO_PENDING both queue a completion; anything else (the client already
        // closed) queues none.
        if ok || unsafe { GetLastError() } == ERROR_IO_PENDING {
            self.state = State::Reading;
        } else {
            self.reconnect();
        }
    }

    /// The client went away: drop it and wait for the next one.
    fn reconnect(&mut self) {
        unsafe { DisconnectNamedPipe(self.pipe.0) };
        self.start_listening();
    }

    fn write(&mut self, text: &str) {
        let mut overlapped: OVERLAPPED = unsafe { zeroed() };
        // The low bit keeps this write's completion off the port.
        overlapped.hEvent = (self.write_event.0 as usize | 1) as HANDLE;
        let ok = unsafe {
            WriteFile(
                self.pipe.0,
                text.as_ptr(),
                text.len() as u32,
                null_mut(),
                &mut overlapped,
            )
        } != 0;
        if ok || unsafe { GetLastError() } != ERROR_IO_PENDING {
            return;
        }
        if unsafe { WaitForSingleObject(self.write_event.0, WRITE_TIMEOUT_MS) } != WAIT_OBJECT_0 {
            unsafe { CancelIoEx(self.pipe.0, &overlapped) };
            // `overlapped` must outlive the operation, so wait for the cancellation to land.
            unsafe { WaitForSingleObject(self.write_event.0, INFINITE) };
        }
        let mut written = 0u32;
        unsafe { GetOverlappedResult(self.pipe.0, &overlapped, &mut written, 0) };
    }
}

impl Drop for Control {
    /// A pending connect or read still owns `overlapped` and `buf`: cancel it and wait until the
    /// kernel is done with them before they are freed. Its completion packet lands on the port,
    /// which nobody reads any more.
    fn drop(&mut self) {
        if matches!(self.state, State::Listening | State::Reading) {
            let mut bytes = 0u32;
            unsafe {
                CancelIoEx(self.pipe.0, &*self.overlapped);
                GetOverlappedResult(self.pipe.0, &*self.overlapped, &mut bytes, 1);
            }
        }
    }
}

/// `\\.\pipe\<name>`, unless `name` already is a pipe path.
fn pipe_path(name: &OsStr) -> OsString {
    let lossy = name.to_string_lossy();
    if lossy.starts_with(r"\\.\pipe\") {
        return name.to_owned();
    }
    let mut path = OsString::from(r"\\.\pipe\");
    path.push(name);
    path
}
