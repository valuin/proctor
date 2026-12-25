//! Console control events: the helper ignores them, and uses `CTRL_BREAK_EVENT` as the graceful
//! half of a `stop`.
//!
//! The command starts in its own process group (`CREATE_NEW_PROCESS_GROUP`), so a break sent to
//! that group reaches the tree and not the helper. A helper that proctor started detached has no
//! console; the command then gets its own hidden console (`CREATE_NO_WINDOW`) and the helper
//! attaches to it just long enough to send the break.

use windows_sys::Win32::Foundation::{BOOL, TRUE};
use windows_sys::Win32::System::Console::{
    AttachConsole, FreeConsole, GenerateConsoleCtrlEvent, GetConsoleCP, GetStdHandle,
    SetConsoleCtrlHandler, SetStdHandle, CTRL_BREAK_EVENT, STD_ERROR_HANDLE, STD_INPUT_HANDLE,
    STD_OUTPUT_HANDLE,
};

unsafe extern "system" fn ignore(_ctrl_type: u32) -> BOOL {
    TRUE
}

/// Makes Ctrl+C, Ctrl+Break and console close leave the helper running: the tree stops only on a
/// `stop` request or when the helper dies.
pub fn ignore_ctrl_events() {
    unsafe { SetConsoleCtrlHandler(Some(ignore), TRUE) };
}

/// Whether the helper is attached to a console.
pub fn has_console() -> bool {
    unsafe { GetConsoleCP() != 0 }
}

/// Sends `CTRL_BREAK_EVENT` to process group `group`. When the helper has no console, attaches to
/// the console of the first of `members` (the job's processes) that still runs.
pub fn send_break(group: u32, members: &[u32]) {
    if unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, group) } != 0 {
        return;
    }
    if has_console() {
        // The tree shares the helper's console, and the event still failed.
        return;
    }
    let std_handles = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE];
    let saved = std_handles.map(|which| unsafe { GetStdHandle(which) });
    for &pid in std::iter::once(&group).chain(members) {
        if unsafe { AttachConsole(pid) } == 0 {
            continue;
        }
        unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, group) };
        unsafe { FreeConsole() };
        break;
    }
    // AttachConsole can repoint the standard handles at the borrowed console.
    for (which, handle) in std_handles.into_iter().zip(saved) {
        unsafe { SetStdHandle(which, handle) };
    }
}
