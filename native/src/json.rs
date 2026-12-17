//! The control channel's message shapes (docs/helper-protocol.md, "Control channel"): parsing the
//! requests proctor sends and writing the events the helper sends. Messages are flat JSON objects,
//! one per line, so a small parser covers them without a JSON dependency.

/// A request from proctor.
#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    /// `{"op":"stop","graceMs":<int>}`
    Stop { grace_ms: u64 },
}

/// Parses one line. Unknown ops and malformed lines give `None` and are ignored by the caller,
/// so a newer proctor can send ops this helper doesn't know.
pub fn parse_request(line: &str) -> Option<Request> {
    let fields = parse_flat_object(line)?;
    let get = |key: &str| fields.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    match get("op")? {
        Value::Str(op) if op == "stop" => {
            let grace_ms = match get("graceMs") {
                Some(Value::Num(n)) if *n > 0.0 => *n as u64,
                _ => 0,
            };
            Some(Request::Stop { grace_ms })
        }
        _ => None,
    }
}

pub fn started_event(pid: u32) -> String {
    format!("{{\"event\":\"started\",\"pid\":{pid}}}\n")
}

/// Usage numbers for the exit event, present when `run --usage` asked for them.
pub struct Usage {
    pub peak_mem_mb: u64,
    pub cpu_ms: u64,
}

pub fn exit_event(code: u32, usage: Option<&Usage>, wall_ms: u64) -> String {
    // Windows exit codes are unsigned; NTSTATUS codes such as 0xC000013A read as negative i32s,
    // which is how Node reports them too.
    let code = code as i32;
    match usage {
        Some(u) => format!(
            "{{\"event\":\"exit\",\"code\":{code},\"peakMemMb\":{},\"cpuMs\":{},\"wallMs\":{wall_ms}}}\n",
            u.peak_mem_mb, u.cpu_ms
        ),
        None => format!("{{\"event\":\"exit\",\"code\":{code},\"wallMs\":{wall_ms}}}\n"),
    }
}

#[derive(Debug, PartialEq)]
enum Value {
    Str(String),
    Num(f64),
    Other,
}

/// Parses `{"key": value, ...}` where each value is a string, number, `true`, `false` or `null`.
/// Nested objects and arrays give `None`.
fn parse_flat_object(input: &str) -> Option<Vec<(String, Value)>> {
    let mut p = Parser {
        chars: input.trim().chars().peekable(),
    };
    p.expect('{')?;
    let mut fields = Vec::new();
    p.skip_ws();
    if p.chars.peek() == Some(&'}') {
        p.chars.next();
        return p.at_end().then_some(fields);
    }
    loop {
        p.skip_ws();
        let key = p.string()?;
        p.skip_ws();
        p.expect(':')?;
        p.skip_ws();
        let value = match p.chars.peek()? {
            '"' => Value::Str(p.string()?),
            '-' | '0'..='9' => Value::Num(p.number()?),
            't' | 'f' | 'n' => {
                p.word()?;
                Value::Other
            }
            _ => return None,
        };
        fields.push((key, value));
        p.skip_ws();
        match p.chars.next()? {
            ',' => continue,
            '}' => return p.at_end().then_some(fields),
            _ => return None,
        }
    }
}

struct Parser<'a> {
    chars: std::iter::Peekable<std::str::Chars<'a>>,
}

impl Parser<'_> {
    fn skip_ws(&mut self) {
        while self.chars.next_if(|c| c.is_whitespace()).is_some() {}
    }

    fn expect(&mut self, c: char) -> Option<()> {
        (self.chars.next()? == c).then_some(())
    }

    fn at_end(&mut self) -> bool {
        self.skip_ws();
        self.chars.peek().is_none()
    }

    fn string(&mut self) -> Option<String> {
        self.expect('"')?;
        let mut out = String::new();
        loop {
            match self.chars.next()? {
                '"' => return Some(out),
                '\\' => match self.chars.next()? {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'b' => out.push('\u{8}'),
                    'f' => out.push('\u{c}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        let hex: String =
                            (0..4).map(|_| self.chars.next()).collect::<Option<_>>()?;
                        let unit = u32::from_str_radix(&hex, 16).ok()?;
                        out.push(char::from_u32(unit).unwrap_or('\u{fffd}'));
                    }
                    _ => return None,
                },
                c => out.push(c),
            }
        }
    }

    fn number(&mut self) -> Option<f64> {
        let mut text = String::new();
        while let Some(c) = self
            .chars
            .next_if(|c| c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E'))
        {
            text.push(c);
        }
        text.parse().ok()
    }

    fn word(&mut self) -> Option<()> {
        let mut text = String::new();
        while let Some(c) = self.chars.next_if(|c| c.is_ascii_alphabetic()) {
            text.push(c);
        }
        matches!(text.as_str(), "true" | "false" | "null").then_some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stop() {
        assert_eq!(
            parse_request(r#"{"op":"stop","graceMs":2500}"#),
            Some(Request::Stop { grace_ms: 2500 })
        );
        assert_eq!(
            parse_request(" { \"graceMs\" : 10 , \"op\" : \"stop\", \"why\": null }\r"),
            Some(Request::Stop { grace_ms: 10 })
        );
        assert_eq!(
            parse_request(r#"{"op":"stop"}"#),
            Some(Request::Stop { grace_ms: 0 })
        );
    }

    #[test]
    fn ignores_unknown_and_malformed_lines() {
        assert_eq!(parse_request(r#"{"op":"pause"}"#), None);
        assert_eq!(parse_request(r#"{"op":"stop""#), None);
        assert_eq!(parse_request(r#"{"op":{"nested":1}}"#), None);
        assert_eq!(parse_request(""), None);
        assert_eq!(parse_request(r#"{"op":"stop"} trailing"#), None);
    }

    #[test]
    fn writes_events() {
        assert_eq!(started_event(42), "{\"event\":\"started\",\"pid\":42}\n");
        assert_eq!(
            exit_event(
                3,
                Some(&Usage {
                    peak_mem_mb: 12,
                    cpu_ms: 340
                }),
                1000
            ),
            "{\"event\":\"exit\",\"code\":3,\"peakMemMb\":12,\"cpuMs\":340,\"wallMs\":1000}\n"
        );
        assert_eq!(
            exit_event(0xC000013A, None, 5),
            "{\"event\":\"exit\",\"code\":-1073741510,\"wallMs\":5}\n"
        );
    }
}
