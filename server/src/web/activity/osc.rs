//! Finds what programs say about themselves in the output of a terminal. Only sequences
//! that matter to the owner's lists and alerts are read; everything else passes by.
//!
//! The bytes come from hosts that nobody vouches for, in pieces of any size. So nothing in
//! here fails, and nothing is kept that is longer than a real message.
use super::*;

const BEL: u8 = 0x07;
const ESC: u8 = 0x1b;
/// These two break a sequence off.
const CANCEL: [u8; 2] = [0x18, 0x1a];
/// From the ESC at the start to the end mark. The status protocol sets this limit, and
/// the other sequences have no reason to be longer.
const MAX_SEQUENCE_BYTES: usize = 4096;
/// `ESC ]` in front of every sequence that is read here.
const START_BYTES: usize = 2;

const MESSAGE_CHARS: usize = 240;
const TITLE_CHARS: usize = 80;
const WINDOW_TITLE_CHARS: usize = 120;
const COMMAND_CHARS: usize = 40;

/// Something that a program or a shell told the terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Signal {
    /// OSC 7501: what a program is doing.
    Report(Report),
    /// OSC 9;4: a progress bar. `percent` is missing when nobody knows how far it is.
    Progress {
        shown: bool,
        percent: Option<u8>,
    },
    /// OSC 9, 99 and 777: a program asks for a notification.
    Notice {
        title: Option<String>,
        message: Option<String>,
    },
    Bell,
    /// OSC 133: the shell waits for the next command.
    Prompt,
    /// OSC 133: a command starts. Some shells say which.
    CommandStart(Option<String>),
    /// OSC 133: a command has ended, with its exit status when the shell tells.
    CommandEnd(Option<i32>),
    /// OSC 7: the folder that the shell is in, and what its host calls itself.
    Folder {
        host: String,
        path: String,
    },
    /// OSC 0 and 2.
    WindowTitle(Option<String>),
    /// A full reset of the terminal.
    Reset,
}

/// One report of the Program Status Protocol, revision 0.4:
/// <https://www.superlogical.com/rex/docs/build/program-status>
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Report {
    /// Which record it replaces, such as `build/test`. Empty for the root record.
    pub(super) id: String,
    /// `None` takes the record away, and every record below it.
    pub(super) state: Option<ProgramState>,
    pub(super) kind: Option<Kind>,
    pub(super) progress: Option<u8>,
    pub(super) app: Option<String>,
    pub(super) title: Option<String>,
    pub(super) message: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum State {
    #[default]
    Text,
    /// After an ESC.
    Escape,
    /// In an OSC, of which `Parser::text` has the start.
    Osc,
    /// After an ESC in an OSC: a `\` makes that its end.
    OscEscape,
    /// In a string of another kind, an image for example. Nothing in it counts.
    Other,
}

#[derive(Debug, Default)]
pub(super) struct Parser {
    state: State,
    text: Vec<u8>,
    notice: Option<KittyNotice>,
}

/// A notification of OSC 99, which can arrive in parts.
#[derive(Debug, Default)]
struct KittyNotice {
    id: String,
    title: String,
    message: String,
}

impl Parser {
    /// Read the next piece of output and add what it says to `signals`.
    pub(super) fn feed(&mut self, mut bytes: &[u8], signals: &mut Vec<Signal>) {
        while let Some((&first, rest)) = bytes.split_first() {
            match self.state {
                State::Text => {
                    let Some(at) = bytes.iter().position(|byte| matches!(*byte, BEL | ESC)) else {
                        return;
                    };
                    match bytes[at] {
                        ESC => self.state = State::Escape,
                        _ => ring(signals),
                    }
                    bytes = &bytes[at + 1..];
                }
                State::Escape => {
                    self.state = match first {
                        b']' => {
                            self.text.clear();
                            State::Osc
                        }
                        b'P' | b'X' | b'^' | b'_' => State::Other,
                        b'c' => {
                            self.notice = None;
                            signals.push(Signal::Reset);
                            State::Text
                        }
                        ESC => State::Escape,
                        BEL => {
                            ring(signals);
                            State::Escape
                        }
                        _ => State::Text,
                    };
                    bytes = rest;
                }
                State::Osc => {
                    let end = bytes.iter().position(ends_string);
                    self.keep(&bytes[..end.unwrap_or(bytes.len())]);
                    let Some(end) = end else { return };
                    self.state = match bytes[end] {
                        ESC => State::OscEscape,
                        BEL => {
                            self.finish(1, signals);
                            State::Text
                        }
                        _ => State::Text,
                    };
                    bytes = &bytes[end + 1..];
                }
                State::OscEscape if first == b'\\' => {
                    self.finish(2, signals);
                    self.state = State::Text;
                    bytes = rest;
                }
                // Another sequence cut it off. This byte belongs to that one.
                State::OscEscape => self.state = State::Escape,
                State::Other => {
                    let Some(end) = bytes.iter().position(ends_string) else {
                        return;
                    };
                    if bytes[end] == ESC {
                        self.state = State::Escape;
                    } else {
                        self.state = State::Text;
                    }
                    bytes = &bytes[end + 1..];
                }
            }
        }
    }

    /// A sequence that fills all of this is too long already, because its end is to come.
    fn keep(&mut self, bytes: &[u8]) {
        let room = MAX_SEQUENCE_BYTES - START_BYTES - self.text.len();
        self.text.extend_from_slice(&bytes[..bytes.len().min(room)]);
    }

    /// The sequence is complete. `end` is the length of the mark that ended it.
    fn finish(&mut self, end: usize, signals: &mut Vec<Signal>) {
        if START_BYTES + self.text.len() + end > MAX_SEQUENCE_BYTES {
            return;
        }
        let text = std::mem::take(&mut self.text);
        let signal = self.read(&text);
        self.text = text;
        match (signal, signals.last_mut()) {
            (Some(Signal::WindowTitle(title)), Some(Signal::WindowTitle(last))) => *last = title,
            (Some(signal), _) => signals.push(signal),
            (None, _) => {}
        }
    }

    fn read(&mut self, text: &[u8]) -> Option<Signal> {
        let (code, body) = split_at_byte(text, b';').unwrap_or((text, b""));
        match code {
            b"0" | b"2" => Some(Signal::WindowTitle(window_title(&lossy(body)))),
            b"7" => folder(body),
            b"9" => plain_notice(&lossy(body)),
            b"99" => self.kitty_notice(body),
            b"133" => shell_mark(body),
            b"777" => urxvt_notice(&lossy(body)),
            b"7501" => Report::read(body).map(Signal::Report),
            _ => None,
        }
    }

    /// `metadata ; text`, where `d=0` says that more parts follow.
    fn kitty_notice(&mut self, body: &[u8]) -> Option<Signal> {
        let (metadata, text) = split_at_byte(body, b';')?;
        let (mut id, mut part, mut last, mut encoded) =
            (String::new(), "title".into(), true, false);
        for pair in lossy(metadata).split(':') {
            match pair.split_once('=') {
                Some(("i", value)) => id = value.chars().take(MAX_KITTY_ID_CHARS).collect(),
                Some(("p", value)) => part = value.to_string(),
                Some(("d", value)) => last = value != "0",
                Some(("e", value)) => encoded = value == "1",
                _ => {}
            }
        }
        // Questions to the terminal, and notifications that are taken back.
        if matches!(part.as_str(), "?" | "close" | "alive") {
            return None;
        }
        if self.notice.as_ref().is_none_or(|notice| notice.id != id) {
            self.notice = Some(KittyNotice {
                id,
                ..Default::default()
            });
        }
        let parts = self.notice.as_mut()?;
        let into = match part.as_str() {
            "title" => Some(&mut parts.title),
            "body" => Some(&mut parts.message),
            // Icons, buttons and what comes later.
            _ => None,
        };
        if let Some(into) = into
            && into.len() < MAX_SEQUENCE_BYTES
        {
            match encoded {
                true => into.push_str(&lossy(&decode_base64(text).unwrap_or_default())),
                false => into.push_str(&lossy(text)),
            }
        }
        if !last {
            return None;
        }
        let KittyNotice { title, message, .. } = self.notice.take()?;
        notice(&title, &message)
    }
}

const MAX_KITTY_ID_CHARS: usize = 64;

fn ends_string(byte: &u8) -> bool {
    matches!(*byte, BEL | ESC) || CANCEL.contains(byte)
}

/// A program can ring as fast as it writes. More than one at a time says nothing.
fn ring(signals: &mut Vec<Signal>) {
    if signals.last() != Some(&Signal::Bell) {
        signals.push(Signal::Bell);
    }
}

fn split_at_byte(text: &[u8], byte: u8) -> Option<(&[u8], &[u8])> {
    let at = text.iter().position(|other| *other == byte)?;
    Some((&text[..at], &text[at + 1..]))
}

fn lossy(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(bytes)
}

impl Report {
    /// `None` for a report that has to be ignored as a whole: one that breaks a limit, has
    /// a text that is not readable, an id that is no id, or a state that nobody knows.
    fn read(body: &[u8]) -> Option<Self> {
        let mut report = Self::default();
        let (mut state, mut kind, mut progress) = (None, None, None);
        let (mut title, mut message) = (None, None);
        for pair in body.split(|byte| *byte == b':') {
            // A pair that is no pair says nothing, and the others still count.
            let Some((key, value)) = split_at_byte(pair, b'=') else {
                continue;
            };
            let (key, value) = (key.trim_ascii(), value.trim_ascii());
            if key.len() > MAX_KEY_BYTES {
                return None;
            }
            let value = plain_value(value);
            match key {
                // Without its id a report would replace the root record.
                b"id" => report.id = value.filter(|id| is_record_id(id))?.to_string(),
                b"state" => state = value.or(state),
                b"kind" => kind = value.or(kind),
                b"progress" => progress = value.or(progress),
                b"app" => {
                    let Some(app) = value else { continue };
                    if app.len() > MAX_NAME_BYTES {
                        return None;
                    }
                    report.app = is_name(app).then(|| app.to_string());
                }
                b"title" => title = within(value, MAX_TITLE_BYTES)?.or(title),
                b"msg" => message = within(value, MAX_MESSAGE_BYTES)?.or(message),
                _ => {}
            }
        }
        report.state = match state? {
            "clear" => None,
            state => Some(ProgramState::from_name(state)?),
        };
        report.title = tidy(
            &title.map_or(Some(String::new()), decode_text)?,
            TITLE_CHARS,
        );
        report.message = tidy(
            &message.map_or(Some(String::new()), decode_text)?,
            MESSAGE_CHARS,
        );
        if report.state == Some(ProgramState::Blocked) {
            report.kind = kind.and_then(Kind::from_name);
        }
        if matches!(
            report.state,
            Some(ProgramState::Working | ProgramState::Blocked)
        ) {
            report.progress = progress.and_then(percent);
        }
        Some(report)
    }
}

const MAX_KEY_BYTES: usize = 16;
/// For `app` and for one part of an `id`.
const MAX_NAME_BYTES: usize = 32;
const MAX_ID_BYTES: usize = 128;
const MAX_ID_LEVELS: usize = 8;
/// In base64, so before anything is decoded.
const MAX_TITLE_BYTES: usize = 256;
const MAX_MESSAGE_BYTES: usize = 2732;

/// `None` when it has a character that no value may have.
fn plain_value(value: &[u8]) -> Option<&str> {
    let allowed = |byte: &u8| byte.is_ascii_alphanumeric() || b"_.,+/=-".contains(byte);
    value
        .iter()
        .all(allowed)
        .then(|| std::str::from_utf8(value).ok())
        .flatten()
}

/// The outer `None` is for a value that is too long.
fn within(value: Option<&str>, limit: usize) -> Option<Option<&str>> {
    value
        .is_none_or(|value| value.len() <= limit)
        .then_some(value)
}

fn is_name(name: &str) -> bool {
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || b"_.+-".contains(&byte);
    (1..=MAX_NAME_BYTES).contains(&name.len()) && name.bytes().all(allowed)
}

fn is_record_id(id: &str) -> bool {
    id.len() <= MAX_ID_BYTES && id.split('/').count() <= MAX_ID_LEVELS && id.split('/').all(is_name)
}

fn percent(text: &str) -> Option<u8> {
    let digits = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    digits
        .then(|| text.parse().ok())
        .flatten()
        .filter(|percent| *percent <= 100)
}

fn decode_base64(text: &[u8]) -> Option<Vec<u8>> {
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    const ENGINE: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    ENGINE.decode(text).ok()
}

/// `None` for a text that makes its report void.
fn decode_text(text: &str) -> Option<String> {
    let text = String::from_utf8(decode_base64(text.as_bytes())?).ok()?;
    (!text.chars().any(char::is_control)).then_some(text)
}

/// OSC 9 has a message, or a number that some terminals gave another meaning.
fn plain_notice(body: &str) -> Option<Signal> {
    let (number, rest) = body.split_once(';').unwrap_or((body, ""));
    if number == "4" {
        let (state, value) = rest.split_once(';').unwrap_or((rest, ""));
        return match state {
            "0" => Some(Signal::Progress {
                shown: false,
                percent: None,
            }),
            "1" | "2" | "4" => Some(Signal::Progress {
                shown: true,
                percent: percent(value),
            }),
            "3" => Some(Signal::Progress {
                shown: true,
                percent: None,
            }),
            _ => None,
        };
    }
    if matches!(number.len(), 1 | 2) && number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    notice("", body)
}

/// `notify ; title ; message`
fn urxvt_notice(body: &str) -> Option<Signal> {
    let (title, message) = body.strip_prefix("notify;")?.split_once(';')?;
    notice(title, message)
}

fn notice(title: &str, message: &str) -> Option<Signal> {
    let (title, message) = (tidy(title, TITLE_CHARS), tidy(message, MESSAGE_CHARS));
    (title.is_some() || message.is_some()).then_some(Signal::Notice { title, message })
}

fn shell_mark(body: &[u8]) -> Option<Signal> {
    let mut parts = body.split(|byte| *byte == b';');
    match parts.next()? {
        b"A" => Some(Signal::Prompt),
        b"C" => Some(Signal::CommandStart(parts.find_map(|part| {
            // fish has this one; kitty writes the other, quoted for a shell.
            let line = match part.strip_prefix(b"cmdline_url=") {
                Some(line) => decode_percent(line),
                None => part
                    .strip_prefix(b"cmdline=")?
                    .iter()
                    .copied()
                    .filter(|byte| *byte != b'\\')
                    .collect(),
            };
            command_name(&lossy(&line))
        }))),
        b"D" => {
            let status = parts
                .next()
                .and_then(|status| std::str::from_utf8(status).ok()?.parse().ok());
            Some(Signal::CommandEnd(status))
        }
        _ => None,
    }
}

/// Enough of a command to know it again: `cargo build`, not its options. The rest of the
/// line can hold a password, and this ends up on the screen of a phone.
fn command_name(line: &str) -> Option<String> {
    const PREFIXES: [&str; 8] = [
        "builtin", "command", "doas", "env", "exec", "nice", "sudo", "time",
    ];
    let is_setting = |word: &str| word.split_once('=').is_some_and(|(name, _)| is_name(name));
    let mut words = line
        .split_whitespace()
        .skip_while(|word| is_setting(word) || PREFIXES.contains(word));
    let program = words.next()?.rsplit('/').next()?;
    if !is_name(program) || program.starts_with('-') {
        return None;
    }
    let is_plain = |word: &&str| {
        word.len() <= 20
            && word.starts_with(|first: char| first.is_ascii_lowercase())
            && word
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
    };
    let name = match words.next().filter(is_plain) {
        Some(action) => format!("{program} {action}"),
        None => program.to_string(),
    };
    tidy(&name, COMMAND_CHARS)
}

/// `file://host/folder`
fn folder(body: &[u8]) -> Option<Signal> {
    let (host, path) = std::str::from_utf8(body)
        .ok()?
        .strip_prefix("file://")?
        .split_once('/')?;
    let path = String::from_utf8(decode_percent(path.as_bytes())).ok()?;
    if path.chars().any(char::is_control) || host.chars().any(char::is_control) {
        return None;
    }
    Some(Signal::Folder {
        host: host.to_string(),
        path: format!("/{path}"),
    })
}

fn decode_percent(text: &[u8]) -> Vec<u8> {
    let hex = |byte: Option<&u8>| char::from(*byte?).to_digit(16);
    let mut decoded = Vec::with_capacity(text.len());
    let mut at = 0;
    while let Some(&byte) = text.get(at) {
        match (byte, hex(text.get(at + 1)), hex(text.get(at + 2))) {
            (b'%', Some(high), Some(low)) => {
                decoded.push((high * 16 + low) as u8);
                at += 3;
            }
            _ => {
                decoded.push(byte);
                at += 1;
            }
        }
    }
    decoded
}

/// Without the spinner in front, which some programs turn ten times a second.
fn window_title(text: &str) -> Option<String> {
    let is_spinner = |char: char| {
        char.is_whitespace()
            || matches!(char, '\u{2800}'..='\u{28ff}' | '\u{25d0}'..='\u{25d3}' | '✢' | '✳' | '✶' | '✻' | '✽' | '·' | '∗')
    };
    tidy(text.trim_start_matches(is_spinner), WINDOW_TITLE_CHARS)
}

/// One line that is safe to show anywhere: no control characters, and nothing invisible
/// that turns the text around or hides a part of it. `None` when nothing is left.
pub(super) fn tidy(text: &str, limit: usize) -> Option<String> {
    let is_hidden = |char: char| {
        matches!(char,
            '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
            | '\u{180b}'..='\u{180f}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
            | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{feff}'
            | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
    };
    let mut line = String::new();
    let mut length = 0;
    let mut gap = false;
    for char in text.chars() {
        if char.is_whitespace() || char.is_control() {
            gap = !line.is_empty();
            continue;
        }
        if is_hidden(char) {
            continue;
        }
        if length + usize::from(gap) >= limit {
            line.push('…');
            break;
        }
        if std::mem::take(&mut gap) {
            line.push(' ');
            length += 1;
        }
        line.push(char);
        length += 1;
    }
    (!line.is_empty()).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hear(output: impl AsRef<[u8]>) -> Vec<Signal> {
        let mut signals = Vec::new();
        Parser::default().feed(output.as_ref(), &mut signals);
        signals
    }

    fn report(body: &str) -> Option<Report> {
        match hear(format!("\x1b]7501;{body}\x1b\\")).as_slice() {
            [Signal::Report(report)] => Some(report.clone()),
            [] => None,
            other => panic!("{other:?}"),
        }
    }

    fn encoded(text: impl AsRef<[u8]>) -> String {
        BASE64_STANDARD.encode(text)
    }

    fn notice(title: Option<&str>, message: Option<&str>) -> Vec<Signal> {
        vec![Signal::Notice {
            title: title.map(str::to_string),
            message: message.map(str::to_string),
        }]
    }

    #[test]
    fn reads_the_examples_of_the_specification() {
        let first = report(
            "state=blocked:kind=permission:app=terraform:msg=QXBwbHkgMyB0byBhZGQsIDEgdG8gY2hhbmdlLCAwIHRvIGRlc3Ryb3k/",
        );
        let expected = Report {
            state: Some(ProgramState::Blocked),
            kind: Some(Kind::Permission),
            app: Some("terraform".into()),
            message: Some("Apply 3 to add, 1 to change, 0 to destroy?".into()),
            ..Default::default()
        };
        assert_eq!(first, Some(expected));
        let second = report(
            "state=working:id=us-east:title=VVMgRWFzdA==:progress=40:msg=UHVzaGluZyBpbWFnZQ==",
        );
        let expected = Report {
            id: "us-east".into(),
            state: Some(ProgramState::Working),
            progress: Some(40),
            title: Some("US East".into()),
            message: Some("Pushing image".into()),
            ..Default::default()
        };
        assert_eq!(second, Some(expected));
        let cleared = report("state=clear:id=us-east").unwrap();
        assert_eq!((cleared.id.as_str(), cleared.state), ("us-east", None));
        // This is what Claude Code 2.1 and Codex 0.179 send.
        let claude =
            report("state=blocked:app=claude-code:kind=permission:msg=dHJ1c3QgdGhpcyBmb2xkZXI=");
        assert_eq!(
            claude.unwrap().message.as_deref(),
            Some("trust this folder")
        );
        assert_eq!(
            report("state=idle:app=codex").unwrap().app.as_deref(),
            Some("codex")
        );
    }

    #[test]
    fn says_the_same_in_pieces_of_any_size() {
        let image = format!(
            "\x1bPq{}\x07\x1b\\\x1b_Gf=100;AAAA\x1b\\",
            "#0;2;0;0;0~-".repeat(40)
        );
        let output = format!(
            "$ make\r\n\x1b]133;C;cmdline_url=make%20test\x1b\\\x1b[1;32mok\x1b[0m\x07 héé 👍\r\n\
             \x1b]7501;state=working:app=make:progress=7:msg={}\x07{image}\
             \x1b]0;⠋ make\x07\x1b]8;;https://example.net/\x07link\x1b]8;;\x07\
             \x1b]9;Tests are done\x1b\\\x1b]9;4;1;50\x07\x1b]99;i=1:d=0;Hello\x1b\\\
             \x1b]99;i=1:p=body;world\x1b\\\x1b]777;notify;a;b;c\x07\x1b]7;file://web-1/srv/a%20b\x07\
             \x1b]7501;state=done:id=a/b\x1b\\\x1b]133;D;2\x07\x1b]133;A\x07\x1bc",
            encoded("Fëll")
        );
        let output = output.as_bytes();
        let whole = hear(output);
        assert_eq!(whole.len(), 13, "{whole:#?}");
        for size in 1..60 {
            let (mut parser, mut signals) = (Parser::default(), Vec::new());
            for piece in output.chunks(size) {
                parser.feed(piece, &mut signals);
            }
            assert_eq!(signals, whole, "in pieces of {size}");
        }
        for at in 0..=output.len() {
            let (mut parser, mut signals) = (Parser::default(), Vec::new());
            parser.feed(&output[..at], &mut signals);
            parser.feed(&output[at..], &mut signals);
            assert_eq!(signals, whole, "split at {at}");
        }
    }

    #[test]
    fn a_pair_that_is_wrong_is_skipped_and_the_last_one_wins() {
        let lenient = report(
            "nonsense:=x:state=idle: state = working :App=x:kind=permission:new=1:progress=5:app=a:app=b",
        );
        let expected = Report {
            state: Some(ProgramState::Working),
            progress: Some(5),
            app: Some("b".into()),
            ..Default::default()
        };
        assert_eq!(lenient, Some(expected));
        assert_eq!(
            report("state=wor king:state=idle").unwrap().state,
            Some(ProgramState::Idle)
        );
        assert_eq!(report("state=blocked:kind=coffee").unwrap().kind, None);
        for progress in ["101", "-1", "+5", "x", "", "4.5", "999999999999"] {
            assert_eq!(
                report(&format!("state=working:progress={progress}"))
                    .unwrap()
                    .progress,
                None
            );
        }
        assert_eq!(report("state=working:app=a/b").unwrap().app, None);
        assert_eq!(report("state=done:msg=%%%").unwrap().message, None);
        // What a finished program was busy with, or asked for, is no news.
        let done = report("state=done:kind=permission:progress=50").unwrap();
        assert_eq!((done.kind, done.progress), (None, None));
    }

    #[test]
    fn a_report_that_cannot_be_trusted_is_ignored_as_a_whole() {
        for body in [
            "",
            "?",
            "app=make",
            "state=",
            "state=sleeping",
            "state=Working",
            // A broken id must not fall back to the root record.
            "state=done:id=",
            "state=done:id=a//b",
            "state=done:id=/a",
            "state=done:id=a b",
            "state=done:id=a\u{e9}",
            "state=done:id=a,b",
            "state=done:msg=a",
            "state=done:msg=a-_b",
        ] {
            assert_eq!(report(body), None, "{body:?}");
        }
        for text in ["two\nlines", "a\ttab", "\x1b[31mred", "\u{9b}31m", "\x7f"] {
            assert_eq!(
                report(&format!("state=done:msg={}", encoded(text))),
                None,
                "{text:?}"
            );
            assert_eq!(report(&format!("state=done:title={}", encoded(text))), None);
        }
        assert_eq!(
            report(&format!("state=done:msg={}", encoded([0xff, 0xfe]))),
            None
        );
    }

    #[test]
    fn padding_is_optional() {
        for text in ["a", "ab", "abc", "Déjà vu"] {
            let padded = encoded(text);
            for message in [padded.as_str(), padded.trim_end_matches('=')] {
                let report = report(&format!("state=done:msg={message}")).unwrap();
                assert_eq!(report.message.as_deref(), Some(text));
            }
        }
    }

    #[test]
    fn limits_are_kept_to_the_byte() {
        let accepts = |body: String| report(&body).is_some();
        let key = |size: usize| format!("state=idle:{}=1", "k".repeat(size));
        assert!(accepts(key(16)) && !accepts(key(17)));
        let app = |size: usize| format!("state=idle:app={}", "a".repeat(size));
        assert!(accepts(app(32)) && !accepts(app(33)));
        let segment = |size: usize| format!("state=idle:id={}", "a".repeat(size));
        assert!(accepts(segment(32)) && !accepts(segment(33)));
        let levels = |count: usize| format!("state=idle:id={}", vec!["a"; count].join("/"));
        assert!(accepts(levels(8)) && !accepts(levels(9)));
        let long = |last: usize| {
            let mut parts = vec!["a".repeat(32); 3];
            parts.push("b".repeat(last));
            format!("state=idle:id={}", parts.join("/"))
        };
        assert!(accepts(long(29)) && !accepts(long(30)));
        let title = |size: usize| format!("state=idle:title={}", encoded("t".repeat(size)));
        assert!(accepts(title(192)) && !accepts(title(193)));
        let message = |size: usize| format!("state=idle:msg={}", encoded("m".repeat(size)));
        assert!(accepts(message(2048)) && !accepts(message(2050)));
        // Everything from the ESC to the end mark.
        for (mark, size) in [("\x07", 1), ("\x1b\\", 2)] {
            let start = "\x1b]7501;state=idle:";
            let filling = |total: usize| ":".repeat(total - start.len() - size);
            assert_eq!(hear(format!("{start}{}{mark}", filling(4096))).len(), 1);
            assert_eq!(hear(format!("{start}{}{mark}", filling(4097))).len(), 0);
        }
    }

    #[test]
    fn nonsense_breaks_nothing_and_fills_no_memory() {
        // Every byte that means something, far more often than by chance.
        let marks = b"\x1b\x1b\x1b]]]\\\\\x07\x18\x9cPX^_c;;;:::===0123456789 7501;state=msgid/\xff\xc3\xa9\n";
        let mut random = 7u64;
        let mut parser = Parser::default();
        for round in 0..2000 {
            let output: Vec<u8> = (0..300)
                .map(|_| {
                    random = random
                        .wrapping_mul(6364136223846793005)
                        .wrapping_add(1442695040888963407);
                    marks[(random >> 33) as usize % marks.len()]
                })
                .collect();
            let mut signals = Vec::new();
            parser.feed(&output, &mut signals);
            if round % 3 == 0 {
                parser.feed(b"\x1b]7501;", &mut signals);
            }
            assert!(parser.text.len() <= MAX_SEQUENCE_BYTES);
        }
        // A sequence without an end, and one that starts right after it.
        let mut signals = Vec::new();
        for _ in 0..100 {
            parser.feed(&[b'x'; 100_000], &mut signals);
        }
        signals.clear();
        assert!(parser.text.capacity() <= 2 * MAX_SEQUENCE_BYTES);
        parser.feed(b"\x1b]7501;state=idle\x07", &mut signals);
        assert_eq!(signals.len(), 1);
        // Parts of a notification that never ends.
        for _ in 0..10_000 {
            parser.feed(b"\x1b]99;i=1:d=0;more and more and more\x07", &mut signals);
        }
        let notice = parser.notice.as_ref().unwrap();
        assert!(notice.title.len() < 2 * MAX_SEQUENCE_BYTES);
    }

    #[test]
    fn a_broken_off_sequence_says_nothing() {
        for output in [
            "\x1b]7501;state=idle",
            "\x1b]7501;state=idle\x18",
            "\x1b]7501;state=idle\x1a\\",
            "\x1b]7501;state=idle\x1b[0m",
            "\x1b]7501;state=idle\x1b]0",
            // Inside an image, or on its way through another program.
            "\x1bP]7501;state=idle\x07\x1b\\",
            "7501;state=idle\x1b\\",
        ] {
            assert_eq!(hear(output), [], "{output:?}");
        }
        let cut = "\x1b]7501;state=idle\x1b]7501;state=done\x07";
        assert!(matches!(
            &hear(cut)[..],
            [Signal::Report(Report {
                state: Some(ProgramState::Done),
                ..
            })]
        ));
    }

    #[test]
    fn only_a_bell_is_a_bell() {
        assert_eq!(hear("a\x07b"), [Signal::Bell]);
        assert_eq!(hear("\x07\x07\x07"), [Signal::Bell]);
        assert_eq!(hear("\x1b]8;;x\x07\x1b[1m\x1bPq#1\x07"), []);
        assert_eq!(hear("\x1b\x07"), [Signal::Bell]);
        assert_eq!(hear("\x1bc\x07"), [Signal::Reset, Signal::Bell]);
        assert_eq!(hear("\x1b[!p\x1b(c"), []);
    }

    #[test]
    fn reads_what_programs_send_to_the_desktop() {
        assert_eq!(
            hear("\x1b]9;Build done\x07"),
            notice(None, Some("Build done"))
        );
        assert_eq!(
            hear("\x1b]9;4 files copied\x07"),
            notice(None, Some("4 files copied"))
        );
        assert_eq!(
            hear("\x1b]777;notify;CI;all; green\x07"),
            notice(Some("CI"), Some("all; green"))
        );
        for output in [
            "9;",
            "9; ",
            "9;9;/home/john",
            "9;1;500",
            "9;12",
            "777;precmd",
            "777;notify;;",
        ] {
            assert_eq!(hear(format!("\x1b]{output}\x07")), [], "{output}");
        }
        let progress = |shown, percent| vec![Signal::Progress { shown, percent }];
        assert_eq!(hear("\x1b]9;4;1;42\x07"), progress(true, Some(42)));
        assert_eq!(hear("\x1b]9;4;3;\x07"), progress(true, None));
        assert_eq!(hear("\x1b]9;4;0;\x07"), progress(false, None));
        assert_eq!(hear("\x1b]9;4;7;\x07"), []);
    }

    #[test]
    fn puts_the_parts_of_a_kitty_notification_together() {
        let kitty = |parts: &[&str]| {
            let output: String = parts
                .iter()
                .map(|part| format!("\x1b]99;{part}\x1b\\"))
                .collect();
            hear(output)
        };
        assert_eq!(kitty(&[";Hello world"]), notice(Some("Hello world"), None));
        let parts = [
            "i=1:d=0;Hel",
            "i=1:d=0:p=body:e=1;d29y",
            "i=1:d=0;lo",
            "i=1:p=body:e=1;bGQ=",
        ];
        assert_eq!(kitty(&parts), notice(Some("Hello"), Some("world")));
        // An icon as the last part, a question, and one that is taken back.
        assert_eq!(
            kitty(&["i=1:d=0;Hi", "i=1:p=icon:n=info;"]),
            notice(Some("Hi"), None)
        );
        assert_eq!(kitty(&["i=1:p=?;", "i=1:p=close;", "i=1:p=alive;"]), []);
        // Another one starts before the first is complete.
        assert_eq!(
            kitty(&["i=1:d=0;lost", "i=2;kept"]),
            notice(Some("kept"), None)
        );
    }

    #[test]
    fn follows_the_commands_of_a_shell() {
        // As fish 4.7 writes it.
        let output = "\x1b]133;A;click_events=1\x07$ \x1b]133;B\x07\x1b]133;C;cmdline_url=sleep%201%3B%20echo%20hi\x07\x1b]133;D;0\x07\x1b]133;A\x07";
        let expected = [
            Signal::Prompt,
            Signal::CommandStart(Some("sleep".into())),
            Signal::CommandEnd(Some(0)),
            Signal::Prompt,
        ];
        assert_eq!(hear(output), expected);
        assert_eq!(
            hear("\x1b]133;C\x07\x1b]133;D\x07"),
            [Signal::CommandStart(None), Signal::CommandEnd(None)]
        );
        assert_eq!(
            hear("\x1b]133;D;130;aid=7\x07"),
            [Signal::CommandEnd(Some(130))]
        );
        assert_eq!(
            hear("\x1b]133;C;cmdline=cargo\\ build\x07"),
            [Signal::CommandStart(Some("cargo build".into()))]
        );
    }

    #[test]
    fn names_a_command_without_what_could_be_secret() {
        for (line, name) in [
            ("cargo build --release", Some("cargo build")),
            ("sudo apt full-upgrade -y", Some("apt full-upgrade")),
            (
                "RUST_LOG=debug /usr/local/bin/portal web",
                Some("portal web"),
            ),
            ("mysql -psecret db", Some("mysql")),
            ("curl https://user:pass@example.net/", Some("curl")),
            ("login hunter2", Some("login")),
            ("TOKEN=abc", None),
            ("./deploy.sh production", Some("deploy.sh production")),
            ("$(cat secret)", None),
            ("", None),
        ] {
            assert_eq!(command_name(line).as_deref(), name, "{line}");
        }
        assert!(command_name(&"a".repeat(500)).is_none());
    }

    #[test]
    fn reads_the_folder_of_the_shell() {
        let folder = |host: &str, path: &str| {
            vec![Signal::Folder {
                host: host.into(),
                path: path.into(),
            }]
        };
        assert_eq!(
            hear("\x1b]7;file://web-1/home/john/a%20b%C3%A9\x07"),
            folder("web-1", "/home/john/a bé")
        );
        assert_eq!(hear("\x1b]7;file:///tmp\x07"), folder("", "/tmp"));
        assert_eq!(hear("\x1b]7;file://h/50%\x07"), folder("h", "/50%"));
        for output in [
            "/home",
            "http://x/y",
            "file://x",
            "file://x/a%0ab",
            "file://x/%ff",
        ] {
            assert_eq!(hear(format!("\x1b]7;{output}\x07")), [], "{output}");
        }
    }

    #[test]
    fn a_turning_spinner_does_not_change_the_title() {
        let title = |text: &str| hear(format!("\x1b]0;{text}\x07"));
        let expected = [Signal::WindowTitle(Some("Fix the parser".into()))];
        for spinner in ["", "⠋ ", "⠙ ", "✳ ", "⠂ ", "·  ", "◐ "] {
            assert_eq!(title(&format!("{spinner}Fix the parser")), expected);
        }
        assert_eq!(title(""), [Signal::WindowTitle(None)]);
        // Only the last of a series counts, but nothing else gets lost between them.
        assert_eq!(
            hear("\x1b]2;a\x07\x1b]2;b\x07"),
            [Signal::WindowTitle(Some("b".into()))]
        );
        assert_eq!(hear("\x1b]2;a\x07\x07\x1b]2;b\x07").len(), 3);
    }

    #[test]
    fn a_text_is_one_safe_line() {
        let tidy = |text: &str| super::tidy(text, 12);
        assert_eq!(tidy("  a \r\n\t b\u{7}c  ").as_deref(), Some("a b c"));
        assert_eq!(
            tidy("\u{202e}gnp.exe\u{2066}\u{200b}\u{feff}").as_deref(),
            Some("gnp.exe")
        );
        assert_eq!(tidy("exactly 12 !").as_deref(), Some("exactly 12 !"));
        assert_eq!(tidy("exactly 12 !!").as_deref(), Some("exactly 12 !…"));
        assert_eq!(tidy("👩\u{200d}💻").as_deref(), Some("👩\u{200d}💻"));
        for empty in ["", " \n", "\u{200b}\u{2028}"] {
            assert_eq!(tidy(empty), None);
        }
    }
}
