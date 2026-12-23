use std::collections::HashMap;
use std::convert::Infallible;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::future::IntoFuture;
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use axum::Router;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Json, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures_util::{SinkExt, StreamExt as FuturesStreamExt};
use portable_pty::{PtySize, native_pty_system};
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::process::Command as TokioCommand;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::timeout;
use tokio_stream::once;
use tokio_stream::wrappers::BroadcastStream;
use tower_http::trace::TraceLayer;
use url::{Host, Url};
use uuid::Uuid;

mod account;
mod activity;
mod alerts;
mod browser;
mod client;
mod clock;
mod connection;
mod cut_over;
mod facts;
mod files;
mod install_key;
mod known_hosts;
mod lock;
mod login;
mod names;
mod output;
mod owner;
mod pacing;
mod sftp;
mod vault_passkeys;
use crate::runtime::{Identity, Process};
use connection::HostConnection;
use known_hosts::{HostKey, KnownKeys};
use login::{Login, authenticated_login, authenticated_user};
pub use owner::{SetupMode, owner_setup_cli};

const DATABASE: &str = "portal.db";
const OLD_DATABASE: &str = "hub.db";
const OLD_STATE_DIR: &str = "/var/lib/portal-hub";
const SYNC_SERVICES: [&str; 3] = ["hosts", "snippets", "vault"];
const MAX_SESSION_DISPLAY_NAME_CHARS: usize = 80;
const MAX_WEB_SESSION_PREVIEW_BYTES: u64 = 64 * 1024;
const WEB_TERMINAL_OUTPUT_COALESCE_DELAY: Duration = Duration::from_millis(4);
const WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES: usize = 64 * 1024;
const WEB_TERMINAL_UPLOAD_MAX_BYTES: usize = 48 * 1024 * 1024;
/// An upload is one message, and some browsers send it as one frame: the file in
/// base64 with a little JSON around it.
const WEB_TERMINAL_MESSAGE_MAX_BYTES: usize =
    WEB_TERMINAL_UPLOAD_MAX_BYTES.div_ceil(3) * 4 + 64 * 1024;
/// Clients send the start request as soon as the socket is open.
/// The web client reads the history of a session first and gives up after 20 seconds.
const WEB_TERMINAL_START_TIMEOUT: Duration = Duration::from_secs(25);
const WEB_TERMINAL_UPLOAD_TIMEOUT: Duration = Duration::from_secs(45);
/// Between the last output of the program that is attached to a session and its end.
const CLIENT_EXIT_TIMEOUT: Duration = Duration::from_secs(5);
const WEB_TERMINAL_OS_DETECTION_TIMEOUT: Duration = Duration::from_secs(10);
/// How often what stays open looks whether the server stops.
const STOP_INTERVAL: Duration = Duration::from_millis(250);
/// How long work that follows the sign-in to a host waits for it. Somebody may have to
/// look up a password first.
const SIGN_IN_PATIENCE: Duration = Duration::from_secs(5 * 60);
/// A target decides what it sends back, so only this much is read.
const TARGET_OUTPUT_MAX_BYTES: u64 = 64 * 1024;
const OS_RELEASE_MARKER: &str = "__PORTAL_OS_RELEASE__\n";
const HOST_KEY_SCAN_TIMEOUT_SECS: &str = "5";
const HOST_KEY_RESPONSE_TIMEOUT: Duration = Duration::from_secs(60);
/// The host key types `ssh-keyscan` can ask for, best first.
const HOST_KEY_TYPES: [&str; 7] = [
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "ssh-rsa",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
];

const PORTAL_ASCII_LOGO: &str = r#"                                  .             oooo
                                .o8             `888
oo.ooooo.   .ooooo.  oooo d8b .o888oo  .oooo.    888
 888' `88b d88' `88b `888""8P   888   `P  )88b   888
 888   888 888   888  888       888    .oP"888   888
 888   888 888   888  888       888 . d8(  888   888
 888bod8P' `Y8bod8P' d888b      "888" `Y888""8o o888o
 888
o888o"#;

#[derive(Clone)]
struct AppState {
    db: Arc<Mutex<Connection>>,
    state_dir: PathBuf,
    public_url: String,
    live: broadcast::Sender<LiveEvent>,
    flows: Arc<Mutex<owner::Flows>>,
    /// What the programs in the terminals are doing.
    activity: Arc<activity::Board>,
    /// Downloads that were asked for and not fetched yet.
    downloads: Arc<files::Tickets>,
    /// Signalled when a login has ended or locked, see [`login`].
    logins_ended: watch::Sender<()>,
    stopping: Arc<AtomicBool>,
}

#[derive(Debug, Serialize)]
struct MeResponse {
    id: String,
    username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SyncServiceState {
    revision: String,
    payload: Value,
    tombstones: Value,
}

#[derive(Debug, Clone)]
struct SyncRevisionEvent {
    user_id: String,
    services: HashMap<String, String>,
}

/// What open browsers hear at once, on the stream of `/api/sync/v2/events`.
#[derive(Debug, Clone)]
enum LiveEvent {
    /// Synced data was saved.
    Sync(SyncRevisionEvent),
    /// A session started, ended, or its program does something else now. Browsers
    /// read the list again.
    Sessions,
    /// The server learned something about a host, see [`facts`].
    Facts,
}

#[derive(Debug, Deserialize)]
struct SyncV2PutRequest {
    services: HashMap<String, SyncV2ServicePut>,
}

#[derive(Debug, Deserialize)]
struct SyncV2ServicePut {
    expected_revision: String,
    payload: Value,
    #[serde(default = "default_tombstones")]
    tombstones: Value,
}

#[derive(Debug, Deserialize)]
struct SessionsQuery {
    #[serde(default)]
    active: bool,
    #[serde(default)]
    include_preview: bool,
    #[serde(default = "default_preview_bytes")]
    preview_bytes: u64,
}

#[derive(Debug, Deserialize)]
struct WebTerminalStart {
    session_id: Uuid,
    target_host: String,
    target_port: u16,
    target_user: String,
    cols: u16,
    rows: u16,
    #[serde(default)]
    replay_bytes: Option<u64>,
    #[serde(default)]
    private_key: Option<String>,
    #[serde(default)]
    detect_os: bool,
    /// The client acknowledges the output it has processed.
    #[serde(default)]
    flow_control: bool,
    /// Fail when the session has ended instead of starting a new one in its place.
    #[serde(default)]
    attach_only: bool,
}

impl WebTerminalStart {
    /// The key as a file, for as long as an `ssh` signs in with it.
    fn identity(&self, state_dir: &Path) -> Result<Option<Identity>> {
        self.private_key
            .as_deref()
            .map(|key| Identity::write(state_dir, self.session_id, key))
            .transpose()
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WebTerminalControl {
    Resize {
        cols: u16,
        rows: u16,
    },
    HostKeyResponse {
        accepted: bool,
    },
    UploadFile {
        request_id: Uuid,
        filename: String,
        contents_base64: String,
    },
    Ack {
        bytes: u64,
    },
    /// Page scripts cannot send a WebSocket ping.
    Ping,
    /// Let the host accept a key of the vault from now on.
    InstallKey {
        request_id: Uuid,
        public_key: String,
    },
    /// Whether the owner is looking at this terminal. Then nothing has to alert them.
    Watching {
        visible: bool,
    },
}

#[derive(Debug, Serialize)]
struct WebTerminalHostKeyVerification {
    #[serde(rename = "type")]
    message_type: &'static str,
    host: String,
    port: u16,
    fingerprint: String,
    key_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_fingerprint: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct TargetOsDetection {
    uname: String,
    /// What the machine calls itself.
    node: Option<String>,
    os_release: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionMetadata {
    schema_version: u16,
    session_id: Uuid,
    session_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    target_host: String,
    target_port: u16,
    target_user: String,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    ended_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    process_group_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    process_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_generation: Option<String>,
}

#[derive(Debug, Serialize)]
struct ListedSession {
    #[serde(flatten)]
    metadata: SessionMetadata,
    active: bool,
    last_output_at: Option<DateTime<Utc>>,
    /// Only for a running session whose program said something about itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    activity: Option<activity::Activity>,
    preview_base64: Option<String>,
    preview_truncated: bool,
}

pub fn run(state_dir: PathBuf, bind: String, public_url: Option<String>) -> Result<()> {
    let rt = tokio::runtime::Runtime::new().context("failed to start Tokio runtime")?;
    rt.block_on(run_async(state_dir, bind, public_url))
}

async fn run_async(state_dir: PathBuf, bind: String, public_url: Option<String>) -> Result<()> {
    let _service_lock = crate::runtime::service_lock(&state_dir)?;
    let sessions = super::State::new(state_dir.clone());
    // With a keeper the sessions outlive this server: neither its start nor its end is theirs.
    let kept = crate::keeper::required();
    sessions.reconcile_sessions()?;
    crate::runtime::clear_identities(&state_dir, kept)?;
    let db = open_db(&state_dir)?;

    let bind_addr: SocketAddr = bind
        .parse()
        .with_context(|| format!("invalid bind address: {bind}"))?;
    let public_url = match public_url {
        Some(public_url) => canonicalize_public_url(&public_url)?,
        None => {
            if bind_addr.ip().is_loopback() {
                format!("http://portal.localhost:{}", bind_addr.port())
            } else {
                format!("http://{bind_addr}")
            }
        }
    };
    let (live, _) = broadcast::channel(256);
    let state = AppState {
        db: Arc::new(Mutex::new(db)),
        state_dir,
        public_url,
        live,
        flows: Arc::new(Mutex::new(owner::Flows::default())),
        activity: Arc::default(),
        downloads: Arc::default(),
        logins_ended: watch::Sender::new(()),
        stopping: Arc::new(AtomicBool::new(false)),
    };

    activity::start(&state);
    let app = Router::new()
        .merge(client::routes())
        .merge(browser::routes())
        .merge(account::routes())
        .merge(alerts::routes())
        .merge(facts::routes())
        .merge(files::routes())
        .merge(vault_passkeys::routes())
        .route("/setup", get(owner::setup_page))
        .route("/webauthn/setup/info", post(setup_info))
        .route("/webauthn/setup/start", post(setup_start))
        .route("/webauthn/setup/finish", post(setup_finish))
        .route("/api/info", get(api_info))
        .route("/api/me", get(api_me))
        .route("/api/sessions", get(api_sessions))
        .route(
            "/api/sessions/:id",
            delete(api_session_delete).patch(api_session_update),
        )
        .route("/api/sessions/:id/output", get(output::session_output))
        .route("/api/sessions/terminal", get(api_session_terminal))
        .route("/api/sync/v2", get(api_sync_v2_get).put(api_sync_v2_put))
        .route("/api/sync/v2/events", get(api_sync_v2_events))
        .layer(TraceLayer::new_for_http())
        .with_state(state.clone());

    // Before the server says that it listens, so a stop right after that is clean.
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .with_context(|| format!("failed to bind {bind_addr}"))?;
    eprintln!("Portal listening on {bind_addr}");
    thread::spawn({
        let state_dir = state.state_dir.clone();
        move || crate::keeper::report(&state_dir)
    });
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let server = axum::serve(listener, app)
        .tcp_nodelay(true)
        .with_graceful_shutdown(async {
            let _ = stop_rx.await;
        })
        .into_future();
    tokio::pin!(server);
    let mut prune_tick = tokio::time::interval(Duration::from_secs(3600));
    let mut server_done = false;
    loop {
        tokio::select! {
            result = &mut server => { result?; server_done = true; break; }
            _ = terminate.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
            _ = prune_tick.tick() => {
                if let Err(error) = sessions.reconcile_sessions().and_then(|()| super::prune_sessions(
                    &sessions, super::DEFAULT_PRUNE_ENDED_OLDER_THAN_DAYS,
                    super::configured_max_log_bytes(), false)) {
                    eprintln!("Portal scheduled pruning failed: {error}");
                }
            }
        }
    }
    state.stopping.store(true, Ordering::SeqCst);
    let _ = stop_tx.send(());
    // Bound draining so SSE/websocket clients cannot keep a container alive.
    if !server_done {
        let _ = timeout(Duration::from_secs(5), &mut server).await;
    }
    if !kept {
        for metadata in sessions.load_sessions()? {
            if metadata.ended_at.is_none()
                && let Err(error) = delete_session(&state.state_dir, metadata.session_id)
            {
                eprintln!("Portal session shutdown failed: {error}");
            }
        }
    }
    crate::runtime::clear_identities(&state.state_dir, kept)?;
    Ok(())
}

/// Returns soon after the server was told to stop.
async fn stopping(state: &AppState) {
    while !state.stopping.load(Ordering::SeqCst) {
        tokio::time::sleep(STOP_INTERVAL).await;
    }
}

fn open_db(state_dir: &Path) -> Result<Connection> {
    crate::runtime::private_dir(state_dir)?;
    let path = state_dir.join(DATABASE);
    adopt_old_database(state_dir, &path)?;
    // Reject symlinks before SQLite opens the owner credentials database.
    if fs::symlink_metadata(&path).is_ok_and(|meta| !meta.is_file()) {
        bail!("invalid database file");
    }
    let db = Connection::open(&path).context("failed to open Portal database")?;
    db.busy_timeout(Duration::from_secs(15))?;
    init_db(&db)?;
    Ok(db)
}

/// Take over what Portal kept while it was called Portal Hub.
fn adopt_old_database(state_dir: &Path, path: &Path) -> Result<()> {
    if fs::symlink_metadata(path).is_ok() {
        return Ok(());
    }
    if state_dir == Path::new(super::DEFAULT_STATE_DIR) && Path::new(OLD_STATE_DIR).exists() {
        bail!(
            "{OLD_STATE_DIR} holds the data of Portal Hub, as Portal was called before. \
             Move it to {}, as docs/manual-install.md describes",
            super::DEFAULT_STATE_DIR
        );
    }
    let old = state_dir.join(OLD_DATABASE);
    if !fs::symlink_metadata(&old).is_ok_and(|meta| meta.is_file()) {
        return Ok(());
    }
    // A crash can leave a journal next to it, under its old name. Reading applies that.
    let db = Connection::open(&old).context("failed to open the old Portal Hub database")?;
    db.busy_timeout(Duration::from_secs(15))?;
    db.query_row("SELECT COUNT(*) FROM sqlite_master", [], |_| Ok(()))?;
    db.close().map_err(|(_, error)| error)?;
    fs::rename(&old, path).context("failed to rename the old Portal Hub database")
}

pub fn bootstrap_status_cli(state_dir: &Path, _json: bool) -> Result<()> {
    local_bootstrap_only()?;
    println!(
        "{}",
        json!({"owner_exists": owner_exists(state_dir)?, "owner_ready": owner_ready(state_dir)?})
    );
    Ok(())
}

fn read_only_db(state_dir: &Path) -> Result<Option<Connection>> {
    if !state_dir.join(DATABASE).exists() {
        return Ok(None);
    }
    let db = Connection::open_with_flags(
        state_dir.join(DATABASE),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    db.busy_timeout(Duration::from_secs(15))?;
    Ok(Some(db))
}

pub(super) fn owner_exists(state_dir: &Path) -> Result<bool> {
    let Some(db) = read_only_db(state_dir)? else {
        return Ok(false);
    };
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM users)", [], |row| row.get(0))?)
}

/// The owner exists and has a passkey, so sign-in works.
pub(super) fn owner_ready(state_dir: &Path) -> Result<bool> {
    let Some(db) = read_only_db(state_dir)? else {
        return Ok(false);
    };
    let has_passkeys: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'passkeys')",
        [],
        |row| row.get(0),
    )?;
    Ok(has_passkeys && owner::owner_ready(&db))
}

fn local_bootstrap_only() -> Result<()> {
    if std::env::var_os("SSH_ORIGINAL_COMMAND").is_some() {
        bail!("owner setup is only available to the local service administrator");
    }
    Ok(())
}

fn init_db(db: &Connection) -> Result<()> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS web_sessions (
            token_hash TEXT PRIMARY KEY,
            key_hash TEXT NOT NULL,
            user_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            user_agent TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_services (
            user_id TEXT NOT NULL,
            service TEXT NOT NULL,
            revision TEXT NOT NULL,
            payload TEXT NOT NULL,
            tombstones TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(user_id, service)
        );
        CREATE TABLE IF NOT EXISTS audit_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            event TEXT NOT NULL,
            user_id TEXT,
            detail TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS passkeys (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            passkey TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_used_at TEXT
        );
        CREATE TABLE IF NOT EXISTS vault_passkeys (
            user_id TEXT NOT NULL,
            credential_id TEXT NOT NULL,
            secret_id TEXT NOT NULL,
            sealed_secret TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, credential_id)
        );
        CREATE TABLE IF NOT EXISTS owner_setup_tokens (
            token_hash TEXT PRIMARY KEY,
            mode TEXT NOT NULL,
            username TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
        "#,
    )?;
    tx.execute_batch(facts::TABLE)?;
    tx.execute_batch(alerts::TABLES)?;
    ensure_password_hash_column(&tx)?;
    account::upgrade(&tx)?;
    cut_over::from_portal_hub(&tx)?;
    tx.commit()?;
    Ok(())
}

async fn setup_info(
    State(state): State<AppState>,
    Json(request): Json<owner::SetupTokenRequest>,
) -> Response {
    match owner::setup_info(&state, &request.token) {
        Ok(info) => Json(info).into_response(),
        Err(error) => json_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn setup_start(
    State(state): State<AppState>,
    Json(request): Json<owner::SetupTokenRequest>,
) -> Response {
    match owner::setup_start(&state, &request.token) {
        Ok(start) => Json(start).into_response(),
        Err(error) => json_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn setup_finish(
    State(state): State<AppState>,
    Json(request): Json<owner::SetupFinishRequest>,
) -> Response {
    match owner::setup_finish(&state, request) {
        Ok(finished) => Json(finished).into_response(),
        Err(error) => json_error(StatusCode::BAD_REQUEST, error),
    }
}

async fn api_me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match authenticated_user(&state, &headers) {
        Ok((id, username)) => Json(MeResponse { id, username }).into_response(),
        Err(response) => response,
    }
}

async fn api_info(State(state): State<AppState>) -> Response {
    let state_dir = state.state_dir.clone();
    let terminals = tokio::task::spawn_blocking(move || {
        !crate::keeper::required() || crate::keeper::Keeper::reach(&state_dir).is_ok()
    });
    Json(json!({
        "api_version": 2,
        "version": env!("CARGO_PKG_VERSION"),
        "public_url": state.public_url,
        "capabilities": {
            "sync_v2": true,
            "sync_events": true,
            "session_titles": true,
            "key_vault": true,
            "terminals": terminals.await.unwrap_or(false),
            "web_client": client::available()
        },
    }))
    .into_response()
}

async fn api_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SessionsQuery>,
) -> Response {
    if let Err(response) = authenticated_user(&state, &headers) {
        return response;
    }
    match listed_sessions(&state.state_dir, query, &state.activity) {
        // The web client polls this list; an audit row per poll would bury the rest.
        Ok(sessions) => Json(json!({
            "api_version": 2,
            "generated_at": Utc::now(),
            "sessions": sessions,
        }))
        .into_response(),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn api_session_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };

    let state_dir = state.state_dir.clone();
    let deleted = tokio::task::spawn_blocking(move || delete_session(&state_dir, session_id))
        .await
        .map_err(anyhow::Error::from)
        .and_then(|deleted| deleted);
    match deleted {
        Ok(killed) => {
            audit(
                &state,
                "session_delete",
                &user_id,
                json!({"session_id": session_id, "process_signaled": killed}),
            );
            let _ = state.live.send(LiveEvent::Sessions);
            Json(json!({
                "api_version": 2,
                "session_id": session_id,
                "deleted": true,
                "process_signaled": killed,
            }))
            .into_response()
        }
        Err(error) if error.to_string().contains("not found") => {
            json_error(StatusCode::NOT_FOUND, error)
        }
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

#[derive(Debug, Deserialize)]
struct SessionUpdateRequest {
    display_name: Value,
}

async fn api_session_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Json(request): Json<SessionUpdateRequest>,
) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };

    let display_name = match validate_session_display_name(request.display_name) {
        Ok(display_name) => display_name,
        Err(error) => return json_error(StatusCode::BAD_REQUEST, error),
    };

    match update_session_display_name(&state.state_dir, session_id, display_name) {
        Ok(metadata) => {
            audit(
                &state,
                "session_update",
                &user_id,
                json!({
                    "session_id": session_id,
                    "display_name": metadata.display_name,
                }),
            );
            let _ = state.live.send(LiveEvent::Sessions);
            Json(json!({
                "api_version": 2,
                "session_id": session_id,
                "display_name": metadata.display_name,
                "updated_at": metadata.updated_at,
            }))
            .into_response()
        }
        Err(error) if error.to_string().contains("not found") => {
            json_error(StatusCode::NOT_FOUND, error)
        }
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn api_session_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let login = match authenticated_login(&state, &headers) {
        Ok(login) => login,
        Err(response) => return response,
    };

    ws.protocols([browser::SUBPROTOCOL])
        .max_message_size(WEB_TERMINAL_MESSAGE_MAX_BYTES)
        .max_frame_size(WEB_TERMINAL_MESSAGE_MAX_BYTES)
        .on_upgrade(move |socket| handle_terminal_socket(state, login, socket))
        .into_response()
}

type TerminalSender = futures_util::stream::SplitSink<WebSocket, WsMessage>;
type TerminalReceiver = futures_util::stream::SplitStream<WebSocket>;

async fn handle_terminal_socket(state: AppState, login: Login, socket: WebSocket) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let Ok(start_message) = timeout(WEB_TERMINAL_START_TIMEOUT, ws_rx.next()).await else {
        return;
    };
    tokio::select! {
        // The login goes first: it may have ended while the socket was waiting, and
        // then nothing starts. When it ends later the connection just drops, like in
        // a shutdown. Clients try to connect again then and hear that they are signed
        // out; the session itself goes on.
        biased;
        () = login.over(&state) => {}
        () = run_terminal(&state, &login.user_id, start_message, &mut ws_tx, &mut ws_rx) => {}
    }
}

async fn send_terminal_error(ws_tx: &mut TerminalSender, message: impl std::fmt::Display) {
    let error = json!({"type": "error", "message": message.to_string()});
    let _ = ws_tx.send(WsMessage::Text(error.to_string())).await;
}

async fn run_terminal(
    state: &AppState,
    user_id: &str,
    start_message: Option<Result<WsMessage, axum::Error>>,
    ws_tx: &mut TerminalSender,
    ws_rx: &mut TerminalReceiver,
) {
    let Some(Ok(WsMessage::Text(start_message))) = start_message else {
        return send_terminal_error(ws_tx, "missing terminal start request").await;
    };
    let mut start: WebTerminalStart = match serde_json::from_str(&start_message) {
        Ok(start) => start,
        Err(error) => {
            let message = format!("invalid terminal start request: {error}");
            return send_terminal_error(ws_tx, message).await;
        }
    };

    if let Err(error) = check_terminal_target(state, &mut start, ws_tx, ws_rx).await {
        return send_terminal_error(ws_tx, error).await;
    }

    let start = Arc::new(start);
    let spawned = tokio::task::spawn_blocking({
        let (state, start) = (state.clone(), start.clone());
        move || spawn_terminal_pty(&state, &start)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|terminal| terminal);
    let mut terminal = match spawned {
        Ok(terminal) => terminal,
        Err(error) => {
            eprintln!("Portal terminal spawn failed: {error:#}");
            return send_terminal_error(ws_tx, error).await;
        }
    };

    let _ = ws_tx
        .send(WsMessage::Text(
            json!({"type": "started", "session_id": start.session_id}).to_string(),
        ))
        .await;
    let _ = state.live.send(LiveEvent::Sessions);
    let about = facts::About::new(user_id, &start);
    if terminal.is_new {
        facts::connected(state, &about);
    }

    // Answers to requests that take a while, such as uploads.
    let (reply_tx, mut reply_rx) = mpsc::channel::<Value>(8);
    if start.detect_os {
        let (state, about) = (state.clone(), about.clone());
        let target = terminal.connection.clone();
        tokio::spawn(async move {
            match detect_target_os(&target).await {
                Ok(found) => facts::system(&state, &about, &found),
                Err(error) => eprintln!("Portal target OS detection failed: {error:#}"),
            }
        });
    }

    let looker = activity::Looker::new(state.activity.clone(), start.session_id);
    let mut pacer = pacing::OutputPacer::new(start.flow_control);
    let connection = terminal.connection.clone();
    let accepted = connection.accepted();
    let stopping = stopping(state);
    tokio::pin!(accepted, stopping);
    loop {
        tokio::select! {
            () = &mut stopping => break,
            () = &mut accepted, if terminal.identity.is_some() => terminal.identity = None,
            output = terminal.output_rx.recv(), if !pacer.paused() => {
                let Some(output) = output else {
                    let over = timeout(CLIENT_EXIT_TIMEOUT, terminal.child_exit_rx.recv()).await;
                    say_closed(ws_tx, over.ok().flatten()).await;
                    break;
                };
                let output = pacer.frame(&mut terminal.output_rx, output).await;
                let bytes = output.len();
                if ws_tx.send(WsMessage::Binary(output)).await.is_err() {
                    break;
                }
                pacer.sent(bytes);
            }
            () = terminal.input.write_waiting(), if terminal.input.is_waiting() => {}
            over = terminal.child_exit_rx.recv() => {
                pacing::send_remaining_output(&mut terminal.output_rx, ws_tx).await;
                say_closed(ws_tx, over).await;
                break;
            }
            Some(reply) = reply_rx.recv() => {
                if ws_tx
                    .send(WsMessage::Text(reply.to_string()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            message = ws_rx.next() => {
                let Some(message) = message else {
                    break;
                };
                match message {
                    Ok(WsMessage::Binary(data)) => {
                        looker.typed(&data);
                        if !terminal.input.send(&data) {
                            let message = "the program in the terminal does not read its input";
                            send_terminal_error(ws_tx, message).await;
                            break;
                        }
                    }
                    Ok(WsMessage::Text(text)) => {
                        match serde_json::from_str::<WebTerminalControl>(&text) {
                            Ok(WebTerminalControl::Resize { cols, rows }) => {
                                let _ = terminal.master.resize(PtySize {
                                    rows,
                                    cols,
                                    pixel_width: 0,
                                    pixel_height: 0,
                                });
                            }
                            Ok(WebTerminalControl::UploadFile {
                                request_id,
                                filename,
                                contents_base64,
                            }) => {
                                let target = terminal.connection.clone();
                                let (state_dir, start) = (state.state_dir.clone(), start.clone());
                                let reply_tx = reply_tx.clone();
                                tokio::spawn(async move {
                                    let upload = upload_file_to_target(
                                        &state_dir,
                                        &start,
                                        target,
                                        filename,
                                        contents_base64,
                                    );
                                    let mut reply = json!({
                                        "type": "upload_file_result",
                                        "request_id": request_id,
                                    });
                                    match upload.await {
                                        Ok(path) => reply["path"] = path.into(),
                                        Err(error) => reply["error"] = error.to_string().into(),
                                    }
                                    let _ = reply_tx.send(reply).await;
                                });
                            }
                            Ok(WebTerminalControl::Ack { bytes }) => pacer.acknowledge(bytes),
                            Ok(WebTerminalControl::Ping) => {
                                let _ = ws_tx
                                    .send(WsMessage::Text(json!({"type": "pong"}).to_string()))
                                    .await;
                            }
                            Ok(WebTerminalControl::InstallKey {
                                request_id,
                                public_key,
                            }) => {
                                tokio::spawn(install_key::answer(
                                    state.clone(),
                                    user_id.to_string(),
                                    terminal.connection.clone(),
                                    request_id,
                                    public_key,
                                    reply_tx.clone(),
                                ));
                            }
                            Ok(WebTerminalControl::Watching { visible }) => {
                                looker.set(visible);
                            }
                            Ok(WebTerminalControl::HostKeyResponse { .. }) | Err(_) => {}
                        }
                    }
                    Ok(WsMessage::Close(_)) => break,
                    Ok(WsMessage::Ping(data)) => {
                        let _ = ws_tx.send(WsMessage::Pong(data)).await;
                    }
                    Ok(WsMessage::Pong(_)) => {}
                    Err(_) => break,
                }
            }
        }
    }
}

/// Only when the session is over. When just this look at it ended, for example because the server
/// is being stopped, the connection drops without a word. Then clients connect again.
async fn say_closed(ws_tx: &mut TerminalSender, over: Option<bool>) {
    if over == Some(true) {
        let closed = json!({"type": "closed"}).to_string();
        let _ = ws_tx.send(WsMessage::Text(closed)).await;
        let _ = ws_tx.send(WsMessage::Close(None)).await;
    }
}

async fn coalesce_terminal_output(
    output_rx: &mut mpsc::Receiver<Vec<u8>>,
    mut output: Vec<u8>,
) -> Vec<u8> {
    drain_ready_terminal_output(output_rx, &mut output);
    if output.len() >= WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES {
        return output;
    }

    let delay = tokio::time::sleep(WEB_TERMINAL_OUTPUT_COALESCE_DELAY);
    tokio::pin!(delay);

    loop {
        tokio::select! {
            _ = &mut delay => break,
            next = output_rx.recv() => {
                let Some(next) = next else {
                    break;
                };
                output.extend_from_slice(&next);
                if output.len() >= WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES {
                    break;
                }
            }
        }
    }

    output
}

async fn upload_file_to_target(
    state_dir: &Path,
    start: &WebTerminalStart,
    target: HostConnection,
    filename: String,
    contents_base64: String,
) -> Result<String> {
    validate_upload_filename(&filename)?;
    let contents = BASE64_STANDARD
        .decode(contents_base64.as_bytes())
        .context("upload payload is not valid base64")?;
    if contents.is_empty() {
        bail!("upload payload is empty");
    }
    if contents.len() > WEB_TERMINAL_UPLOAD_MAX_BYTES {
        bail!("upload payload is too large");
    }

    let over_session = target.ssh_over_session();
    let mut output = save_on_target(over_session, &target, &filename, &contents).await?;
    // From ssh itself. Some hosts take one command per connection, which the terminal is. There the
    // image signs in for itself, with the key that the browser sent when it opened this terminal.
    if output.status.code() == Some(255) {
        let key = start.identity(state_dir)?;
        let again = target_sign_in_command(&target, key.as_ref().map(Identity::path));
        output = save_on_target(again, &target, &filename, &contents).await?;
    }
    if !output.status.success() {
        bail!(
            "target upload failed: {}",
            command_output_message(&output.stderr)
        );
    }

    let stdout =
        String::from_utf8(output.stdout).context("target upload returned non-UTF-8 output")?;
    let path = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .ok_or_else(|| anyhow!("target upload did not return a remote path"))?;
    if !path.starts_with('/') {
        bail!("target upload returned a non-absolute path: {path}");
    }

    Ok(path.to_string())
}

/// Runs the command that saves an image, and gives it the contents. The answer can also say that it
/// did not work.
async fn save_on_target(
    mut ssh: TokioCommand,
    target: &HostConnection,
    filename: &str,
    contents: &[u8],
) -> Result<std::process::Output> {
    let mut child = ssh
        .arg("--")
        .arg(&target.target_host)
        .arg(remote_upload_shell_command(filename))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("failed to start target upload SSH command")?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("failed to open target upload stdin"))?;

    let stream_result = {
        use tokio::io::AsyncWriteExt;
        timeout(WEB_TERMINAL_UPLOAD_TIMEOUT, async {
            stdin
                .write_all(contents)
                .await
                .context("failed to stream upload payload to target")?;
            stdin
                .shutdown()
                .await
                .context("failed to close target upload stdin")?;
            Ok::<(), anyhow::Error>(())
        })
        .await
        .context("target upload timed out while streaming payload")?
    };
    drop(stdin);
    let output = wait_for_target_upload(child).await?;
    match stream_result {
        // A command that did not read all of it says why.
        Err(error) if output.status.success() => Err(error),
        _ => Ok(output),
    }
}

async fn wait_for_target_upload(child: tokio::process::Child) -> Result<std::process::Output> {
    timeout(WEB_TERMINAL_UPLOAD_TIMEOUT, limited_output(child))
        .await
        .context("target upload timed out")?
        .context("failed to wait for target upload command")
}

/// Like `wait_with_output`, but a target cannot fill the server's memory. The command
/// needs `kill_on_drop`, which stops it when there is too much.
async fn limited_output(mut child: tokio::process::Child) -> Result<std::process::Output> {
    use tokio::io::{AsyncRead, AsyncReadExt};
    async fn read(pipe: Option<impl AsyncRead + Unpin>) -> Result<Vec<u8>> {
        let mut output = Vec::new();
        if let Some(pipe) = pipe {
            let mut pipe = pipe.take(TARGET_OUTPUT_MAX_BYTES + 1);
            pipe.read_to_end(&mut output).await?;
        }
        if output.len() as u64 > TARGET_OUTPUT_MAX_BYTES {
            bail!("the target sent too much output");
        }
        Ok(output)
    }
    let (stdout, stderr) = tokio::try_join!(read(child.stdout.take()), read(child.stderr.take()))?;
    Ok(std::process::Output {
        status: child.wait().await?,
        stdout,
        stderr,
    })
}

/// Signs in to the host of a terminal once more. The host must have the key that the owner trusts.
fn target_sign_in_command(target: &HostConnection, key: Option<&Path>) -> TokioCommand {
    let mut command = target.ssh();
    command
        .arg("-o")
        .arg(if key.is_some() {
            "IdentitiesOnly=yes"
        } else {
            "IdentitiesOnly=no"
        })
        .arg("-o")
        .arg("ConnectTimeout=10");
    if let Some(key) = key {
        command.arg("-i").arg(key);
    }
    command.arg("-o").arg("ControlMaster=auto");
    command
}

async fn detect_target_os(target: &HostConnection) -> Result<TargetOsDetection> {
    target.signed_in(SIGN_IN_PATIENCE).await?;
    timeout(WEB_TERMINAL_OS_DETECTION_TIMEOUT, async {
        // Let the user-facing SSH process request its PTY and shell before an
        // exec channel is opened. Some PAM setups otherwise consume login/MOTD
        // output on the metadata channel instead of the visible terminal.
        tokio::time::sleep(Duration::from_millis(250)).await;

        let child = target_os_detection_ssh_command(target)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("failed to run target OS detection command")?;
        let output = limited_output(child).await?;
        if !output.status.success() {
            bail!(
                "target OS detection command failed: {}",
                command_output_message(&output.stderr)
            );
        }
        parse_target_os_output(&output.stdout)
    })
    .await
    .context("target OS detection timed out")?
}

fn target_os_detection_ssh_command(target: &HostConnection) -> TokioCommand {
    let mut command = target.ssh_over_session();
    command
        .arg("--")
        .arg(&target.target_host)
        .arg(target_os_shell_command());
    command
}

/// The login shell of the target runs this, and that can be one like fish, which does
/// not know the language of `sh`.
fn target_os_shell_command() -> String {
    let script = concat!(
        "printf \"%s\\n\" \"$(uname -s 2>/dev/null)\" \"$(uname -n 2>/dev/null)\"; ",
        "printf \"__PORTAL_OS_RELEASE__\\n\"; ",
        "if [ -r /etc/os-release ]; then cat /etc/os-release; fi"
    );
    format!("/bin/sh -c {}", super::shell_quote(script))
}

fn parse_target_os_output(output: &[u8]) -> Result<TargetOsDetection> {
    let output =
        std::str::from_utf8(output).context("target OS detection returned non-UTF-8 output")?;
    let (names, os_release) = output
        .split_once(OS_RELEASE_MARKER)
        .ok_or_else(|| anyhow!("target OS detection output is missing its marker"))?;
    // The shell of the account can say something first.
    let names = names.strip_suffix('\n').unwrap_or(names);
    let mut names = names.rsplit('\n').map(str::trim);
    let node = names.next().unwrap_or_default();
    let uname = names.next().unwrap_or_default();
    if uname.is_empty() {
        bail!("target OS detection returned an empty uname");
    }
    let is_name = |name: &str| {
        let fits = |c: char| c.is_ascii_alphanumeric() || "-._".contains(c);
        (1..=253).contains(&name.len()) && name.chars().all(fits)
    };
    let os_release = os_release.trim();

    Ok(TargetOsDetection {
        uname: uname.to_string(),
        node: is_name(node).then(|| node.to_string()),
        os_release: (!os_release.is_empty()).then(|| os_release.to_string()),
    })
}

fn remote_upload_shell_command(filename: &str) -> String {
    let script = format!(
        concat!(
            "filename={}; ",
            "dir=\"${{XDG_CACHE_HOME:-$HOME/.cache}}/portal/pastes\"; ",
            "umask 077; ",
            "mkdir -p \"$dir\"; ",
            "chmod 700 \"${{XDG_CACHE_HOME:-$HOME/.cache}}/portal\" \"$dir\" 2>/dev/null || true; ",
            "path=\"$dir/$filename\"; ",
            "if [ -e \"$path\" ]; then echo \"remote paste file already exists\" >&2; exit 73; fi; ",
            "cat > \"$path\"; ",
            "chmod 600 \"$path\" 2>/dev/null || true; ",
            "printf \"%s\\n\" \"$path\""
        ),
        super::shell_quote(filename)
    );

    format!("/bin/sh -c {}", super::shell_quote(&script))
}

fn validate_upload_filename(filename: &str) -> Result<()> {
    if filename.is_empty() || filename.len() > 160 {
        bail!("invalid upload filename length");
    }
    if !filename.ends_with(".png") {
        bail!("upload filename must end in .png");
    }
    if filename.starts_with('.') {
        bail!("upload filename must not be hidden");
    }
    if !filename
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("upload filename contains unsupported characters");
    }
    Ok(())
}

fn command_output_message(stderr: &[u8]) -> String {
    let message = String::from_utf8_lossy(stderr);
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return "ssh command exited unsuccessfully".to_string();
    }
    trimmed.chars().take(4096).collect()
}

fn drain_ready_terminal_output(output_rx: &mut mpsc::Receiver<Vec<u8>>, output: &mut Vec<u8>) {
    while output.len() < WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES {
        match output_rx.try_recv() {
            Ok(next) => output.extend_from_slice(&next),
            Err(mpsc::error::TryRecvError::Empty | mpsc::error::TryRecvError::Disconnected) => {
                break;
            }
        }
    }
}

/// Refuse targets that are no plain address or not allowed, and let the owner
/// confirm a host key that is new or has changed.
async fn check_terminal_target(
    state: &AppState,
    start: &mut WebTerminalStart,
    ws_tx: &mut TerminalSender,
    ws_rx: &mut TerminalReceiver,
) -> Result<()> {
    super::validate_target(&start.target_host, start.target_port, &start.target_user)?;
    super::validate_target_allowed(&start.target_host, &super::configured_allowed_targets())?;
    // A running session keeps its SSH connection. Asking its host for the keys again
    // could only fail, and hosts lock out who asks too often.
    if let Some(session) = load_session_metadata(&state.state_dir, start.session_id)? {
        if is_running(&state.state_dir, &session)? {
            // It opens by its ID alone. What happens in it is told about the host that it is on,
            // whatever a client says.
            start.target_host = session.target_host;
            start.target_port = session.target_port;
            start.target_user = session.target_user;
            return Ok(());
        }
        super::check_session_target(
            (
                &session.target_host,
                session.target_port,
                &session.target_user,
            ),
            (&start.target_host, start.target_port, &start.target_user),
        )?;
    }
    if start.attach_only {
        bail!(super::SESSION_ENDED);
    }
    if crate::keeper::required() {
        // Now, because otherwise the owner would answer the question below for nothing.
        let state_dir = state.state_dir.clone();
        tokio::task::spawn_blocking(move || {
            crate::keeper::Keeper::reach_patiently(&state_dir).map(drop)
        })
        .await??;
    }

    let port = start.target_port;
    loop {
        let known_hosts = known_hosts_path(&state.state_dir);
        let host = start.target_host.clone();
        let question =
            tokio::task::spawn_blocking(move || host_key_question(&known_hosts, &host, port))
                .await
                .context("host key verification task failed")??;
        let Some(HostKeyQuestion { key, old, known }) = question else {
            return Ok(());
        };

        let question = WebTerminalHostKeyVerification {
            message_type: "host_key_verification",
            host: start.target_host.clone(),
            port,
            fingerprint: key.fingerprint.clone(),
            key_type: key.key_type.clone(),
            old_fingerprint: old.map(|old| old.fingerprint),
        };
        ws_tx
            .send(WsMessage::Text(serde_json::to_string(&question)?))
            .await
            .context("failed to send host key verification request")?;
        if !wait_for_host_key_response(ws_tx, ws_rx).await? {
            bail!("host key rejected by user");
        }

        let known_hosts = known_hosts_path(&state.state_dir);
        let host = super::host_marker(&start.target_host, port);
        let saved = tokio::task::spawn_blocking(move || {
            known_hosts::replace(&known_hosts, &host, &key, &known)
        })
        .await
        .context("host key update task failed")??;
        // Otherwise another question about this host was answered first, so this
        // answer is about something else now.
        if saved {
            return Ok(());
        }
    }
}

async fn wait_for_host_key_response(
    ws_tx: &mut TerminalSender,
    ws_rx: &mut TerminalReceiver,
) -> Result<bool> {
    loop {
        let message = timeout(HOST_KEY_RESPONSE_TIMEOUT, ws_rx.next())
            .await
            .context("timed out waiting for host key response")?
            .ok_or_else(|| anyhow!("terminal socket closed during host key verification"))?
            .context("terminal socket failed during host key verification")?;

        match message {
            WsMessage::Text(text) => {
                // Everything else is about a terminal that is not there yet.
                if let Ok(WebTerminalControl::HostKeyResponse { accepted }) =
                    serde_json::from_str(&text)
                {
                    return Ok(accepted);
                }
            }
            WsMessage::Close(_) => bail!("terminal socket closed during host key verification"),
            WsMessage::Ping(data) => {
                let _ = ws_tx.send(WsMessage::Pong(data)).await;
            }
            WsMessage::Pong(_) | WsMessage::Binary(_) => {}
        }
    }
}

/// A host key the owner has to look at, and the trusted one it replaces.
#[derive(Debug, PartialEq, Eq)]
struct HostKeyQuestion {
    key: HostKey,
    old: Option<HostKey>,
    /// What was stored when the question came up.
    known: KnownKeys,
}

/// `None` when the host proves itself with a key the owner trusts.
fn host_key_question(
    known_hosts_path: &Path,
    host: &str,
    port: u16,
) -> Result<Option<HostKeyQuestion>> {
    let known = known_hosts::read(known_hosts_path, &super::host_marker(host, port))?;
    // Every type is a connection of its own, so only ask for what matters.
    let stored = known.trusted.iter().map(|key| key.key_type.as_str());
    let mut wanted: Vec<&str> = stored
        .filter(|key_type| HOST_KEY_TYPES.contains(key_type))
        .collect();
    if wanted.is_empty() {
        wanted.push(HOST_KEY_TYPES[0]);
    }
    let mut scanned = scan_host_keys(host, port, &wanted)?;
    if scanned.is_empty() {
        scanned = scan_host_keys(host, port, &HOST_KEY_TYPES)?;
    }
    if scanned.is_empty() {
        bail!("ssh-keyscan returned no usable host keys for {host}:{port}");
    }
    // Trusting one of these would not help: SSH refuses it.
    let is_revoked = |key: &HostKey| known.revoked.iter().any(|old| old.key_blob == key.key_blob);
    scanned.retain(|key| !is_revoked(key));
    if scanned.is_empty() {
        bail!(
            "the key of {host} is marked as revoked in the server's known_hosts file, so do not trust this server"
        );
    }
    Ok(compare_host_keys(known, scanned))
}

/// The owner sees one key and only that key gets stored. So a host is trusted by the
/// types that are stored; it may have others that nobody has looked at. A stored
/// type with another key means that the host has changed, whatever else matches, and
/// so does a host that has none of the stored types any more.
fn compare_host_keys(known: KnownKeys, mut scanned: Vec<HostKey>) -> Option<HostKeyQuestion> {
    scanned.sort_by_key(|key| {
        HOST_KEY_TYPES
            .iter()
            .position(|key_type| *key_type == key.key_type)
            .unwrap_or(HOST_KEY_TYPES.len())
    });
    let trusted = &known.trusted;
    let is_known = |key: &HostKey| trusted.iter().any(|known| known.key_blob == key.key_blob);
    let changed = scanned.iter().find_map(|key| {
        let old = trusted.iter().find(|old| old.key_type == key.key_type)?;
        (!is_known(key)).then(|| (key.clone(), Some(old.clone())))
    });
    if changed.is_none() && scanned.iter().any(is_known) {
        return None;
    }
    let (key, old) = match changed {
        Some(changed) => changed,
        None => (scanned.into_iter().next()?, trusted.first().cloned()),
    };
    Some(HostKeyQuestion { key, old, known })
}

/// The host's keys of these types; none when it answers but has no such key.
fn scan_host_keys(host: &str, port: u16, key_types: &[&str]) -> Result<Vec<HostKey>> {
    let output = Command::new("ssh-keyscan")
        .args(["-T", HOST_KEY_SCAN_TIMEOUT_SECS])
        .args(["-t", &key_types.join(",")])
        .args(["-p", &port.to_string(), "--", host])
        .output()
        .with_context(|| format!("failed to scan host key for {host}:{port}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    let keys: Vec<_> = stdout
        .lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(HostKey::parse)
        .collect();
    // Every server that answers is mentioned in a comment, with or without a key.
    let answered = stdout
        .lines()
        .chain(stderr.lines())
        .any(|line| line.starts_with("# "));
    if keys.is_empty() && !answered {
        bail!("ssh-keyscan failed for {host}:{port}: {}", stderr.trim());
    }
    Ok(keys)
}

fn known_hosts_path(state_dir: &Path) -> PathBuf {
    ssh_dir(state_dir).join("known_hosts")
}

struct TerminalPty {
    /// Whether this started the session, instead of coming back to it.
    is_new: bool,
    master: Box<dyn portable_pty::MasterPty + Send>,
    /// The `dtach` that shows the session here. Not the session.
    client: Process,
    input: pacing::PtyInput,
    output_rx: mpsc::Receiver<Vec<u8>>,
    /// Whether the session is over, once nothing is attached here any more.
    child_exit_rx: mpsc::Receiver<bool>,
    /// The key that `ssh` signs in with. The file goes with this.
    identity: Option<Identity>,
    connection: HostConnection,
}

fn spawn_terminal_pty(state: &AppState, start: &WebTerminalStart) -> Result<TerminalPty> {
    if state.stopping.load(Ordering::SeqCst) {
        bail!("Portal is shutting down");
    }
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: start.rows,
            cols: start.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .context("failed to open terminal pty")?;

    let identity = start.identity(&state.state_dir)?;
    let sessions = super::State::new(state.state_dir.clone());
    let control_path = sessions.control_socket_path(start.session_id);
    let connection = HostConnection {
        target_host: start.target_host.clone(),
        target_port: start.target_port,
        target_user: start.target_user.clone(),
        known_hosts_path: known_hosts_path(&state.state_dir),
        control_path: control_path.clone(),
        session_socket: sessions.session_socket_path(start.session_id),
    };
    let attach_request = super::AttachRequest {
        session_id: start.session_id,
        target_host: start.target_host.clone(),
        target_port: start.target_port,
        target_user: start.target_user.clone(),
        cols: start.cols,
        rows: start.rows,
        max_log_bytes: super::configured_max_log_bytes(),
        logging_mode: super::configured_logging_mode(),
        allowed_targets: super::configured_allowed_targets(),
        identity_file: identity.as_ref().map(|key| key.path().to_path_buf()),
        batch_mode: false,
        host_key_checked: true,
        control_path: Some(control_path),
        replay_bytes: start.replay_bytes.unwrap_or(0),
        attach_only: start.attach_only,
        dtach_keys: false,
    };
    let mut prepared = super::prepare_attach_session(&sessions, attach_request)?;
    prepared.start_in_keeper(&sessions)?;
    let mut child = match spawn_prepared_attach_command(&*pair.slave, &prepared, true) {
        Ok(child) => child,
        Err(primary_error) => {
            eprintln!(
                "Portal terminal controlling-tty spawn failed: {primary_error:#}; retrying without controlling tty"
            );
            spawn_prepared_attach_command(&*pair.slave, &prepared, false).with_context(|| {
                format!(
                    "failed to start Portal terminal session after controlling-tty retry; first error: {primary_error:#}"
                )
            })?
        }
    };
    let is_new = !prepared.should_replay;
    let process_id = child.process_id().and_then(|id| i32::try_from(id).ok());
    // Nobody has waited for it yet, so its number is still its own.
    let client = match process_id
        .context("dtach has no process ID")
        .and_then(|id| Process::open(id).context("a terminal needs pidfd, so Linux 5.3 or newer"))
    {
        Ok(client) => client,
        Err(error) => {
            let _ = child.kill();
            return Err(error);
        }
    };
    prepared.record_process_id(&sessions, process_id)?;
    drop(pair.slave);

    let pty = pacing::open_pty(&*pair.master).context("failed to open terminal pty")?;
    let (output_tx, output_rx) = mpsc::channel(pacing::output_channel_size(start.flow_control));
    queue_replay_output(&prepared, &output_tx)?;
    tokio::spawn(pacing::read_output(pty.clone(), output_tx));
    let (child_exit_tx, child_exit_rx) = mpsc::channel(1);
    let live = state.live.clone();
    thread::spawn(move || {
        let mut child = child;
        let over = child
            .wait()
            .context("could not wait for dtach")
            .and_then(|status| super::finish_attach_session(&sessions, prepared, status.success()))
            .unwrap_or_else(|error| {
                eprintln!("Portal terminal session finalization failed: {error:#}");
                true
            });
        let _ = live.send(LiveEvent::Sessions);
        let _ = child_exit_tx.blocking_send(over);
    });

    Ok(TerminalPty {
        is_new,
        master: pair.master,
        client,
        input: pacing::PtyInput::new(pty),
        output_rx,
        child_exit_rx,
        identity,
        connection,
    })
}

fn queue_replay_output(
    prepared: &super::PreparedAttach,
    output_tx: &mpsc::Sender<Vec<u8>>,
) -> Result<()> {
    if prepared.logging_mode != super::LoggingMode::Full
        || !prepared.should_replay
        || prepared.replay_bytes == 0
    {
        return Ok(());
    }

    thread::sleep(Duration::from_millis(75));
    let Some((replay, truncated)) = super::read_log_tail(
        &prepared.log_path,
        prepared.replay_bytes.min(super::MAX_REPLAY_BYTES),
    )?
    else {
        return Ok(());
    };

    if truncated && !queue_replay_chunk(output_tx, b"\r\n[Portal replay truncated]\r\n".to_vec())? {
        return Ok(());
    }
    let _ = queue_replay_chunk(output_tx, replay)?;
    Ok(())
}

fn queue_replay_chunk(output_tx: &mpsc::Sender<Vec<u8>>, output: Vec<u8>) -> Result<bool> {
    match output_tx.try_send(output) {
        Ok(()) => Ok(true),
        Err(mpsc::error::TrySendError::Closed(_)) => Ok(false),
        Err(mpsc::error::TrySendError::Full(_)) => {
            Err(anyhow!("terminal replay output channel is full"))
        }
    }
}

fn spawn_prepared_attach_command(
    slave: &dyn portable_pty::SlavePty,
    prepared: &super::PreparedAttach,
    controlling_tty: bool,
) -> Result<Box<dyn portable_pty::Child + Send + Sync>> {
    slave
        .spawn_command(prepared.command_builder(controlling_tty))
        .context("failed to start Portal terminal session")
}

impl Drop for TerminalPty {
    fn drop(&mut self) {
        // This only detaches: the session has a process of its own. It is a signal that `dtach`
        // can't handle, because its handler sometimes waits for itself, for ever, when the
        // session ends at the same moment.
        let _ = self.client.signal(libc::SIGKILL);
    }
}

async fn api_sync_v2_get(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    match load_sync_v2(&state, &user_id) {
        Ok(services) => Json(json!({
            "api_version": 2,
            "generated_at": Utc::now(),
            "services": services,
        }))
        .into_response(),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn api_sync_v2_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<SyncV2PutRequest>,
) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    match save_sync_v2(&state, &user_id, request) {
        Ok(services) => {
            broadcast_sync_revisions(&state, &user_id, &services);
            Json(json!({
                "api_version": 2,
                "generated_at": Utc::now(),
                "services": services,
            }))
            .into_response()
        }
        Err(error) if error.to_string().contains("revision conflict") => {
            json_error(StatusCode::CONFLICT, error)
        }
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn api_sync_v2_events(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let login = match authenticated_login(&state, &headers) {
        Ok(login) => login,
        Err(response) => return response,
    };
    let user_id = login.user_id.clone();
    let initial_services = match load_sync_v2(&state, &user_id) {
        Ok(services) => revision_map(&services),
        Err(error) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let initial = once(Ok::<Event, Infallible>(
        sync_event(initial_services).unwrap_or_else(|error| error_event(error.to_string())),
    ));

    let update_state = state.clone();
    let updates = BroadcastStream::new(state.live.subscribe()).flat_map(move |event| {
        let events = match event {
            Ok(LiveEvent::Sync(event)) if event.user_id == user_id => {
                vec![
                    sync_event(event.services)
                        .unwrap_or_else(|error| error_event(error.to_string())),
                ]
            }
            Ok(LiveEvent::Sync(_)) => vec![],
            Ok(LiveEvent::Sessions) => vec![notice("sessions")],
            Ok(LiveEvent::Facts) => vec![notice("facts")],
            // It missed some, so it hears that all of them may have changed.
            Err(tokio_stream::wrappers::errors::BroadcastStreamRecvError::Lagged(_)) => {
                let sync = load_sync_v2(&update_state, &user_id)
                    .map(|services| revision_map(&services))
                    .and_then(|revisions| sync_event(revisions).map_err(Into::into))
                    .unwrap_or_else(|error| error_event(error.to_string()));
                vec![sync, notice("sessions"), notice("facts")]
            }
        };
        futures_util::stream::iter(events.into_iter().map(Ok))
    });

    let stream = initial.chain(updates);
    let over = async move {
        tokio::select! {
            () = login.over(&state) => {}
            // Else every open browser holds up a restart until the server gives up on it.
            () = stopping(&state) => {}
        }
    };
    Sse::new(stream.take_until(over))
        .keep_alive(KeepAlive::default())
        .into_response()
}

fn listed_sessions(
    state_dir: &std::path::Path,
    query: SessionsQuery,
    activity: &activity::Board,
) -> Result<Vec<ListedSession>> {
    ensure_session_dirs(state_dir)?;
    let mut sessions = Vec::new();
    for entry in std::fs::read_dir(sessions_dir(state_dir))? {
        let path = entry?.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let content = std::fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        let metadata: SessionMetadata = serde_json::from_str(&content)?;
        let active = is_running(state_dir, &metadata)?;
        if query.active && !active {
            continue;
        }
        let log = logs_dir(state_dir).join(format!("{}.typescript", metadata.session_id));
        let last_output_at = crate::file_modified_at(&log)?;
        let (preview_base64, preview_truncated) = if query.include_preview {
            session_preview(&log, query.preview_bytes)?
        } else {
            (None, false)
        };
        sessions.push(ListedSession {
            activity: active.then(|| activity.of(metadata.session_id)).flatten(),
            metadata,
            active,
            last_output_at,
            preview_base64,
            preview_truncated,
        });
    }
    sessions.sort_by_key(|session| session.metadata.updated_at);
    sessions.reverse();
    Ok(sessions)
}

fn is_running(state_dir: &Path, session: &SessionMetadata) -> Result<bool> {
    Ok(session.ended_at.is_none()
        && crate::runtime::session_live(
            state_dir,
            session.session_id,
            session.runtime_generation.as_deref(),
        )?)
}

fn delete_session(state_dir: &std::path::Path, session_id: Uuid) -> Result<bool> {
    ensure_session_dirs(state_dir)?;
    let mut metadata = load_session_metadata(state_dir, session_id)?
        .with_context(|| format!("session {session_id} not found"))?;
    let socket_path = sessions_socket_path(state_dir, session_id);
    let process_signaled = if !is_running(state_dir, &metadata)? {
        false
    } else if crate::keeper::required() {
        // The keeper can be in another container, where its processes have other numbers.
        crate::keeper::Keeper::reach_patiently(state_dir)?.end(session_id)?
    } else {
        crate::runtime::terminate_socket(&socket_path)?
    };
    remove_file_if_exists(&socket_path)?;
    remove_file_if_exists(
        crate::runtime::run_dir(state_dir)
            .join("ctl")
            .join(session_id.to_string()),
    )?;

    let now = Utc::now();
    metadata.updated_at = now;
    metadata.ended_at = Some(now);
    metadata.process_group_id = None;
    metadata.process_id = None;
    save_session_metadata(state_dir, &metadata)?;

    Ok(process_signaled)
}

fn validate_session_display_name(display_name: Value) -> Result<Option<String>> {
    let display_name = match display_name {
        Value::Null => return Ok(None),
        Value::String(display_name) => display_name,
        _ => bail!("session display_name must be a string or null"),
    };
    let display_name = display_name.trim();
    if display_name.is_empty() {
        bail!("session display_name must not be empty");
    }
    if display_name.chars().count() > MAX_SESSION_DISPLAY_NAME_CHARS {
        bail!("session display_name must be at most {MAX_SESSION_DISPLAY_NAME_CHARS} characters");
    }
    if display_name.chars().any(char::is_control) {
        bail!("session display_name must not contain control characters");
    }
    Ok(Some(display_name.to_string()))
}

fn update_session_display_name(
    state_dir: &std::path::Path,
    session_id: Uuid,
    display_name: Option<String>,
) -> Result<SessionMetadata> {
    let mut metadata = load_session_metadata(state_dir, session_id)?
        .with_context(|| format!("session {session_id} not found"))?;
    metadata.schema_version = crate::METADATA_SCHEMA_VERSION;
    metadata.display_name = display_name;
    metadata.updated_at = Utc::now();
    save_session_metadata(state_dir, &metadata)?;
    Ok(metadata)
}

fn load_session_metadata(
    state_dir: &std::path::Path,
    session_id: Uuid,
) -> Result<Option<SessionMetadata>> {
    let path = sessions_dir(state_dir).join(format!("{session_id}.json"));
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&path)
        .with_context(|| format!("failed to read {}", path.display()))?;
    Ok(Some(serde_json::from_str(&content)?))
}

fn save_session_metadata(state_dir: &std::path::Path, metadata: &SessionMetadata) -> Result<()> {
    let path = sessions_dir(state_dir).join(format!("{}.json", metadata.session_id));
    let temp = with_temp_extension(&path);
    std::fs::write(&temp, serde_json::to_vec_pretty(metadata)?)
        .with_context(|| format!("failed to write {}", temp.display()))?;
    std::fs::rename(&temp, &path).with_context(|| format!("failed to move {}", path.display()))?;
    Ok(())
}

fn with_temp_extension(path: &std::path::Path) -> PathBuf {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| format!("{ext}.tmp"))
        .unwrap_or_else(|| "tmp".to_string());
    path.with_extension(format!("{}.{}", extension, Uuid::new_v4()))
}

fn remove_file_if_exists(path: impl AsRef<std::path::Path>) -> Result<()> {
    match fs::remove_file(path.as_ref()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => {
            Err(error).with_context(|| format!("failed to remove {}", path.as_ref().display()))
        }
    }
}

fn session_preview(path: &Path, preview_bytes: u64) -> Result<(Option<String>, bool)> {
    if !path.exists() {
        return Ok((None, false));
    }
    let len = std::fs::metadata(path)?.len();
    let take = preview_bytes.min(MAX_WEB_SESSION_PREVIEW_BYTES).min(len);
    let mut file = std::fs::File::open(path)?;
    use std::io::Seek;
    if len > take {
        file.seek(std::io::SeekFrom::Start(len - take))?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    if len <= take {
        strip_script_header(&mut bytes);
    }
    Ok((Some(BASE64_STANDARD.encode(bytes)), len > take))
}

fn strip_script_header(bytes: &mut Vec<u8>) {
    if !bytes.starts_with(b"Script started on ") {
        return;
    }

    if let Some(line_end) = bytes.iter().position(|byte| *byte == b'\n') {
        bytes.drain(..=line_end);
    }
}

fn default_preview_bytes() -> u64 {
    512 * 1024
}

fn ensure_session_dirs(state_dir: &std::path::Path) -> Result<()> {
    super::State::new(state_dir.to_path_buf()).ensure_dirs()
}

fn sessions_dir(state_dir: &std::path::Path) -> PathBuf {
    state_dir.join("sessions")
}

fn logs_dir(state_dir: &std::path::Path) -> PathBuf {
    state_dir.join("logs")
}

fn sockets_dir(state_dir: &std::path::Path) -> PathBuf {
    crate::runtime::run_dir(state_dir).join("sockets")
}

fn ssh_dir(state_dir: &std::path::Path) -> PathBuf {
    state_dir.join("ssh")
}

fn sessions_socket_path(state_dir: &std::path::Path, id: Uuid) -> PathBuf {
    sockets_dir(state_dir).join(id.to_string())
}

fn load_sync_v2(state: &AppState, user_id: &str) -> Result<HashMap<String, SyncServiceState>> {
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    load_sync_v2_db(&db, user_id)
}

fn load_sync_v2_db(db: &Connection, user_id: &str) -> Result<HashMap<String, SyncServiceState>> {
    let mut services: HashMap<_, _> = SYNC_SERVICES
        .iter()
        .map(|service| (service.to_string(), default_service_state(service)))
        .collect();
    let mut stmt = db.prepare(
        "SELECT service, revision, payload, tombstones FROM sync_services WHERE user_id = ?1",
    )?;
    let rows = stmt.query_map([user_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;

    for row in rows {
        let (service, revision, payload, tombstones) = row?;
        let state = SyncServiceState {
            revision,
            payload: serde_json::from_str(&payload)?,
            tombstones: serde_json::from_str(&tombstones)?,
        };
        services.insert(service, state);
    }
    Ok(services)
}

fn save_sync_v2(
    state: &AppState,
    user_id: &str,
    request: SyncV2PutRequest,
) -> Result<HashMap<String, SyncServiceState>> {
    validate_sync_service_names(request.services.keys())?;
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    // Check and write in one transaction, or two devices that save at the same
    // time both pass the check and one overwrites the other.
    let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
    let mut services = load_sync_v2_db(&tx, user_id)?;
    for (service, put) in &request.services {
        let current = services
            .get(service)
            .cloned()
            .unwrap_or_else(|| default_service_state(service));
        if current.revision != put.expected_revision {
            bail!(
                "revision conflict for {}: expected {}, current {}",
                service,
                put.expected_revision,
                current.revision
            );
        }
    }

    let now = Utc::now().to_rfc3339();
    for (service, put) in request.services {
        let next = SyncServiceState {
            revision: Uuid::new_v4().to_string(),
            payload: put.payload,
            tombstones: put.tombstones,
        };
        tx.execute(
            "INSERT INTO sync_services (user_id, service, revision, payload, tombstones, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_id, service) DO UPDATE SET
               revision = excluded.revision,
               payload = excluded.payload,
               tombstones = excluded.tombstones,
               updated_at = excluded.updated_at",
            params![
                user_id,
                service,
                next.revision,
                serde_json::to_string(&next.payload)?,
                serde_json::to_string(&next.tombstones)?,
                now,
            ],
        )?;
        services.insert(service, next);
    }

    audit_db(
        &tx,
        "sync_v2_put",
        Some(user_id),
        json!({"services": services.keys().cloned().collect::<Vec<_>>()}),
    )?;
    tx.commit()?;
    Ok(services)
}

fn broadcast_sync_revisions(
    state: &AppState,
    user_id: &str,
    services: &HashMap<String, SyncServiceState>,
) {
    let _ = state.live.send(LiveEvent::Sync(SyncRevisionEvent {
        user_id: user_id.to_string(),
        services: revision_map(services),
    }));
}

fn revision_map(services: &HashMap<String, SyncServiceState>) -> HashMap<String, String> {
    services
        .iter()
        .map(|(service, state)| (service.clone(), state.revision.clone()))
        .collect()
}

fn sync_event(services: HashMap<String, String>) -> Result<Event, serde_json::Error> {
    serde_json::to_string(&json!({
        "api_version": 2,
        "generated_at": Utc::now(),
        "services": services,
    }))
    .map(|data| Event::default().event("sync").data(data))
}

/// Something changed. What it is now, clients ask for themselves.
fn notice(what: &str) -> Event {
    Event::default().event(what).data("{}")
}

fn error_event(message: String) -> Event {
    Event::default().event("error").data(message)
}

fn default_service_state(service: &str) -> SyncServiceState {
    SyncServiceState {
        revision: "0".to_string(),
        payload: match service {
            "hosts" => json!({"hosts": [], "groups": []}),
            "snippets" => json!({"snippets": []}),
            "vault" => json!({"keys": []}),
            _ => json!(null),
        },
        tombstones: default_tombstones(),
    }
}

fn validate_sync_service_names<'a>(services: impl Iterator<Item = &'a String>) -> Result<()> {
    for service in services {
        if !SYNC_SERVICES.contains(&service.as_str()) {
            bail!("unknown sync service: {service}");
        }
    }
    Ok(())
}

fn default_tombstones() -> Value {
    json!([])
}

fn canonicalize_public_url(input: &str) -> Result<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        bail!("public_url must not be empty");
    }
    let url = Url::parse(trimmed).context("public_url must be an absolute URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("public_url must use http or https");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("public_url must not include credentials");
    }
    let host = match url
        .host()
        .ok_or_else(|| anyhow!("public_url must include a host"))?
    {
        Host::Domain(domain) => domain.to_string(),
        Host::Ipv4(ip) => ip.to_string(),
        Host::Ipv6(ip) => format!("[{ip}]"),
    };
    Ok(match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
        None => format!("{}://{}", url.scheme(), host),
    })
}

fn validate_username(username: &str) -> Result<()> {
    let username = username.trim();
    if username.len() < 2 || username.len() > 64 {
        bail!("account name must be 2-64 characters");
    }
    if !username
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'@'))
    {
        bail!("account name may only contain letters, numbers, dots, dashes, underscores, and @");
    }
    Ok(())
}

fn insert_user(db: &Connection, user_id: Uuid, username: &str, password_hash: &str) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    if user_table_has_column(db, "totp_secret")? {
        db.execute(
            "INSERT INTO users (id, username, password_hash, totp_secret, created_at) VALUES (?1, ?2, ?3, '', ?4)",
            params![user_id.to_string(), username.trim(), password_hash, now],
        )?;
    } else {
        db.execute(
            "INSERT INTO users (id, username, password_hash, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![user_id.to_string(), username.trim(), password_hash, now],
        )?;
    }
    Ok(())
}

fn ensure_password_hash_column(db: &Connection) -> Result<()> {
    if !user_table_has_column(db, "password_hash")? {
        db.execute(
            "ALTER TABLE users ADD COLUMN password_hash TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    Ok(())
}

fn user_table_has_column(db: &Connection, name: &str) -> Result<bool> {
    let mut statement = db.prepare("PRAGMA table_info(users)")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let column_name: String = row.get(1)?;
        if column_name == name {
            return Ok(true);
        }
    }
    Ok(false)
}

fn token_hash(token: &str) -> String {
    hex_lower(&Sha256::digest(token.as_bytes()))
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn audit(state: &AppState, event: &str, user_id: &str, detail: Value) {
    if let Ok(db) = state.db.lock() {
        let _ = audit_db(&db, event, Some(user_id), detail);
    }
}

fn audit_db(db: &Connection, event: &str, user_id: Option<&str>, detail: Value) -> Result<()> {
    db.execute(
        "INSERT INTO audit_events (timestamp, event, user_id, detail) VALUES (?1, ?2, ?3, ?4)",
        params![
            Utc::now().to_rfc3339(),
            event,
            user_id,
            serde_json::to_string(&detail)?
        ],
    )?;
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        write!(&mut hex, "{byte:02x}").expect("writing to a string should not fail");
    }
    hex
}

fn json_error(status: StatusCode, error: anyhow::Error) -> Response {
    (status, Json(json!({"error": error.to_string()}))).into_response()
}

/// One of the server's own pages. Their scripts are inline, so unlike the web client
/// they have no policy for those, but no other site may show them in a frame.
fn html(page: String) -> Response {
    use axum::http::header;
    let headers = [
        (header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
    ];
    (headers, Html(page)).into_response()
}

fn page(title: &str, body: &str) -> String {
    format!(
        r#"<!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>{title}</title>
          <style>
            :root {{
              color-scheme: dark;
              --bg: #090b10;
              --surface: #121720;
              --surface-2: #171d28;
              --line: #2a3444;
              --line-strong: #4b5b70;
              --text: #edf2f7;
              --muted: #aab7c8;
              --soft: #7f8da3;
              --accent: #63d2ff;
              --accent-2: #9be564;
              --danger: #ff8f8f;
              --shadow: rgba(0, 0, 0, 0.45);
            }}
            * {{ box-sizing: border-box; }}
            body {{
              margin: 0;
              min-height: 100vh;
              background:
                radial-gradient(circle at top left, rgba(99, 210, 255, 0.11), transparent 34rem),
                linear-gradient(145deg, #080a0f 0%, #0d1118 48%, #101620 100%);
              color: var(--text);
              font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            }}
            body::before {{
              content: "";
              position: fixed;
              inset: 0;
              pointer-events: none;
              background-image: linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px);
              background-size: 100% 4px;
              opacity: 0.18;
            }}
            main {{
              width: min(1120px, calc(100vw - 32px));
              min-height: 100vh;
              margin: 0 auto;
              display: grid;
              grid-template-columns: minmax(0, 1fr) minmax(360px, 480px);
              align-items: center;
              gap: clamp(28px, 6vw, 88px);
              padding: 56px 0;
              position: relative;
            }}
            .brand {{
              min-width: 0;
            }}
            .logo {{
              margin: 0;
              color: #c7f4ff;
              font: 700 clamp(7px, 0.92vw, 12px) / 1.05 ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
              white-space: pre;
              text-shadow: 0 0 26px rgba(99, 210, 255, 0.22);
            }}
            .brand-copy {{
              max-width: 520px;
              margin-top: 34px;
              color: var(--muted);
              font-size: 17px;
              line-height: 1.65;
            }}
            .shell-label {{
              display: inline-flex;
              align-items: center;
              gap: 8px;
              margin-bottom: 28px;
              color: var(--accent-2);
              font: 700 12px / 1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              letter-spacing: 0;
            }}
            .shell-label::before {{
              content: "";
              width: 8px;
              height: 8px;
              border-radius: 50%;
              background: var(--accent-2);
              box-shadow: 0 0 16px rgba(155, 229, 100, 0.7);
            }}
            .panel {{
              width: 100%;
              border: 1px solid var(--line);
              background: rgba(18, 23, 32, 0.88);
              box-shadow: 0 24px 80px var(--shadow);
              border-radius: 8px;
              padding: clamp(26px, 4vw, 38px);
              backdrop-filter: blur(18px);
            }}
            .eyebrow {{
              margin: 0 0 14px;
              color: var(--accent);
              font: 700 12px / 1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            }}
            h1 {{
              margin: 0;
              font-size: clamp(31px, 4.4vw, 48px);
              line-height: 1.04;
              letter-spacing: 0;
            }}
            .lead {{
              margin: 18px 0 0;
              color: var(--muted);
              font-size: 16px;
              line-height: 1.55;
            }}
            label {{
              display: block;
              margin-top: 28px;
              color: var(--muted);
              font-weight: 700;
              font-size: 13px;
            }}
            input {{
              width: 100%;
              margin-top: 9px;
              padding: 14px 14px;
              border: 1px solid var(--line-strong);
              border-radius: 7px;
              background: #0b1017;
              color: var(--text);
              font: inherit;
              outline: none;
            }}
            input:focus {{
              border-color: var(--accent);
              box-shadow: 0 0 0 3px rgba(99, 210, 255, 0.14);
            }}
            button {{
              width: 100%;
              margin-top: 22px;
              min-height: 48px;
              border: 1px solid rgba(99, 210, 255, 0.4);
              border-radius: 7px;
              background: var(--accent);
              color: #061017;
              font: 800 15px / 1 system-ui, sans-serif;
              cursor: pointer;
            }}
            button:hover {{ filter: brightness(1.04); }}
            button:disabled {{ opacity: 0.58; cursor: wait; }}
            button.secondary {{
              background: transparent;
              border-color: var(--line-strong);
              color: var(--text);
            }}
            .button-link {{
              display: grid;
              place-items: center;
              width: 100%;
              min-height: 48px;
              margin-top: 22px;
              border: 1px solid rgba(99, 210, 255, 0.4);
              border-radius: 7px;
              background: var(--accent);
              color: #061017;
              font: 800 15px / 1 system-ui, sans-serif;
              text-decoration: none;
            }}
            .button-link:hover {{ filter: brightness(1.04); }}
            .actions {{
              display: grid;
              grid-template-columns: 1fr 1fr;
              gap: 12px;
              margin-top: 6px;
            }}
            .actions button {{ margin-top: 16px; }}
            .steps {{
              display: flex;
              align-items: center;
              gap: 12px;
              margin-bottom: 28px;
            }}
            .step-dot {{
              display: grid;
              place-items: center;
              width: 30px;
              height: 30px;
              border: 1px solid var(--line-strong);
              border-radius: 50%;
              color: var(--soft);
              font: 800 12px / 1 ui-monospace, monospace;
            }}
            .step-dot.active {{
              border-color: var(--accent);
              color: var(--accent);
              box-shadow: 0 0 0 3px rgba(99, 210, 255, 0.11);
            }}
            .step-line {{
              height: 1px;
              flex: 1;
              background: var(--line);
            }}
            .security-callout {{
              display: grid;
              grid-template-columns: 42px 1fr;
              gap: 14px;
              align-items: start;
              margin-top: 24px;
              padding: 16px;
              border: 1px solid var(--line);
              border-radius: 8px;
              background: var(--surface-2);
              color: var(--muted);
            }}
            .security-callout strong {{
              display: block;
              color: var(--text);
              margin-bottom: 5px;
            }}
            .security-callout p {{ margin: 0; line-height: 1.45; }}
            .security-icon {{
              width: 42px;
              height: 42px;
              border-radius: 8px;
              border: 1px solid rgba(155, 229, 100, 0.35);
              background:
                linear-gradient(135deg, rgba(155, 229, 100, 0.2), rgba(99, 210, 255, 0.08)),
              #0c1219;
              position: relative;
            }}
            .security-icon::before {{
              content: "";
              position: absolute;
              left: 13px;
              top: 9px;
              width: 16px;
              height: 16px;
              border: 2px solid var(--accent-2);
              border-radius: 50%;
            }}
            .security-icon::after {{
              content: "";
              position: absolute;
              left: 20px;
              top: 24px;
              width: 2px;
              height: 11px;
              background: var(--accent-2);
              box-shadow: 6px 5px 0 var(--accent-2), 11px 1px 0 var(--accent-2);
            }}
            .error {{
              margin-bottom: 18px;
              padding: 12px 14px;
              border: 1px solid rgba(255, 143, 143, 0.38);
              border-radius: 7px;
              background: rgba(255, 143, 143, 0.08);
              color: var(--danger);
            }}
            code {{
              color: var(--accent-2);
              word-break: break-all;
            }}
            @media (max-width: 840px) {{
              main {{
                grid-template-columns: 1fr;
                align-items: start;
                padding: 32px 0;
              }}
              .brand-copy {{ margin-top: 20px; }}
              .panel {{ padding: 24px; }}
            }}
            @media (max-width: 480px) {{
              main {{ width: min(100vw - 24px, 1120px); }}
              .actions {{ grid-template-columns: 1fr; }}
              .logo {{ font-size: 6px; }}
            }}
          </style>
        </head>
        <body>
          <main>
            <section class="brand" aria-label="Portal">
              <pre class="logo">{}</pre>
              <p class="brand-copy">Your SSH terminals, hosts and keys, from your own server.</p>
            </section>
            {}
          </main>
          <script>
            {}
          </script>
        </body>
        </html>"#,
        html_escape(PORTAL_ASCII_LOGO),
        body,
        owner::passkey_script()
    )
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn test_state() -> AppState {
        let db = Connection::open_in_memory().unwrap();
        init_db(&db).unwrap();
        let (live, _) = broadcast::channel(16);
        AppState {
            db: Arc::new(Mutex::new(db)),
            state_dir: std::path::PathBuf::from("/tmp")
                .join(format!("portal-test-{}", Uuid::new_v4())),
            public_url: "http://portal.localhost:8080".to_string(),
            live,
            flows: Default::default(),
            activity: Arc::default(),
            downloads: Arc::default(),
            logins_ended: watch::Sender::new(()),
            stopping: Arc::new(AtomicBool::new(false)),
        }
    }

    #[test]
    fn identities_are_private_and_ephemeral_and_stale_pid_is_never_signaled() {
        use std::os::unix::fs::PermissionsExt;
        let state = test_state();
        let written = |session_id| {
            Identity::write(&state.state_dir, session_id, "test-only-private-key").unwrap()
        };
        let closed = written(Uuid::new_v4());
        let path = closed.path().to_path_buf();
        assert_eq!(fs::read(&path).unwrap(), b"test-only-private-key\n");
        drop(closed);
        assert!(!path.exists());
        let left_behind = written(Uuid::new_v4());
        let identity = left_behind.path();
        assert!(identity.starts_with(crate::runtime::run_dir(&state.state_dir)));
        assert!(!state.state_dir.join("web-identities").exists());
        assert_eq!(
            fs::metadata(identity).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let sessions = crate::State::new(state.state_dir.clone());
        sessions.ensure_dirs().unwrap();
        let session_id = Uuid::new_v4();
        let metadata = SessionMetadata {
            schema_version: 2,
            session_id,
            session_name: "stale".into(),
            display_name: None,
            target_host: "example.com".into(),
            target_port: 22,
            target_user: "user".into(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
            ended_at: None,
            process_id: Some(std::process::id() as i32),
            process_group_id: Some(unsafe { libc::getpgrp() }),
            runtime_generation: Some("previous-container".into()),
        };
        save_session_metadata(&state.state_dir, &metadata).unwrap();
        let _listener = std::os::unix::net::UnixListener::bind(sessions_socket_path(
            &state.state_dir,
            session_id,
        ))
        .unwrap();
        assert!(!delete_session(&state.state_dir, session_id).unwrap());
        let ended = load_session_metadata(&state.state_dir, session_id)
            .unwrap()
            .unwrap();
        assert!(ended.ended_at.is_some());
        assert!(ended.process_id.is_none());
        assert!(ended.process_group_id.is_none());
        crate::runtime::clear_identities(&state.state_dir, false).unwrap();
        assert!(!identity.exists());
        fs::remove_dir_all(&state.state_dir).unwrap();
    }

    #[tokio::test]
    async fn terminal_output_coalesces_ready_chunks() {
        let (tx, mut rx) = mpsc::channel(4);
        tx.send(b"second".to_vec()).await.unwrap();
        tx.send(b"third".to_vec()).await.unwrap();
        drop(tx);

        let output = coalesce_terminal_output(&mut rx, b"first".to_vec()).await;

        assert_eq!(output, b"firstsecondthird");
    }

    // Paused time, so a busy computer can't make the second chunk late.
    #[tokio::test(start_paused = true)]
    async fn terminal_output_waits_briefly_for_followup_chunk() {
        let (tx, mut rx) = mpsc::channel(4);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            tx.send(b"second".to_vec()).await.unwrap();
        });

        let output = coalesce_terminal_output(&mut rx, b"first".to_vec()).await;

        assert_eq!(output, b"firstsecond");
    }

    #[tokio::test]
    async fn terminal_output_stops_coalescing_at_frame_target() {
        let (tx, mut rx) = mpsc::channel(4);
        tx.send(vec![b'b'; WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES])
            .await
            .unwrap();
        tx.send(b"remaining".to_vec()).await.unwrap();

        let output = coalesce_terminal_output(&mut rx, b"first".to_vec()).await;

        assert!(output.len() >= WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES);
        assert_eq!(rx.try_recv().unwrap(), b"remaining");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn terminal_replay_queue_is_safe_inside_tokio_runtime() {
        let state = test_state();
        let session_id = Uuid::new_v4();
        let log_path = state
            .state_dir
            .join("logs")
            .join(format!("{session_id}.typescript"));
        fs::create_dir_all(log_path.parent().unwrap()).unwrap();
        fs::write(&log_path, b"previous output").unwrap();
        let now = Utc::now();
        let prepared = crate::PreparedAttach {
            session_id,
            target_host: "example.internal".to_string(),
            target_port: 22,
            target_user: "john".to_string(),
            cols: 120,
            rows: 30,
            max_log_bytes: 1024,
            logging_mode: crate::LoggingMode::Full,
            log_path,
            metadata: crate::SessionMetadata {
                schema_version: crate::METADATA_SCHEMA_VERSION,
                session_id,
                session_name: format!("portal-{session_id}"),
                display_name: None,
                target_host: "example.internal".to_string(),
                target_port: 22,
                target_user: "john".to_string(),
                created_at: now,
                updated_at: now,
                ended_at: None,
                process_group_id: None,
                process_id: None,
                runtime_generation: None,
            },
            should_replay: true,
            replay_bytes: 1024,
            argv: vec![std::ffi::OsString::from("dtach")],
            start: None,
        };
        let (tx, mut rx) = mpsc::channel(4);

        queue_replay_output(&prepared, &tx).unwrap();

        assert_eq!(rx.recv().await.unwrap(), b"previous output");
        fs::remove_dir_all(&state.state_dir).unwrap();
    }

    fn host_key(key_type: &str, name: &str) -> HostKey {
        HostKey {
            key_type: key_type.into(),
            key_blob: name.into(),
            fingerprint: format!("SHA256:{name}"),
        }
    }

    #[test]
    fn a_host_is_trusted_by_the_key_types_its_owner_saw() {
        let ed25519 = |name| host_key("ssh-ed25519", name);
        let ecdsa = |name| host_key("ecdsa-sha2-nistp256", name);
        let rsa = |name| host_key("ssh-rsa", name);
        let question = |trusted: &[HostKey], scanned: &[HostKey]| {
            let known = KnownKeys {
                trusted: trusted.to_vec(),
                ..Default::default()
            };
            compare_host_keys(known, scanned.to_vec()).map(|question| (question.key, question.old))
        };

        // A new host shows its best key, whichever answered first.
        let scanned = [rsa("R"), ecdsa("C"), ed25519("E")];
        assert_eq!(question(&[], &scanned), Some((ed25519("E"), None)));
        assert_eq!(question(&[ed25519("E")], &scanned), None);
        assert_eq!(question(&[rsa("R")], &scanned), None);
        // Older versions stored all types of a host.
        assert_eq!(question(&scanned, &scanned), None);
        // Some of them may not answer, for example on a busy server.
        assert_eq!(question(&scanned, &[rsa("R")]), None);

        // One stored type with another key is enough, also when another matches.
        assert_eq!(
            question(&scanned, &[ed25519("E"), ecdsa("evil"), rsa("R")]),
            Some((ecdsa("evil"), Some(ecdsa("C"))))
        );
        assert_eq!(
            question(&[ed25519("E")], &[ed25519("evil"), rsa("R")]),
            Some((ed25519("evil"), Some(ed25519("E"))))
        );
        // A host without its stored type is not a new host.
        assert_eq!(
            question(&[ed25519("E")], &[rsa("R")]),
            Some((rsa("R"), Some(ed25519("E"))))
        );
    }

    #[test]
    fn side_commands_accept_only_the_trusted_key() {
        let target = HostConnection {
            target_host: "0:0::1".into(),
            target_port: 2222,
            target_user: "john".into(),
            known_hosts_path: "/state/ssh/known_hosts".into(),
            control_path: "/run/ctl/id".into(),
            session_socket: "/run/sockets/id".into(),
        };
        let mut again = target_sign_in_command(&target, Some(Path::new("/run/key")));
        again.args(["--", &target.target_host, "true"]);
        for command in [again, target_os_detection_ssh_command(&target)] {
            let args: Vec<_> = command
                .as_std()
                .get_args()
                .map(|arg| arg.to_str().unwrap())
                .collect();
            for expected in [
                "StrictHostKeyChecking=yes",
                "HostKeyAlias=[0:0::1]:2222",
                "UserKnownHostsFile=/state/ssh/known_hosts",
                "ControlPath=/run/ctl/id",
                "BatchMode=yes",
            ] {
                assert!(args.contains(&expected), "{expected}: {args:?}");
            }
            assert_eq!(args[args.len() - 3..args.len() - 1], ["--", "0:0::1"]);
        }
    }

    #[tokio::test]
    async fn an_image_that_was_not_saved_says_why() {
        let target = HostConnection {
            target_host: "web-1".into(),
            target_port: 22,
            target_user: "john".into(),
            known_hosts_path: "/known_hosts".into(),
            control_path: "/ctl".into(),
            session_socket: "/socket".into(),
        };
        // More than a pipe holds, so somebody has to read it.
        let contents = vec![0; 1 << 20];
        let save = |script: &str| {
            let mut ssh = TokioCommand::new("sh");
            ssh.args(["-c", script]);
            save_on_target(ssh, &target, "paste.png", &contents)
        };
        let refused = save("echo 'Permission denied (publickey).' >&2; exit 255");
        let refused = refused.await.unwrap();
        assert_eq!(refused.status.code(), Some(255));
        assert_eq!(
            command_output_message(&refused.stderr),
            "Permission denied (publickey)."
        );
        let error = save("exit 0").await.unwrap_err();
        assert!(error.to_string().contains("failed to stream"), "{error:#}");
        let saved = save("cat > /dev/null; echo /home/john/paste.png").await;
        assert_eq!(saved.unwrap().stdout, b"/home/john/paste.png\n");
    }

    #[tokio::test]
    async fn a_target_cannot_send_endless_output() {
        let run = |script: &str| {
            let child = TokioCommand::new("sh")
                .args(["-c", script])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            timeout(Duration::from_secs(5), limited_output(child))
        };
        for endless in ["yes", "yes >&2"] {
            let error = run(endless).await.unwrap().unwrap_err();
            assert!(error.to_string().contains("too much output"));
        }
        let output = run("printf out; printf err >&2; exit 3").await.unwrap();
        let output = output.unwrap();
        assert_eq!(output.stdout, b"out");
        assert_eq!(output.stderr, b"err");
        assert_eq!(output.status.code(), Some(3));
    }

    #[test]
    fn the_largest_upload_fits_in_one_message() {
        let largest = BASE64_STANDARD.encode(vec![0; WEB_TERMINAL_UPLOAD_MAX_BYTES]);
        let message = json!({
            "type": "upload_file",
            "request_id": Uuid::new_v4(),
            "filename": "x".repeat(160),
            "contents_base64": "",
        });
        let size = message.to_string().len() + largest.len();
        assert!(size <= WEB_TERMINAL_MESSAGE_MAX_BYTES, "{size}");
    }

    #[test]
    fn host_key_response_control_deserializes() {
        let control: WebTerminalControl =
            serde_json::from_value(json!({"type": "host_key_response", "accepted": true})).unwrap();

        match control {
            WebTerminalControl::HostKeyResponse { accepted } => assert!(accepted),
            _ => panic!("expected host key response"),
        }
    }

    #[test]
    fn upload_file_control_deserializes() {
        let request_id = Uuid::new_v4();
        let control: WebTerminalControl = serde_json::from_value(json!({
            "type": "upload_file",
            "request_id": request_id,
            "filename": "portal-paste-20260703-120000-abc.png",
            "contents_base64": "cG5n"
        }))
        .unwrap();

        match control {
            WebTerminalControl::UploadFile {
                request_id: parsed_id,
                filename,
                contents_base64,
            } => {
                assert_eq!(parsed_id, request_id);
                assert_eq!(filename, "portal-paste-20260703-120000-abc.png");
                assert_eq!(contents_base64, "cG5n");
            }
            _ => panic!("expected upload file"),
        }
    }

    #[test]
    fn upload_filename_validation_rejects_path_traversal() {
        validate_upload_filename("portal-paste-20260703-120000-abc.png").unwrap();
        assert!(validate_upload_filename("../secret.png").is_err());
        assert!(validate_upload_filename("portal-paste.png;touch-owned.png").is_err());
        assert!(validate_upload_filename(".hidden.png").is_err());
        assert!(validate_upload_filename("portal-paste.jpg").is_err());
    }

    #[test]
    fn remote_upload_command_writes_private_cache_path() {
        let command = remote_upload_shell_command("portal-paste-20260703-120000-abc.png");

        assert!(command.starts_with("/bin/sh -c "));
        assert!(!command.starts_with("filename="));
        assert!(!command.contains("\\''"));
        assert!(command.contains("portal/pastes"));
        assert!(command.contains("umask 077"));
        assert!(command.contains("chmod 600"));
        assert!(command.contains("cat > \"$path\""));
    }

    #[test]
    fn target_os_detection_works_in_the_login_shell_of_the_target() {
        let command = target_os_shell_command();
        assert!(command.starts_with("/bin/sh -c '"), "{command}");
        // Like sshd: the login shell gets the whole command as one argument.
        for shell in ["sh", "bash", "fish"] {
            let Ok(output) = Command::new(shell).arg("-c").arg(&command).output() else {
                eprintln!("skipping {shell}; it is not installed");
                continue;
            };
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "{shell}: {error}");
            let found = parse_target_os_output(&output.stdout).unwrap();
            assert_eq!(found.uname, "Linux", "{shell}");
            let node = fs::read_to_string("/proc/sys/kernel/hostname").unwrap();
            assert_eq!(found.node.as_deref(), Some(node.trim()), "{shell}");
        }
    }

    #[test]
    fn target_os_detection_parses_linux_distribution_data() {
        let detection =
            parse_target_os_output(b"Welcome back!\nLinux\nweb-1.example.net\n__PORTAL_OS_RELEASE__\nID=ubuntu\nID_LIKE=debian\n")
                .unwrap();

        assert_eq!(
            detection,
            TargetOsDetection {
                uname: "Linux".to_string(),
                node: Some("web-1.example.net".to_string()),
                os_release: Some("ID=ubuntu\nID_LIKE=debian".to_string()),
            }
        );
    }

    #[test]
    fn target_os_detection_accepts_non_linux_without_os_release() {
        // Neither does it need a name, and one that is none does not count.
        for node in ["", "two words", "\x1b[31mred"] {
            let output = format!("FreeBSD\n{node}\n__PORTAL_OS_RELEASE__\n");
            assert_eq!(
                parse_target_os_output(output.as_bytes()).unwrap(),
                TargetOsDetection {
                    uname: "FreeBSD".to_string(),
                    node: None,
                    os_release: None,
                }
            );
        }
    }

    #[test]
    fn target_os_detection_rejects_malformed_output() {
        assert!(parse_target_os_output(b"Linux\nweb-1\nID=ubuntu\n").is_err());
        assert!(parse_target_os_output(b"__PORTAL_OS_RELEASE__\nID=ubuntu\n").is_err());
    }

    #[test]
    fn public_url_is_canonicalized_to_origin() {
        assert_eq!(
            canonicalize_public_url("https://portal.example.ts.net/").unwrap(),
            "https://portal.example.ts.net"
        );
        assert_eq!(
            canonicalize_public_url("https://portal.example.ts.net:8443/path?x=1").unwrap(),
            "https://portal.example.ts.net:8443"
        );
    }

    #[test]
    fn public_url_rejects_non_http_urls() {
        assert!(canonicalize_public_url("portal.example.ts.net").is_err());
        assert!(canonicalize_public_url("ssh://portal.example.ts.net").is_err());
    }

    #[test]
    fn session_preview_strips_script_recorder_header() {
        let state_dir =
            std::path::PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(logs_dir(&state_dir)).unwrap();
        let session_id = Uuid::new_v4();
        let log = logs_dir(&state_dir).join(format!("{session_id}.typescript"));
        std::fs::write(
            &log,
            b"Script started on 2026-04-27 14:29:29+00:00 [COMMAND=\"ssh host\"]\nreal motd\n",
        )
        .unwrap();

        let (preview_base64, truncated) = session_preview(&log, 1024).unwrap();
        let preview = BASE64_STANDARD.decode(preview_base64.unwrap()).unwrap();
        let _ = std::fs::remove_dir_all(&state_dir);

        assert!(!truncated);
        assert_eq!(preview, b"real motd\n");
    }

    #[test]
    fn session_preview_caps_requested_bytes() {
        let state_dir =
            std::path::PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(logs_dir(&state_dir)).unwrap();
        let session_id = Uuid::new_v4();
        let log = logs_dir(&state_dir).join(format!("{session_id}.typescript"));
        std::fs::write(
            &log,
            vec![b'x'; (MAX_WEB_SESSION_PREVIEW_BYTES + 1) as usize],
        )
        .unwrap();

        let (preview_base64, truncated) =
            session_preview(&log, MAX_WEB_SESSION_PREVIEW_BYTES * 8).unwrap();
        let preview = BASE64_STANDARD.decode(preview_base64.unwrap()).unwrap();
        let _ = std::fs::remove_dir_all(&state_dir);

        assert!(truncated);
        assert_eq!(preview.len(), MAX_WEB_SESSION_PREVIEW_BYTES as usize);
    }

    #[test]
    fn listed_sessions_tell_the_last_output_without_a_preview() {
        let state = test_state();
        let (now, session_id) = (Utc::now(), Uuid::new_v4());
        ensure_session_dirs(&state.state_dir).unwrap();
        let metadata = SessionMetadata {
            schema_version: 1,
            session_id,
            session_name: format!("portal-{session_id}"),
            display_name: None,
            target_host: "example.internal".to_string(),
            target_port: 22,
            target_user: "john".to_string(),
            created_at: now,
            updated_at: now,
            ended_at: None,
            process_group_id: None,
            process_id: None,
            runtime_generation: None,
        };
        save_session_metadata(&state.state_dir, &metadata).unwrap();
        let list = || {
            let query = SessionsQuery {
                active: false,
                include_preview: false,
                preview_bytes: 0,
            };
            listed_sessions(&state.state_dir, query, &state.activity)
                .unwrap()
                .remove(0)
        };
        assert!(list().last_output_at.is_none());
        let log = logs_dir(&state.state_dir).join(format!("{session_id}.typescript"));
        std::fs::write(log, b"output").unwrap();
        let listed = list();
        assert!(listed.last_output_at.is_some());
        assert!(listed.preview_base64.is_none());
        fs::remove_dir_all(&state.state_dir).unwrap();
    }

    #[test]
    fn delete_session_marks_metadata_ended_and_removes_socket() {
        let state_dir =
            std::path::PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        ensure_session_dirs(&state_dir).unwrap();
        let session_id = Uuid::new_v4();
        let now = Utc::now();
        let metadata = SessionMetadata {
            schema_version: 1,
            session_id,
            session_name: format!("portal-{session_id}"),
            display_name: None,
            target_host: "example.internal".to_string(),
            target_port: 22,
            target_user: "john".to_string(),
            created_at: now,
            updated_at: now,
            ended_at: None,
            process_group_id: None,
            process_id: None,
            runtime_generation: None,
        };
        save_session_metadata(&state_dir, &metadata).unwrap();
        std::fs::write(sessions_socket_path(&state_dir, session_id), b"").unwrap();

        let signaled = delete_session(&state_dir, session_id).unwrap();
        let metadata = load_session_metadata(&state_dir, session_id)
            .unwrap()
            .unwrap();
        let _ = std::fs::remove_dir_all(&state_dir);

        assert!(!signaled);
        assert!(metadata.ended_at.is_some());
        assert!(metadata.process_group_id.is_none());
        assert!(metadata.process_id.is_none());
        assert!(!sessions_socket_path(&state_dir, session_id).exists());
    }

    #[test]
    fn session_display_name_validation_and_persistence_are_strict() {
        let state_dir =
            std::path::PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        ensure_session_dirs(&state_dir).unwrap();
        let session_id = Uuid::new_v4();
        let now = Utc::now();
        save_session_metadata(
            &state_dir,
            &SessionMetadata {
                schema_version: 1,
                session_id,
                session_name: format!("portal-{session_id}"),
                display_name: None,
                target_host: "example.internal".to_string(),
                target_port: 22,
                target_user: "john".to_string(),
                created_at: now,
                updated_at: now,
                ended_at: None,
                process_group_id: None,
                process_id: None,
                runtime_generation: None,
            },
        )
        .unwrap();

        let name = validate_session_display_name(json!("  Production deploy  ")).unwrap();
        let metadata = update_session_display_name(&state_dir, session_id, name).unwrap();
        assert_eq!(metadata.schema_version, crate::METADATA_SCHEMA_VERSION);
        assert_eq!(metadata.display_name.as_deref(), Some("Production deploy"));
        assert!(metadata.updated_at >= now);

        let reloaded = load_session_metadata(&state_dir, session_id)
            .unwrap()
            .unwrap();
        assert_eq!(reloaded.display_name.as_deref(), Some("Production deploy"));
        assert!(
            validate_session_display_name(Value::Null)
                .unwrap()
                .is_none()
        );
        assert!(validate_session_display_name(json!("")).is_err());
        assert!(validate_session_display_name(json!("line\nbreak")).is_err());
        assert!(validate_session_display_name(json!(42)).is_err());
        assert!(validate_session_display_name(json!("x".repeat(81))).is_err());

        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[test]
    fn owner_registration_supports_legacy_totp_column() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"
            CREATE TABLE users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                totp_secret TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            "#,
        )
        .unwrap();
        init_db(&db).unwrap();
        let (live, _) = broadcast::channel(16);
        let state = AppState {
            db: Arc::new(Mutex::new(db)),
            state_dir: std::path::PathBuf::from("/tmp")
                .join(format!("portal-test-{}", Uuid::new_v4())),
            public_url: "http://portal.localhost:8080".to_string(),
            live,
            flows: Default::default(),
            activity: Arc::default(),
            downloads: Arc::default(),
            logins_ended: watch::Sender::new(()),
            stopping: Arc::new(AtomicBool::new(false)),
        };

        insert_user(&state.db.lock().unwrap(), Uuid::new_v4(), "owner", "").unwrap();

        let db = state.db.lock().unwrap();
        let (password_hash, totp_secret): (String, String) = db
            .query_row(
                "SELECT password_hash, totp_secret FROM users WHERE username = 'owner'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(password_hash.is_empty());
        assert!(totp_secret.is_empty());
    }

    #[test]
    fn sync_v2_defaults_to_service_payloads() {
        let state = test_state();
        let services = load_sync_v2(&state, "user-1").unwrap();

        assert_eq!(services.get("hosts").unwrap().revision, "0");
        assert!(
            services
                .get("hosts")
                .unwrap()
                .payload
                .get("hosts")
                .is_some()
        );
        assert!(!services.contains_key("settings"));
        assert!(
            services
                .get("snippets")
                .unwrap()
                .payload
                .get("snippets")
                .is_some()
        );
        assert!(services.get("vault").unwrap().payload.get("keys").is_some());
    }

    #[test]
    fn sync_v2_updates_one_service_and_rejects_stale_revision() {
        let state = test_state();
        let mut services = HashMap::new();
        services.insert(
            "hosts".to_string(),
            SyncV2ServicePut {
                expected_revision: "0".to_string(),
                payload: json!({"hosts": [{"id": "host-1"}], "groups": []}),
                tombstones: json!([]),
            },
        );

        let updated = save_sync_v2(&state, "user-1", SyncV2PutRequest { services }).unwrap();
        let revision = updated.get("hosts").unwrap().revision.clone();
        assert_ne!(revision, "0");

        let mut stale = HashMap::new();
        stale.insert(
            "hosts".to_string(),
            SyncV2ServicePut {
                expected_revision: "0".to_string(),
                payload: json!({"hosts": [], "groups": []}),
                tombstones: json!([]),
            },
        );
        let error = save_sync_v2(&state, "user-1", SyncV2PutRequest { services: stale })
            .unwrap_err()
            .to_string();
        assert!(error.contains("revision conflict for hosts"));
    }

    /// What the devices that got through stored, after all tried at once.
    fn save_from_many_devices<T: Send>(save: impl Fn(usize) -> Result<T> + Sync) -> Vec<T> {
        const DEVICES: usize = 8;
        let barrier = std::sync::Barrier::new(DEVICES);
        let (barrier, save) = (&barrier, &save);
        thread::scope(|scope| {
            let devices: Vec<_> = (0..DEVICES)
                .map(|device| {
                    scope.spawn(move || {
                        barrier.wait();
                        save(device)
                    })
                })
                .collect();
            devices
                .into_iter()
                .filter_map(|device| device.join().unwrap().ok())
                .collect()
        })
    }

    #[test]
    fn simultaneous_saves_of_one_revision_have_one_winner() {
        let state = test_state();
        for _ in 0..20 {
            let current = load_sync_v2(&state, "user-1").unwrap();
            let saved = save_from_many_devices(|device| {
                let put = SyncV2ServicePut {
                    expected_revision: current["hosts"].revision.clone(),
                    payload: json!({"hosts": [{"id": device}], "groups": []}),
                    tombstones: json!([]),
                };
                let services = HashMap::from([("hosts".to_string(), put)]);
                save_sync_v2(&state, "user-1", SyncV2PutRequest { services })
            });
            assert_eq!(saved.len(), 1);
            let stored = &load_sync_v2(&state, "user-1").unwrap()["hosts"];
            assert_eq!(stored.revision, saved[0]["hosts"].revision);
            assert_eq!(stored.payload, saved[0]["hosts"].payload);
        }
    }

    #[test]
    fn a_conflict_in_one_service_saves_none_of_them() {
        let state = test_state();
        let put = |expected_revision: &str| SyncV2ServicePut {
            expected_revision: expected_revision.to_string(),
            payload: json!({"changed": true}),
            tombstones: json!([]),
        };
        let services = HashMap::from([
            ("hosts".to_string(), put("0")),
            ("vault".to_string(), put("0")),
            ("snippets".to_string(), put("stale")),
        ]);
        assert!(save_sync_v2(&state, "user-1", SyncV2PutRequest { services }).is_err());
        for service in load_sync_v2(&state, "user-1").unwrap().values() {
            assert_eq!(service.revision, "0");
        }
    }

    #[test]
    fn sync_revision_map_contains_service_revisions_only() {
        let mut services = HashMap::new();
        services.insert(
            "hosts".to_string(),
            SyncServiceState {
                revision: "rev-hosts".to_string(),
                payload: json!({"hosts": []}),
                tombstones: json!([]),
            },
        );

        let revisions = revision_map(&services);

        assert_eq!(revisions.get("hosts"), Some(&"rev-hosts".to_string()));
        assert_eq!(revisions.len(), 1);
    }

    #[test]
    fn sync_event_serializes_revision_payload() {
        let mut revisions = HashMap::new();
        revisions.insert("vault".to_string(), "rev-vault".to_string());

        let event = sync_event(revisions).unwrap();
        let debug = format!("{event:?}");

        assert!(debug.contains("sync"));
        assert!(debug.contains("rev-vault"));
    }
}
