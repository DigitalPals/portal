//! The end of a session's recorded output as raw terminal bytes, for the web
//! client's thumbnails and history.
//!
//! Not written to the audit table: the client asks for it again and again while
//! thumbnails are on screen, and a row per request would bury the real events.
use super::*;
use axum::http::{HeaderName, header};
use std::io::{Seek, SeekFrom};
use std::time::UNIX_EPOCH;

const DEFAULT_BYTES: u64 = 256 * 1024;
const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// How far a cut-off start may move to reach a clean one.
const CLEAN_START_BYTES: usize = 4 * 1024;

#[derive(Debug, Deserialize)]
pub(super) struct OutputQuery {
    #[serde(default = "default_bytes")]
    bytes: u64,
}

fn default_bytes() -> u64 {
    DEFAULT_BYTES
}

#[derive(Debug, PartialEq, Eq)]
struct Output {
    etag: String,
    truncated: bool,
    /// `None` when the browser already has this version.
    bytes: Option<Vec<u8>>,
}

pub(super) async fn session_output(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Query(query): Query<OutputQuery>,
) -> Response {
    if let Err(response) = authenticated_user(&state, &headers) {
        return response;
    }
    let read = tokio::task::spawn_blocking(move || {
        read_output(&state.state_dir, session_id, query.bytes, |etag| {
            client::etag_matches(&headers, etag)
        })
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|output| output);
    let output = match read {
        Ok(Some(output)) => output,
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                anyhow!("session {session_id} not found"),
            );
        }
        Err(error) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    // Terminal output may hold secrets, so it stays out of the browser's disk
    // cache. A client that remembers the ETag itself still gets a 304.
    let caching = [
        (header::CACHE_CONTROL, "private, no-store".to_string()),
        (header::ETAG, output.etag),
    ];
    let Some(bytes) = output.bytes else {
        return (StatusCode::NOT_MODIFIED, caching).into_response();
    };
    let content = [
        (header::CONTENT_TYPE, "application/octet-stream"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (
            HeaderName::from_static("x-portal-truncated"),
            if output.truncated { "1" } else { "0" },
        ),
    ];
    (caching, content, bytes).into_response()
}

/// `None` when there is no such session. A session without a log (logging is
/// off, or nothing was printed yet) has empty output.
fn read_output(
    state_dir: &Path,
    session_id: Uuid,
    bytes: u64,
    is_known: impl FnOnce(&str) -> bool,
) -> Result<Option<Output>> {
    if load_session_metadata(state_dir, session_id)?.is_none() {
        return Ok(None);
    }
    let path = logs_dir(state_dir).join(format!("{session_id}.typescript"));
    let mut file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let etag = "\"empty\"".to_string();
            return Ok(Some(Output {
                bytes: (!is_known(&etag)).then(Vec::new),
                truncated: false,
                etag,
            }));
        }
        Err(error) => {
            return Err(error).with_context(|| format!("failed to open {}", path.display()));
        }
    };
    let metadata = file.metadata()?;
    let len = metadata.len();
    let modified = metadata.modified()?.duration_since(UNIX_EPOCH)?;
    let etag = format!("\"{:x}-{len:x}\"", modified.as_nanos());
    let start = len.saturating_sub(bytes.min(MAX_BYTES));
    let truncated = start > 0;
    if is_known(&etag) {
        return Ok(Some(Output {
            etag,
            truncated,
            bytes: None,
        }));
    }
    file.seek(SeekFrom::Start(start))?;
    let mut output = Vec::with_capacity((len - start) as usize);
    // The log can grow while it is read; stop where the ETag was taken.
    file.take(len - start).read_to_end(&mut output)?;
    strip_script_trailer(&mut output);
    if truncated {
        start_cleanly(&mut output);
    } else {
        strip_script_header(&mut output);
    }
    Ok(Some(Output {
        etag,
        truncated,
        bytes: Some(output),
    }))
}

/// `script` ends its log with a newline and a "Script done" line. Lines of the
/// session itself end in CR LF, so this never matches printed text.
fn strip_script_trailer(output: &mut Vec<u8>) {
    let Some(text) = output.strip_suffix(b"\n") else {
        return;
    };
    let line = text
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |newline| newline + 1);
    if text[line..].starts_with(b"Script done on ") && !text.ends_with(b"\r") {
        output.truncate(line.saturating_sub(1));
    }
}

/// Skip the piece of a line, escape sequence or character the cut went through.
fn start_cleanly(output: &mut Vec<u8>) {
    let head = &output[..output.len().min(CLEAN_START_BYTES)];
    let first = |wanted: u8| head.iter().position(|byte| *byte == wanted);
    // Full-screen programs hardly print newlines, but an ESC starts a sequence.
    let start = first(b'\n').map(|newline| newline + 1).or(first(0x1b));
    output.drain(..start.unwrap_or(0));
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    const HEADER: &[u8] = b"Script started on 2026-12-21 20:00:00+00:00 [COMMAND=\"ssh host\"]\n";
    const TRAILER: &[u8] =
        b"\nScript done on 2026-12-21 20:01:00+00:00 [COMMAND_EXIT_CODE=\"0\"]\n";

    struct Fixture {
        state: AppState,
        id: Uuid,
    }

    impl Fixture {
        fn new(log: Option<&[u8]>) -> Self {
            let state = test_state();
            let id = Uuid::new_v4();
            ensure_session_dirs(&state.state_dir).unwrap();
            let metadata = json!({
                "schema_version": 2, "session_id": id, "session_name": "test",
                "target_host": "host", "target_port": 22, "target_user": "user",
                "created_at": Utc::now(), "updated_at": Utc::now(), "ended_at": null,
            });
            fs::write(
                sessions_dir(&state.state_dir).join(format!("{id}.json")),
                metadata.to_string(),
            )
            .unwrap();
            if let Some(log) = log {
                fs::write(
                    logs_dir(&state.state_dir).join(format!("{id}.typescript")),
                    log,
                )
                .unwrap();
            }
            Self { state, id }
        }

        fn read(&self, bytes: u64) -> (Vec<u8>, bool) {
            let output = read_output(&self.state.state_dir, self.id, bytes, |_| false)
                .unwrap()
                .unwrap();
            (output.bytes.unwrap(), output.truncated)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.state.state_dir);
        }
    }

    fn log(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    #[test]
    fn a_whole_log_loses_only_the_recorder_lines() {
        let printed = b"motd\r\n\x1b[1m$\x1b[0m echo caf\xc3\xa9\r\n".as_slice();
        for (recorded, expected) in [
            (log(&[HEADER, printed, TRAILER]), printed),
            (log(&[HEADER, printed]), printed),
            (log(&[HEADER, TRAILER]), b""),
            (log(&[HEADER]), b""),
            (log(&[printed]), printed),
            (
                b"Script done on paper\r\n".to_vec(),
                b"Script done on paper\r\n",
            ),
            (Vec::new(), b""),
        ] {
            let fixture = Fixture::new(Some(&recorded));
            assert_eq!(fixture.read(DEFAULT_BYTES), (expected.to_vec(), false));
        }
    }

    #[test]
    fn a_cut_log_starts_on_a_new_line() {
        let fixture = Fixture::new(Some(&log(&[
            HEADER,
            b"first line\r\n\x1b[31mred\x1b[0m line\r\nlast",
            TRAILER,
        ])));
        let tail = (b"red\x1b[0m line\r\nlast".len() + TRAILER.len()) as u64;
        // The cut is inside the colour sequence.
        assert_eq!(fixture.read(tail + 2), (b"last".to_vec(), true));
        assert_eq!(fixture.read(0), (Vec::new(), true));
    }

    #[test]
    fn a_cut_log_without_newlines_starts_at_an_escape_sequence() {
        let fixture = Fixture::new(Some(b"first\r\nabc;5H\x1b[2Jscreen"));
        assert_eq!(fixture.read(14), (b"\x1b[2Jscreen".to_vec(), true));
        // Nothing to hold on to nearby: better the raw bytes than nothing.
        let mut long = vec![b'x'; 10_000];
        long.push(b'\n');
        let fixture = Fixture::new(Some(&long));
        assert_eq!(fixture.read(9_000).0.len(), 9_000);
    }

    #[test]
    fn requests_are_capped_at_two_mebibytes() {
        let fixture = Fixture::new(Some(&vec![b'x'; MAX_BYTES as usize + 10]));
        let (output, truncated) = fixture.read(u64::MAX);
        assert_eq!((output.len() as u64, truncated), (MAX_BYTES, true));
    }

    async fn get(fixture: &Fixture, headers: HeaderMap, id: Uuid) -> Response {
        let query = Query(OutputQuery {
            bytes: DEFAULT_BYTES,
        });
        session_output(State(fixture.state.clone()), headers, AxumPath(id), query).await
    }

    #[tokio::test]
    async fn the_endpoint_needs_a_user_and_answers_304_until_the_log_grows() {
        let fixture = Fixture::new(Some(b"hello"));
        let user = Uuid::new_v4();
        let token = {
            let db = fixture.state.db.lock().unwrap();
            insert_user(&db, user, "owner", "").unwrap();
            issue_tokens(&db, &user.to_string(), DESKTOP_CLIENT_ID).unwrap()
        };
        let mut headers = HeaderMap::new();
        let anonymous = get(&fixture, headers.clone(), fixture.id).await;
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
        let bearer = format!("Bearer {}", token.access_token);
        headers.insert(header::AUTHORIZATION, bearer.parse().unwrap());
        let unknown = get(&fixture, headers.clone(), Uuid::new_v4()).await;
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

        let first = get(&fixture, headers.clone(), fixture.id).await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(first.headers()["content-type"], "application/octet-stream");
        assert_eq!(first.headers()["x-portal-truncated"], "0");
        assert_eq!(first.headers()["cache-control"], "private, no-store");
        headers.insert(header::IF_NONE_MATCH, first.headers()["etag"].clone());
        let same = get(&fixture, headers.clone(), fixture.id).await;
        assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(same.headers()["etag"], first.headers()["etag"]);

        let path = logs_dir(&fixture.state.state_dir).join(format!("{}.typescript", fixture.id));
        fs::write(path, b"hello again").unwrap();
        let grown = get(&fixture, headers.clone(), fixture.id).await;
        assert_eq!(grown.status(), StatusCode::OK);
        let body = axum::body::to_bytes(grown.into_body(), 1 << 20).await;
        assert_eq!(body.unwrap(), b"hello again".as_slice());

        let silent = Fixture::new(None);
        assert_eq!(silent.read(DEFAULT_BYTES), (Vec::new(), false));
    }
}
