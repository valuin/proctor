//! How a Windows argv becomes something `CreateProcessW` runs: finding the file through `PATH`
//! and `PATHEXT`, and turning the arguments into one command line.
//!
//! Programs parse their command line with the MSVCRT rules, so ordinary arguments are quoted for
//! those. Batch files run under `cmd.exe`, which reads the line once more with its own rules
//! (`%VAR%`, `&`, `|`, `^`, ...), so their arguments use the escaping Rust's standard library
//! adopted after BatBadBut (CVE-2024-24576), the same approach cross-spawn 8 takes.
//!
//! Everything here is pure (strings in, strings out, with the file check passed in) so the unit
//! tests run on any platform.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

const QUOTE: u16 = b'"' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SPACE: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;
const PERCENT: u16 = b'%' as u16;

const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// Finds `name` the way a shell would: a name with a directory part is checked where it points,
/// a bare name is searched in each `PATH` entry. A name that already ends in a `PATHEXT`
/// extension is tried as written first, then with each `PATHEXT` extension appended.
///
/// The current directory is not searched (unlike `cmd.exe`), so a file in the job's working
/// directory can't shadow a tool on `PATH`.
pub fn resolve(
    name: &OsStr,
    path_var: Option<&OsStr>,
    pathext: Option<&OsStr>,
    is_file: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let pathext = pathext
        .and_then(OsStr::to_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_PATHEXT);
    let exts: Vec<&str> = pathext
        .split(';')
        .map(str::trim)
        .filter(|e| e.len() > 1 && e.starts_with('.'))
        .collect();
    let name_str = name.to_string_lossy();
    let has_ext = Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| exts.iter().any(|e| e[1..].eq_ignore_ascii_case(ext)));
    let candidates = |base: PathBuf| -> Option<PathBuf> {
        if has_ext && is_file(&base) {
            return Some(base);
        }
        exts.iter().find_map(|ext| {
            let mut with_ext = OsString::from(base.as_os_str());
            with_ext.push(ext);
            let with_ext = PathBuf::from(with_ext);
            is_file(&with_ext).then_some(with_ext)
        })
    };
    if name_str.contains(['/', '\\', ':']) {
        return candidates(PathBuf::from(name));
    }
    let path_var = path_var?.to_string_lossy().into_owned();
    path_var
        .split(';')
        .map(|dir| dir.trim().trim_matches('"'))
        .filter(|dir| !dir.is_empty())
        .find_map(|dir| candidates(Path::new(dir).join(name)))
}

/// Whether `path` names a batch file, which `CreateProcessW` would hand to `cmd.exe` without
/// escaping its arguments. Matches the last extension case-insensitively, ignoring trailing dots
/// and spaces the way Windows file names do.
pub fn is_batch(path: &Path) -> bool {
    let name = path.to_string_lossy();
    let name = name.trim_end_matches(['.', ' ']);
    match name.rsplit_once('.') {
        Some((_, ext)) => ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"),
        None => false,
    }
}

/// Appends `arg` quoted for the MSVCRT argv parser: quotes when the argument is empty or holds a
/// space or tab, writes `"` as `\"`, and doubles the backslashes that precede a quote.
pub fn push_msvcrt_arg(out: &mut Vec<u16>, arg: &[u16]) {
    let quote = arg.is_empty() || arg.iter().any(|&c| c == SPACE || c == TAB);
    if quote {
        out.push(QUOTE);
    }
    let mut backslashes = 0;
    for &c in arg {
        if c == BACKSLASH {
            backslashes += 1;
        } else {
            if c == QUOTE {
                out.extend(std::iter::repeat_n(BACKSLASH, backslashes + 1));
            }
            backslashes = 0;
        }
        out.push(c);
    }
    if quote {
        out.extend(std::iter::repeat_n(BACKSLASH, backslashes));
        out.push(QUOTE);
    }
}

/// The command line for a program: its path in quotes (a file name can't hold `"`), then each
/// argument in MSVCRT quoting.
pub fn program_command_line(program: &[u16], args: &[Vec<u16>]) -> Vec<u16> {
    let mut line = vec![QUOTE];
    line.extend_from_slice(program);
    line.push(QUOTE);
    for arg in args {
        line.push(SPACE);
        push_msvcrt_arg(&mut line, arg);
    }
    line
}

/// The command line that runs batch file `script` with `args` through
/// `cmd.exe /e:ON /v:OFF /d /s /c ""<script>" <args>"`.
///
/// - `/d` skips AutoRun, `/v:OFF` keeps `!` literal, `/e:ON` enables the `%cd:~,%` trick below,
///   `/s` makes cmd strip exactly the outer pair of quotes.
/// - An argument is quoted unless it holds only letters, digits and `#$*+-./:?@\_`, so `&`, `|`,
///   `<`, `>`, `^`, `(` and `)` stay inside quotes where cmd treats them as text.
/// - `"` is written as `""` (backslashes before it doubled), which keeps cmd's quote state in step
///   with the argument and parses back to `"` in the program the batch file starts.
/// - `%` becomes `%%cd:~,%`: `%cd:~,%` expands to nothing, so cmd can't expand `%VAR%`.
///
/// Fails on a line break or NUL in an argument (cmd would cut the line there) and on a script path
/// holding `"` or ending with a backslash.
pub fn batch_command_line(script: &[u16], args: &[Vec<u16>]) -> Result<Vec<u16>, &'static str> {
    if script.contains(&QUOTE) || script.last() == Some(&BACKSLASH) {
        return Err("the batch file path holds a quote or ends with a backslash");
    }
    let mut line: Vec<u16> = "cmd.exe /e:ON /v:OFF /d /s /c \"\""
        .encode_utf16()
        .collect();
    line.extend_from_slice(script);
    line.push(QUOTE);
    for arg in args {
        line.push(SPACE);
        if arg
            .iter()
            .any(|&c| c == b'\r' as u16 || c == b'\n' as u16 || c == 0)
        {
            return Err("a batch file argument holds a line break or NUL");
        }
        let quote = arg.is_empty()
            || arg.last() == Some(&BACKSLASH)
            || char::decode_utf16(arg.iter().copied()).any(|c| match c {
                Ok(c) if c.is_ascii() => {
                    !(c.is_ascii_alphanumeric() || r"#$*+-./:?@\_".contains(c))
                }
                Ok(c) => c.is_control(),
                Err(_) => false,
            });
        if quote {
            line.push(QUOTE);
        }
        let mut backslashes = 0;
        for &c in arg {
            if c == BACKSLASH {
                backslashes += 1;
            } else {
                if c == QUOTE {
                    line.extend(std::iter::repeat_n(BACKSLASH, backslashes));
                    line.push(QUOTE);
                } else if c == PERCENT {
                    line.extend("%%cd:~,".encode_utf16());
                }
                backslashes = 0;
            }
            line.push(c);
        }
        if quote {
            line.extend(std::iter::repeat_n(BACKSLASH, backslashes));
            line.push(QUOTE);
        }
    }
    line.push(QUOTE);
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn w(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn s(w: &[u16]) -> String {
        String::from_utf16(w).unwrap()
    }

    fn msvcrt(arg: &str) -> String {
        let mut out = Vec::new();
        push_msvcrt_arg(&mut out, &w(arg));
        s(&out)
    }

    #[test]
    fn msvcrt_quoting() {
        assert_eq!(msvcrt("plain"), "plain");
        assert_eq!(msvcrt(""), "\"\"");
        assert_eq!(msvcrt("a b"), "\"a b\"");
        assert_eq!(msvcrt("a\"b"), "a\\\"b");
        assert_eq!(msvcrt("a\\\"b"), "a\\\\\\\"b");
        assert_eq!(msvcrt("a\\b"), "a\\b");
        assert_eq!(msvcrt("dir with space\\"), "\"dir with space\\\\\"");
    }

    #[test]
    fn program_line_quotes_the_path() {
        let line = program_command_line(&w("C:\\Program Files\\x.exe"), &[w("a b"), w("c")]);
        assert_eq!(s(&line), "\"C:\\Program Files\\x.exe\" \"a b\" c");
    }

    #[test]
    fn batch_line_escapes_for_cmd() {
        let args = ["a b", "x\"y", "&", "100%", "", "trail\\", "plain-1.2/x"].map(w);
        let line = batch_command_line(&w("C:\\dir with space\\run it.cmd"), &args).unwrap();
        assert_eq!(
            s(&line),
            "cmd.exe /e:ON /v:OFF /d /s /c \"\"C:\\dir with space\\run it.cmd\" \"a b\" \"x\"\"y\" \"&\" \"100%%cd:~,%\" \"\" \"trail\\\\\" plain-1.2/x\""
        );
    }

    #[test]
    fn batch_line_rejects_line_breaks() {
        assert!(batch_command_line(&w("x.cmd"), &[w("a\nb")]).is_err());
        assert!(batch_command_line(&w("x\".cmd"), &[]).is_err());
    }

    #[test]
    fn detects_batch_files() {
        assert!(is_batch(Path::new("C:\\a\\npx.CMD")));
        assert!(is_batch(Path::new("x.bat. .")));
        assert!(!is_batch(Path::new("C:\\a\\node.exe")));
        assert!(!is_batch(Path::new("cmd")));
    }

    fn files(list: &[&str]) -> impl Fn(&Path) -> bool {
        let set: HashSet<String> = list.iter().map(|s| s.to_string()).collect();
        move |p: &Path| set.contains(p.to_str().unwrap())
    }

    // Path::join uses '/' off Windows and '\\' on it; build expectations the same way.
    fn joined(dir: &str, file: &str) -> String {
        Path::new(dir).join(file).to_str().unwrap().to_string()
    }

    #[test]
    fn resolves_through_path_and_pathext() {
        let npx = joined("C:\\node", "npx.CMD");
        let bun = joined("C:\\bun", "bun.EXE");
        let exists = files(&[&npx, &bun]);
        let path = OsStr::new("C:\\bun;\"C:\\node\";;");
        let found = |name: &str| {
            resolve(OsStr::new(name), Some(path), None, &exists)
                .map(|p| p.to_str().unwrap().to_string())
        };
        assert_eq!(found("npx"), Some(npx.clone()));
        assert_eq!(found("bun"), Some(bun.clone()));
        assert_eq!(found("missing"), None);
    }

    #[test]
    fn an_explicit_extension_is_tried_first() {
        let exact = joined("C:\\t", "tool.cmd");
        let appended = joined("C:\\t", "tool.cmd.EXE");
        let exists = files(&[&exact, &appended]);
        let found = resolve(
            OsStr::new("tool.cmd"),
            Some(OsStr::new("C:\\t")),
            None,
            &exists,
        );
        assert_eq!(found.unwrap().to_str().unwrap(), exact);
    }

    #[test]
    fn a_name_with_a_directory_is_not_searched() {
        let exists = files(&["C:\\x\\tool.EXE"]);
        let found = resolve(
            OsStr::new("C:\\x\\tool"),
            Some(OsStr::new("C:\\t")),
            None,
            &exists,
        );
        assert_eq!(found.unwrap().to_str().unwrap(), "C:\\x\\tool.EXE");
    }

    #[test]
    fn honours_a_custom_pathext() {
        let ps = joined("C:\\t", "run.PS1");
        let exists = files(&[&ps]);
        let found = resolve(
            OsStr::new("run"),
            Some(OsStr::new("C:\\t")),
            Some(OsStr::new(".EXE;.PS1")),
            &exists,
        );
        assert_eq!(found.unwrap().to_str().unwrap(), ps);
    }
}
