use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::unix::process::{CommandExt, ExitStatusExt, parent_id};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use clap::{Parser, Subcommand, ValueEnum};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

mod keeper;
mod runtime;
mod web;

const DEFAULT_STATE_DIR: &str = "/var/lib/portal";
const MAX_REPLAY_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_MAX_LOG_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_PRUNE_ENDED_OLDER_THAN_DAYS: i64 = 14;
const LIVE_LOG_COMPACT_INTERVAL: Duration = Duration::from_millis(500);
const API_VERSION: u16 = 1;
const METADATA_SCHEMA_VERSION: u16 = 2;

#[derive(Debug, Parser)]
#[command(name = "portal")]
#[command(about = "Portal: SSH terminals, hosts and keys in the browser, from your own server")]
struct Cli {
    #[arg(long, env = "PORTAL_STATE_DIR", default_value = DEFAULT_STATE_DIR)]
    state_dir: PathBuf,

    /// Maximum bytes to retain for live and ended session logs. Set 0 to disable truncation.
    #[arg(
        long,
        env = "PORTAL_MAX_LOG_BYTES",
        default_value_t = DEFAULT_MAX_LOG_BYTES
    )]
    max_log_bytes: u64,

    /// Session output logging mode. Use disabled to avoid storing terminal output.
    #[arg(
        long,
        env = "PORTAL_LOGGING_MODE",
        value_enum,
        default_value_t = LoggingMode::Full
    )]
    logging_mode: LoggingMode,

    /// Comma-separated allowlist for target hosts. Supports exact names, '*' wildcards, and IP CIDR ranges.
    #[arg(long, env = "PORTAL_ALLOWED_TARGETS", value_delimiter = ',')]
    allowed_targets: Vec<String>,

    #[command(subcommand)]
    command: CommandKind,
}

#[derive(Debug, Subcommand)]
enum CommandKind {
    /// List known server sessions as JSON.
    List {
        #[arg(long)]
        active: bool,
        #[arg(long)]
        include_preview: bool,
        #[arg(long, default_value_t = 512 * 1024)]
        preview_bytes: u64,
        #[arg(long, value_enum, default_value_t = ListFormat::Legacy)]
        format: ListFormat,
    },
    /// Check dependencies, state directory permissions, and runtime assumptions.
    Doctor {
        #[arg(long)]
        json: bool,
    },
    /// Create a one-time link that registers an owner passkey: the first
    /// passkey (creating the owner), another passkey, or a replacement for all
    /// of them. Only the local service administrator can run it.
    OwnerSetup {
        #[arg(long)]
        json: bool,
        #[arg(long, value_enum, default_value_t = web::SetupMode::Setup)]
        mode: web::SetupMode,
        /// Account name for a new owner; an existing owner keeps its name.
        #[arg(long)]
        username: Option<String>,
    },
    /// Read owner existence without exposing account details.
    BootstrapStatus {
        #[arg(long)]
        json: bool,
    },
    /// Delete old ended sessions and trim old logs.
    Prune {
        #[arg(long, default_value_t = DEFAULT_PRUNE_ENDED_OLDER_THAN_DAYS)]
        ended_older_than_days: i64,
        #[arg(long)]
        max_log_bytes: Option<u64>,
        #[arg(long)]
        dry_run: bool,
    },
    /// Print Portal version and API compatibility information.
    Version {
        #[arg(long)]
        json: bool,
    },
    /// Attach to an existing session or create it when missing.
    Attach {
        #[arg(long)]
        session_id: Uuid,
        #[arg(long)]
        target_host: String,
        #[arg(long, default_value_t = 22)]
        target_port: u16,
        #[arg(long)]
        target_user: String,
        #[arg(long, default_value_t = 80)]
        cols: u16,
        #[arg(long, default_value_t = 24)]
        rows: u16,
        #[arg(long, hide = true)]
        identity_file: Option<PathBuf>,
        #[arg(long, hide = true)]
        interactive_auth: bool,
        #[arg(long, hide = true, default_value_t = MAX_REPLAY_BYTES)]
        replay_bytes: u64,
    },
    /// Run the Portal server: the web client, sign-in, sync and terminals.
    Web {
        #[arg(long, default_value = "0.0.0.0:8080")]
        bind: String,
        #[arg(long, env = "PORTAL_PUBLIC_URL")]
        public_url: Option<String>,
    },
    /// Keep terminals open while `portal web` restarts: start and end them for it. The web server
    /// uses this when PORTAL_KEEPER=required is set for it.
    Keep {
        /// Only tell whether it is running.
        #[arg(long)]
        check: bool,
    },
    /// Internal recorder used inside detached dtach sessions.
    #[command(hide = true)]
    Record {
        #[arg(long)]
        log_path: PathBuf,
        #[arg(long)]
        max_log_bytes: u64,
        #[arg(long)]
        command: String,
    },
    /// Internal: what `portal keep` runs inside dtach.
    #[command(hide = true)]
    Held {
        #[arg(long)]
        socket: PathBuf,
        #[arg(long)]
        command: String,
        #[arg(long)]
        log_path: Option<PathBuf>,
        #[arg(long, default_value_t = 0)]
        max_log_bytes: u64,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum ListFormat {
    /// Backward-compatible JSON array.
    Legacy,
    /// Versioned response object.
    V1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum LoggingMode {
    Full,
    Disabled,
}

#[derive(Debug, Serialize)]
struct VersionResponse {
    version: &'static str,
    api_version: u16,
    metadata_schema_version: u16,
}

#[derive(Debug, Serialize, Deserialize)]
struct SessionMetadata {
    #[serde(default = "default_metadata_schema_version")]
    schema_version: u16,
    session_id: Uuid,
    #[serde(alias = "abduco_name")]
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

fn default_metadata_schema_version() -> u16 {
    METADATA_SCHEMA_VERSION
}

#[derive(Debug, Serialize)]
struct ListedSession {
    #[serde(flatten)]
    metadata: SessionMetadata,
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_output_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_base64: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    preview_truncated: bool,
}

#[derive(Debug, Serialize)]
struct ListResponse {
    api_version: u16,
    generated_at: DateTime<Utc>,
    sessions: Vec<ListedSession>,
}

#[derive(Debug, Serialize)]
struct AuditEntry {
    timestamp: DateTime<Utc>,
    event: String,
    outcome: String,
    detail: Value,
}

#[derive(Debug, Serialize)]
struct DoctorReport {
    api_version: u16,
    generated_at: DateTime<Utc>,
    state_dir: PathBuf,
    run_dir: PathBuf,
    network_mode: String,
    owner_exists: Option<bool>,
    owner_ready: Option<bool>,
    active_sessions: usize,
    ok: bool,
    checks: Vec<DoctorCheck>,
}

#[derive(Debug, Serialize)]
struct DoctorCheck {
    name: String,
    ok: bool,
    message: String,
}

#[derive(Debug, Serialize)]
struct PruneReport {
    api_version: u16,
    generated_at: DateTime<Utc>,
    dry_run: bool,
    ended_older_than_days: i64,
    max_log_bytes: u64,
    deleted_sessions: Vec<Uuid>,
    truncated_logs: Vec<TruncatedLog>,
    reclaimed_bytes: u64,
}

#[derive(Debug, Serialize)]
struct TruncatedLog {
    session_id: Uuid,
    before_bytes: u64,
    after_bytes: u64,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn main() -> Result<()> {
    refuse_old_settings(env::vars_os().map(|(name, _)| name))?;
    let cli = Cli::parse();
    let state = State::new(cli.state_dir);
    let max_log_bytes = cli.max_log_bytes;
    let logging_mode = cli.logging_mode;
    let allowed_targets = cli.allowed_targets;

    match cli.command {
        CommandKind::List {
            active,
            include_preview,
            preview_bytes,
            format,
        } => list_sessions(&state, active, include_preview, preview_bytes, format),
        CommandKind::Doctor { json } => doctor(&state, json),
        CommandKind::OwnerSetup {
            json,
            mode,
            username,
        } => web::owner_setup_cli(&state.root, json, mode, username),
        CommandKind::BootstrapStatus { json } => web::bootstrap_status_cli(&state.root, json),
        CommandKind::Prune {
            ended_older_than_days,
            max_log_bytes: prune_max_log_bytes,
            dry_run,
        } => prune_sessions(
            &state,
            ended_older_than_days,
            prune_max_log_bytes.unwrap_or(max_log_bytes),
            dry_run,
        ),
        CommandKind::Version { json } => version(json),
        CommandKind::Attach {
            session_id,
            target_host,
            target_port,
            target_user,
            cols,
            rows,
            identity_file,
            interactive_auth,
            replay_bytes,
        } => attach_session(
            &state,
            AttachRequest {
                session_id,
                target_host,
                target_port,
                target_user,
                cols,
                rows,
                max_log_bytes,
                logging_mode,
                allowed_targets,
                identity_file,
                batch_mode: !interactive_auth,
                host_key_checked: false,
                control_path: None,
                replay_bytes,
                attach_only: false,
                dtach_keys: true,
            },
        ),
        CommandKind::Web { bind, public_url } => web::run(state.root, bind, public_url),
        CommandKind::Keep { check: true } => keeper::check(&state.root),
        CommandKind::Keep { check: false } => keeper::keep(&state.root),
        CommandKind::Record {
            log_path,
            max_log_bytes,
            command,
        } => record_session(&log_path, max_log_bytes, &command),
        CommandKind::Held {
            socket,
            command,
            log_path,
            max_log_bytes,
        } => {
            let recording = log_path.map(|log_path| keeper::Recording {
                log_path,
                max_log_bytes,
            });
            keeper::run_when_attached(&socket, &command, recording)
        }
    }
}

/// Portal was called Portal Hub, and so were its settings. One that no longer counts
/// must not go unnoticed: it can be the list of allowed targets.
fn refuse_old_settings(names: impl Iterator<Item = OsString>) -> Result<()> {
    for name in names {
        if let Some(setting) = name
            .to_str()
            .and_then(|name| name.strip_prefix("PORTAL_HUB_"))
        {
            if setting == "SSH_PORT" {
                bail!("remove PORTAL_HUB_SSH_PORT: Portal has no SSH port of its own any more");
            }
            bail!("PORTAL_HUB_{setting} is now called PORTAL_{setting}; rename it");
        }
    }
    Ok(())
}

fn list_sessions(
    state: &State,
    active_only: bool,
    include_preview: bool,
    preview_bytes: u64,
    format: ListFormat,
) -> Result<()> {
    let preview_bytes = preview_bytes.min(MAX_REPLAY_BYTES);
    let sessions = listed_sessions(state, active_only, include_preview, preview_bytes)?;
    state.audit(
        "session_list",
        "success",
        json!({
            "active_only": active_only,
            "include_preview": include_preview,
            "session_count": sessions.len(),
        }),
    )?;

    match format {
        ListFormat::Legacy => println!("{}", serde_json::to_string_pretty(&sessions)?),
        ListFormat::V1 => println!(
            "{}",
            serde_json::to_string_pretty(&ListResponse {
                api_version: API_VERSION,
                generated_at: Utc::now(),
                sessions,
            })?
        ),
    }

    Ok(())
}

fn listed_sessions(
    state: &State,
    active_only: bool,
    include_preview: bool,
    preview_bytes: u64,
) -> Result<Vec<ListedSession>> {
    let mut sessions = Vec::new();
    for metadata in state.load_sessions()? {
        let active = state.is_running(&metadata)?;
        if active_only && !active {
            continue;
        }

        let log_path = state.session_log_path(metadata.session_id);
        let last_output_at = file_modified_at(&log_path)?;
        let (preview_base64, preview_truncated) = if include_preview {
            match read_log_tail(&log_path, preview_bytes)? {
                Some((bytes, truncated)) => (Some(BASE64_STANDARD.encode(bytes)), truncated),
                None => (None, false),
            }
        } else {
            (None, false)
        };

        sessions.push(ListedSession {
            metadata,
            active,
            last_output_at,
            preview_base64,
            preview_truncated,
        });
    }

    Ok(sessions)
}

/// Starting a session again would replace its recorded output.
const SESSION_ENDED: &str = "this session has ended";

struct AttachRequest {
    session_id: Uuid,
    target_host: String,
    target_port: u16,
    target_user: String,
    cols: u16,
    rows: u16,
    max_log_bytes: u64,
    logging_mode: LoggingMode,
    allowed_targets: Vec<String>,
    identity_file: Option<PathBuf>,
    batch_mode: bool,
    /// The key of the target is in `known_hosts`, so SSH may accept no other.
    host_key_checked: bool,
    control_path: Option<PathBuf>,
    replay_bytes: u64,
    /// Open the session only when it is running; never start it (again).
    attach_only: bool,
    /// Ctrl+\ leaves the session and Ctrl+Z suspends this command. In a browser both keys are
    /// for the program in the terminal.
    dtach_keys: bool,
}

struct PreparedAttach {
    session_id: Uuid,
    target_host: String,
    target_port: u16,
    target_user: String,
    cols: u16,
    rows: u16,
    max_log_bytes: u64,
    logging_mode: LoggingMode,
    log_path: PathBuf,
    metadata: SessionMetadata,
    should_replay: bool,
    replay_bytes: u64,
    argv: Vec<OsString>,
    /// What the keeper has to start before anybody can attach to it.
    start: Option<(keeper::Keeper, keeper::Start)>,
}

fn attach_session(state: &State, request: AttachRequest) -> Result<()> {
    let mut prepared = prepare_attach_session(state, request)?;
    prepared.start_in_keeper(state)?;
    let mut command = prepared.command();
    command
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut child = command.spawn().context("failed to start dtach")?;
    prepared.record_process_id(state, i32::try_from(child.id()).ok())?;

    prepared.replay_if_requested()?;

    let status = child.wait().context("failed to wait for dtach")?;
    finish_attach_session(state, prepared, status.success())?;

    if status.success() {
        return Ok(());
    }

    match status.code() {
        Some(code) => std::process::exit(code),
        None => std::process::exit(128 + status.signal().unwrap_or(1)),
    }
}

fn prepare_attach_session(state: &State, request: AttachRequest) -> Result<PreparedAttach> {
    validate_target(
        &request.target_host,
        request.target_port,
        &request.target_user,
    )?;
    validate_target_allowed(&request.target_host, &request.allowed_targets)?;
    ensure_binary("dtach").context("install dtach on the server")?;
    ensure_binary("ssh").context("install OpenSSH client on the server")?;
    if request.logging_mode == LoggingMode::Full {
        ensure_binary("script").context("install util-linux on the server")?;
    }

    state.ensure_dirs()?;
    let session_name = format!("portal-{}", request.session_id);
    let socket_path = state.session_socket_path(request.session_id);
    let now = Utc::now();
    let existing = state.load_session(request.session_id)?;
    let should_replay = match &existing {
        Some(session) => state.is_running(session)?,
        None => false,
    };
    if let Some(session) = &existing
        && !should_replay
    {
        check_session_target(
            (
                &session.target_host,
                session.target_port,
                &session.target_user,
            ),
            (
                &request.target_host,
                request.target_port,
                &request.target_user,
            ),
        )?;
    }
    if request.attach_only && !should_replay {
        bail!(SESSION_ENDED);
    }
    // Before anything is written: without its keeper the server starts no terminal.
    let keeper = (keeper::required() && !should_replay)
        .then(|| keeper::Keeper::reach_patiently(&state.root))
        .transpose()?;
    let generation = match &keeper {
        Some(keeper) => Some(keeper.generation.clone()),
        None => runtime::generation(&state.root)?,
    };
    // The keeper does this by itself, when it starts the session.
    let starts_here = !should_replay && keeper.is_none();
    if starts_here {
        remove_file_if_exists(&socket_path)?;
        remove_file_if_exists(state.control_socket_path(request.session_id))?;
    }
    let mut metadata = existing
        .map(|mut existing| {
            existing.updated_at = now;
            existing.ended_at = None;
            existing.process_group_id = None;
            existing.process_id = None;
            existing
        })
        .unwrap_or(SessionMetadata {
            schema_version: METADATA_SCHEMA_VERSION,
            session_id: request.session_id,
            session_name,
            display_name: None,
            target_host: request.target_host.clone(),
            target_port: request.target_port,
            target_user: request.target_user.clone(),
            created_at: now,
            updated_at: now,
            ended_at: None,
            process_group_id: None,
            process_id: None,
            runtime_generation: None,
        });
    metadata.runtime_generation = generation;
    state.save_session(&metadata)?;

    let log_path = state.session_log_path(request.session_id);
    if request.logging_mode == LoggingMode::Full && starts_here {
        remove_file_if_exists(&log_path)?;
    }

    let start = session_start(&request, &state.known_hosts_path(), &log_path);
    let mut argv = dtach_argv(
        if keeper::required() { "-a" } else { "-A" },
        &socket_path,
        request.dtach_keys,
    );
    if !keeper::required() {
        argv.extend(session_argv(&start)?);
    }

    Ok(PreparedAttach {
        session_id: request.session_id,
        target_host: request.target_host,
        target_port: request.target_port,
        target_user: request.target_user,
        cols: request.cols,
        rows: request.rows,
        max_log_bytes: request.max_log_bytes,
        logging_mode: request.logging_mode,
        log_path,
        metadata,
        should_replay,
        replay_bytes: request.replay_bytes,
        argv,
        start: keeper.map(|keeper| (keeper, start)),
    })
}

/// Everything that starting a session needs, whoever starts it.
fn session_start(request: &AttachRequest, known_hosts: &Path, log_path: &Path) -> keeper::Start {
    keeper::Start {
        session_id: request.session_id,
        command: target_ssh_command(
            request.rows,
            request.cols,
            known_hosts,
            request.target_port,
            &request.target_user,
            &request.target_host,
            request.identity_file.as_deref(),
            request.batch_mode,
            request.host_key_checked,
            request.control_path.as_deref(),
        ),
        environment: terminal_environment(request.cols, request.rows)
            .map(|(name, value)| (name.to_string(), value))
            .into(),
        recording: (request.logging_mode == LoggingMode::Full).then(|| keeper::Recording {
            log_path: log_path.to_path_buf(),
            max_log_bytes: request.max_log_bytes,
        }),
    }
}

/// An ended session is not started again on another target: it would run under the
/// name of the old one. Opening a running session goes by its id alone, because the
/// host can have another address by then.
fn check_session_target(session: (&str, u16, &str), asked: (&str, u16, &str)) -> Result<()> {
    let (host, port, user) = session;
    if host.eq_ignore_ascii_case(asked.0) && (port, user) == (asked.1, asked.2) {
        return Ok(());
    }
    bail!(
        "this session belongs to {user} on {host}, port {port}; start a new session for another target"
    )
}

/// `-a` attaches to a session, `-A` also starts it when it is not running.
fn dtach_argv(mode: &str, socket_path: &Path, dtach_keys: bool) -> Vec<OsString> {
    let mut argv = vec!["dtach".into(), mode.into(), socket_path.into()];
    if !dtach_keys {
        argv.extend(["-E".into(), "-z".into()]);
    }
    argv.extend(["-r".into(), "winch".into()]);
    argv
}

/// What runs in a session that this process starts itself.
fn session_argv(start: &keeper::Start) -> Result<[OsString; 3]> {
    let shell_command = match &start.recording {
        Some(recording) => {
            record_session_command(&recording.log_path, recording.max_log_bytes, &start.command)?
        }
        None => start.command.clone(),
    };
    Ok(["sh".into(), "-lc".into(), shell_command.into()])
}

fn terminal_environment(cols: u16, rows: u16) -> [(&'static str, String); 5] {
    [
        // `script` runs its command with this. Without it, that is the shell of the account,
        // and an account for a service often has one that only says no (nologin).
        ("SHELL", "/bin/sh".to_string()),
        ("TERM", "xterm-256color".to_string()),
        ("COLORTERM", "truecolor".to_string()),
        ("COLUMNS", cols.to_string()),
        ("LINES", rows.to_string()),
    ]
}

impl PreparedAttach {
    /// With a keeper a new session has to run before anybody can attach to it.
    fn start_in_keeper(&mut self, state: &State) -> Result<()> {
        let Some((mut keeper, start)) = self.start.take() else {
            return Ok(());
        };
        match keeper.start(start) {
            Ok(started) => self.should_replay = !started,
            Err(error) => {
                self.metadata.ended_at = Some(Utc::now());
                state.save_session(&self.metadata)?;
                return Err(error);
            }
        }
        Ok(())
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.argv[0]);
        command.args(&self.argv[1..]);
        self.apply_env_to_command(&mut command);
        command
    }

    fn command_builder(&self, controlling_tty: bool) -> CommandBuilder {
        let mut command = CommandBuilder::from_argv(self.argv.clone());
        command.set_controlling_tty(controlling_tty);
        self.apply_env_to_command_builder(&mut command);
        command
    }

    fn record_process_id(&mut self, state: &State, process_id: Option<i32>) -> Result<()> {
        self.metadata.process_id = process_id;
        self.metadata.updated_at = Utc::now();
        state.save_session(&self.metadata)
    }

    fn replay_if_requested(&self) -> Result<()> {
        if self.logging_mode == LoggingMode::Full && self.should_replay && self.replay_bytes > 0 {
            thread::sleep(Duration::from_millis(75));
            replay_log_tail(&self.log_path, self.replay_bytes.min(MAX_REPLAY_BYTES))?;
        }
        Ok(())
    }

    fn apply_env_to_command(&self, command: &mut Command) {
        command.envs(terminal_environment(self.cols, self.rows));
    }

    fn apply_env_to_command_builder(&self, command: &mut CommandBuilder) {
        for (key, value) in terminal_environment(self.cols, self.rows) {
            command.env(key, value);
        }
    }
}

/// Returns whether the session is over, and not only this look at it.
fn finish_attach_session(state: &State, prepared: PreparedAttach, success: bool) -> Result<bool> {
    let mut updated = state
        .load_session(prepared.session_id)?
        .unwrap_or(prepared.metadata);
    if updated.ended_at.is_some() {
        return Ok(true);
    }
    updated.updated_at = Utc::now();
    updated.ended_at = (!state.is_running(&updated)?).then_some(updated.updated_at);
    if updated.ended_at.is_some() {
        updated.process_group_id = None;
        updated.process_id = None;
    }
    if prepared.logging_mode == LoggingMode::Full
        && updated.ended_at.is_some()
        && prepared.max_log_bytes > 0
    {
        truncate_log_to_tail(&prepared.log_path, prepared.max_log_bytes)?;
    }
    state.save_session(&updated)?;
    let audit_success = success || updated.ended_at.is_none();
    state.audit(
        "session_attach",
        if audit_success { "success" } else { "failure" },
        json!({
            "session_id": prepared.session_id,
            "target_host": prepared.target_host,
            "target_port": prepared.target_port,
            "target_user": prepared.target_user,
            "ended": updated.ended_at.is_some(),
        }),
    )?;
    Ok(updated.ended_at.is_some())
}

fn record_session_command(
    log_path: &Path,
    max_log_bytes: u64,
    target_command: &str,
) -> Result<String> {
    let executable = portal_executable().context("failed to resolve portal executable")?;
    Ok(shell_join([
        executable.to_string_lossy().to_string(),
        "record".to_string(),
        "--log-path".to_string(),
        log_path.to_string_lossy().to_string(),
        "--max-log-bytes".to_string(),
        max_log_bytes.to_string(),
        "--command".to_string(),
        target_command.to_string(),
    ]))
}

fn portal_executable() -> Result<PathBuf> {
    let current = env::current_exe().context("failed to resolve current portal executable")?;
    if current.exists() {
        return Ok(current);
    }

    if let Some(path) = current
        .to_string_lossy()
        .strip_suffix(" (deleted)")
        .map(PathBuf::from)
        && path.exists()
    {
        return Ok(path);
    }

    if let Some(argv0) = env::args_os().next() {
        let path = PathBuf::from(argv0);
        if path.is_absolute() && path.exists() {
            return Ok(path);
        }
        if path.components().count() > 1 {
            let absolute = env::current_dir()
                .context("failed to resolve current directory")?
                .join(&path);
            if absolute.exists() {
                return Ok(absolute);
            }
        }
    }

    let installed = PathBuf::from("/usr/local/bin/portal");
    if installed.exists() {
        return Ok(installed);
    }

    Ok(current)
}

fn record_session(log_path: &Path, max_log_bytes: u64, target_command: &str) -> Result<()> {
    ensure_binary("script").context("install util-linux on the server")?;
    record_with(
        Command::new("script"),
        log_path,
        max_log_bytes,
        target_command,
    )
}

/// `script` is the command that runs it, still without its arguments.
fn record_with(
    mut script: Command,
    log_path: &Path,
    max_log_bytes: u64,
    target_command: &str,
) -> Result<()> {
    let recorder = std::process::id();
    unsafe { script.pre_exec(move || end_with(recorder)) };
    let mut child = script
        .arg("-q")
        .arg("-f")
        .arg("-a")
        .arg("-c")
        .arg(target_command)
        .arg(log_path)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .context("failed to start script recorder")?;

    let compactor = LiveLogCompactor::start(log_path.to_path_buf(), max_log_bytes);
    let status = child.wait().context("failed to wait for script recorder")?;
    if let Some(compactor) = compactor {
        compactor.stop();
    }
    if max_log_bytes > 0 {
        truncate_log_to_tail(log_path, max_log_bytes)?;
    }

    if status.success() {
        return Ok(());
    }

    match status.code() {
        Some(code) => std::process::exit(code),
        None => std::process::exit(128 + status.signal().unwrap_or(1)),
    }
}

/// Whoever ends a session takes its terminal away, and with that this process. `script` may stay:
/// up to util-linux 2.39 it does not notice, and waits for its program. Then the connection to
/// the host would stay too. So the kernel tells it to stop, and it passes that on.
///
/// Runs in the new process before `script` does, so it can do nothing but system calls.
fn end_with(parent: u32) -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM as libc::c_ulong) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // Too late for a parent that is gone already.
    if parent_id() != parent {
        return Err(io::Error::from_raw_os_error(libc::ESRCH));
    }
    Ok(())
}

fn configured_max_log_bytes() -> u64 {
    env::var("PORTAL_MAX_LOG_BYTES")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(DEFAULT_MAX_LOG_BYTES)
}

#[allow(clippy::too_many_arguments)]
fn target_ssh_command(
    rows: u16,
    cols: u16,
    known_hosts_path: &Path,
    target_port: u16,
    target_user: &str,
    target_host: &str,
    identity_file: Option<&Path>,
    batch_mode: bool,
    host_key_checked: bool,
    control_path: Option<&Path>,
) -> String {
    let mut args = vec![
        "ssh".to_string(),
        "-F".to_string(),
        "/dev/null".to_string(),
        "-tt".to_string(),
        // A host that crashed or left the network says nothing. Without these the
        // terminal looks connected for up to two hours. Two minutes leave room for a
        // switch or a router that restarts.
        "-o".to_string(),
        "ServerAliveInterval=20".to_string(),
        "-o".to_string(),
        "ServerAliveCountMax=6".to_string(),
        "-o".to_string(),
        if identity_file.is_some() {
            "IdentitiesOnly=yes".to_string()
        } else {
            "IdentitiesOnly=no".to_string()
        },
        "-o".to_string(),
        if host_key_checked {
            "StrictHostKeyChecking=yes".to_string()
        } else {
            "StrictHostKeyChecking=accept-new".to_string()
        },
        "-o".to_string(),
        host_key_alias(target_host, target_port),
        "-o".to_string(),
        format!("UserKnownHostsFile={}", known_hosts_path.display()),
        "-p".to_string(),
        target_port.to_string(),
        "-l".to_string(),
        target_user.to_string(),
    ];
    if batch_mode {
        args.push("-o".to_string());
        args.push("BatchMode=yes".to_string());
    }
    if let Some(control_path) = control_path {
        args.push("-o".to_string());
        args.push("ControlMaster=auto".to_string());
        args.push("-o".to_string());
        args.push(format!("ControlPath={}", control_path.display()));
    }
    if let Some(identity_file) = identity_file {
        args.push("-i".to_string());
        args.push(identity_file.display().to_string());
    }
    args.push("--".to_string());
    args.push(target_host.to_string());

    let ssh_invocation = shell_join(args);

    format!("stty rows {rows} cols {cols} 2>/dev/null || true; exec {ssh_invocation}")
}

/// Without this SSH looks up its own spelling of an address (`::1` for `0:0::1`),
/// which is not the name the server stored the key under.
fn host_key_alias(host: &str, port: u16) -> String {
    format!("HostKeyAlias={}", host_marker(host, port))
}

fn configured_logging_mode() -> LoggingMode {
    match env::var("PORTAL_LOGGING_MODE")
        .unwrap_or_else(|_| "full".to_string())
        .to_ascii_lowercase()
        .as_str()
    {
        "disabled" | "off" | "none" => LoggingMode::Disabled,
        _ => LoggingMode::Full,
    }
}

fn configured_allowed_targets() -> Vec<String> {
    env::var("PORTAL_ALLOWED_TARGETS")
        .ok()
        .map(|value| {
            value
                .split(',')
                .map(str::trim)
                .filter(|entry| !entry.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn version(json: bool) -> Result<()> {
    let response = VersionResponse {
        version: env!("CARGO_PKG_VERSION"),
        api_version: API_VERSION,
        metadata_schema_version: METADATA_SCHEMA_VERSION,
    };

    if json {
        println!("{}", serde_json::to_string_pretty(&response)?);
    } else {
        println!("portal {}", response.version);
        println!("API version: {}", response.api_version);
        println!(
            "Metadata schema version: {}",
            response.metadata_schema_version
        );
    }

    Ok(())
}

fn doctor(state: &State, json: bool) -> Result<()> {
    let network_mode = env::var("PORTAL_NETWORK_MODE").unwrap_or_else(|_| "host".into());
    let mut checks = vec![
        binary_check("dtach", "required for detached session persistence"),
        binary_check("ssh", "required for outbound target connections"),
        binary_check("ssh-keyscan", "required for target host verification"),
        binary_check("ssh-keygen", "required for target key fingerprints"),
        binary_check("sh", "required for session startup"),
        state_dir_check(state),
        non_root_check(),
    ];
    let signaling = runtime::check_process_signaling();
    checks.push(DoctorCheck {
        name: "session_signaling".into(),
        ok: signaling.is_ok(),
        message: match signaling {
            Ok(()) => "safe pidfd session signaling is available".into(),
            Err(_) => {
                "Linux pidfd signaling is unavailable or blocked by the container policy".into()
            }
        },
    });
    if configured_logging_mode() == LoggingMode::Full {
        checks.push(binary_check(
            "script",
            "required for replay logs and thumbnails",
        ));
    }
    match network_mode.as_str() {
        "sidecar" => checks.push(DoctorCheck { name: "network_mode".into(), ok: true,
            message: "Tailscale runs in the sidecar; check its login and private Serve readiness with the deployment helper".into() }),
        "host" => checks.push(binary_check("tailscale", "required for host-mode Tailscale networking")),
        _ => checks.push(DoctorCheck { name: "network_mode".into(), ok: false, message: "unsupported network mode".into() }),
    }
    let owner = web::owner_exists(&state.root)
        .and_then(|exists| Ok((exists, web::owner_ready(&state.root)?)));
    let (owner_exists, owner_ready) = match owner {
        Ok((exists, ready)) => (Some(exists), Some(ready)),
        Err(_) => {
            checks.push(DoctorCheck {
                name: "database".into(),
                ok: false,
                message: "the owner database could not be read".into(),
            });
            (None, None)
        }
    };
    if keeper::required() {
        // Right after an update it can need a moment.
        let keeper = keeper::Keeper::reach_patiently(&state.root);
        checks.push(DoctorCheck {
            name: "keeper".into(),
            ok: keeper.is_ok(),
            message: match keeper {
                Ok(keeper) if keeper.version == env!("CARGO_PKG_VERSION") => {
                    "terminals stay open when Portal restarts".into()
                }
                Ok(keeper) => format!(
                    "terminals stay open when Portal restarts; `portal keep` still has version {}",
                    keeper.version
                ),
                Err(error) => format!("{error:#}"),
            },
        });
    }
    if runtime::require_bootstrap() {
        checks.push(DoctorCheck {
            name: "owner_bootstrap".into(),
            ok: owner_ready == Some(true),
            message: if owner_ready == Some(true) {
                "the owner has a passkey"
            } else {
                "the owner passkey is not set up yet; finish setup in Portal or run portal owner-setup"
            }
            .into(),
        });
    }
    let active_sessions = match listed_sessions(state, true, false, 0) {
        Ok(sessions) => sessions.len(),
        Err(_) => {
            checks.push(DoctorCheck {
                name: "sessions".into(),
                ok: false,
                message: "session runtime could not be read".into(),
            });
            0
        }
    };

    let ok = checks.iter().all(|check| check.ok);
    let report = DoctorReport {
        api_version: API_VERSION,
        generated_at: Utc::now(),
        state_dir: state.root.clone(),
        run_dir: runtime::run_dir(&state.root),
        network_mode,
        owner_exists,
        owner_ready,
        active_sessions,
        ok,
        checks,
    };

    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!("Portal doctor");
        println!("State dir: {}", report.state_dir.display());
        for check in &report.checks {
            let status = if check.ok { "ok" } else { "fail" };
            println!("[{}] {} - {}", status, check.name, check.message);
        }
    }

    if ok {
        Ok(())
    } else {
        bail!("doctor found failing checks")
    }
}

fn binary_check(name: &str, purpose: &str) -> DoctorCheck {
    match command_exists(name) {
        Ok(true) => DoctorCheck {
            name: format!("binary:{name}"),
            ok: true,
            message: purpose.to_string(),
        },
        Ok(false) => DoctorCheck {
            name: format!("binary:{name}"),
            ok: false,
            message: format!("{purpose}; '{name}' was not found in PATH"),
        },
        Err(error) => DoctorCheck {
            name: format!("binary:{name}"),
            ok: false,
            message: format!("failed to check '{name}': {error}"),
        },
    }
}

fn state_dir_check(state: &State) -> DoctorCheck {
    match state.ensure_dirs().and_then(|()| state.check_writable()) {
        Ok(()) => DoctorCheck {
            name: "state_dir".to_string(),
            ok: true,
            message: "state directory exists and is writable".to_string(),
        },
        Err(error) => DoctorCheck {
            name: "state_dir".to_string(),
            ok: false,
            message: error.to_string(),
        },
    }
}

fn non_root_check() -> DoctorCheck {
    let uid = unsafe { libc::geteuid() };
    DoctorCheck {
        name: "user".to_string(),
        ok: uid != 0,
        message: if uid == 0 {
            "Portal should run as a dedicated non-root user".to_string()
        } else {
            format!("running as uid {uid}")
        },
    }
}

fn prune_sessions(
    state: &State,
    ended_older_than_days: i64,
    max_log_bytes: u64,
    dry_run: bool,
) -> Result<()> {
    state.ensure_dirs()?;
    let cutoff = Utc::now() - ChronoDuration::days(ended_older_than_days.max(0));
    let mut deleted_sessions = Vec::new();
    let mut truncated_logs = Vec::new();
    let mut reclaimed_bytes = 0u64;

    for metadata in state.load_sessions()? {
        let socket_path = state.session_socket_path(metadata.session_id);
        let active = state.is_running(&metadata)?;
        let effective_ended_at = match metadata.ended_at {
            None if !active => Some(state.last_sign_of_life(&metadata)?),
            ended_at => ended_at,
        };
        let log_path = state.session_log_path(metadata.session_id);

        if !active && effective_ended_at.is_some_and(|ended_at| ended_at <= cutoff) {
            let before = file_size(state.session_path(metadata.session_id))?
                + file_size(&log_path)?
                + file_size(&socket_path)?;
            if !dry_run {
                remove_file_if_exists(state.session_path(metadata.session_id))?;
                remove_file_if_exists(&log_path)?;
                remove_file_if_exists(&socket_path)?;
            }
            deleted_sessions.push(metadata.session_id);
            reclaimed_bytes = reclaimed_bytes.saturating_add(before);
            continue;
        }

        if !active && max_log_bytes > 0 {
            let Some((before, after)) = log_truncation_sizes(&log_path, max_log_bytes)? else {
                continue;
            };
            if !dry_run {
                truncate_log_to_tail(&log_path, max_log_bytes)?;
            }
            truncated_logs.push(TruncatedLog {
                session_id: metadata.session_id,
                before_bytes: before,
                after_bytes: after,
            });
            reclaimed_bytes = reclaimed_bytes.saturating_add(before.saturating_sub(after));
        }
    }

    println!(
        "{}",
        serde_json::to_string_pretty(&PruneReport {
            api_version: API_VERSION,
            generated_at: Utc::now(),
            dry_run,
            ended_older_than_days,
            max_log_bytes,
            deleted_sessions,
            truncated_logs,
            reclaimed_bytes,
        })?
    );

    Ok(())
}

/// The target ends up in SSH command lines and in `known_hosts`, where a leading
/// dash is an option and commas and wildcards stand for other hosts.
fn validate_target(host: &str, port: u16, user: &str) -> Result<()> {
    if !is_ip_address(host) && !is_host_name(host) {
        bail!("invalid target host");
    }
    if !is_user_name(user) {
        bail!("invalid target user");
    }
    if port == 0 {
        bail!("invalid target port");
    }
    Ok(())
}

fn is_ip_address(host: &str) -> bool {
    match host.split_once('%') {
        // A link-local address with its network interface, such as fe80::1%eth0.
        Some((address, zone)) => {
            address.parse::<Ipv6Addr>().is_ok()
                && !zone.is_empty()
                && zone
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        }
        None => host.parse::<IpAddr>().is_ok(),
    }
}

fn is_host_name(host: &str) -> bool {
    let labels = host.strip_suffix('.').unwrap_or(host);
    host.len() <= 254
        && labels.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        })
}

/// Not every login is a Unix account: there are `John Smith`, `DOMAIN\user` and
/// `user@domain`. So these are the rules of `ssh` itself, which refuses characters
/// that shells act on, and nothing that hides in a name. The contract for the start request
/// has the same ones.
fn is_user_name(user: &str) -> bool {
    (1..=256).contains(&user.chars().count())
        && !user.starts_with('-')
        && !user.contains(" -")
        && !user.ends_with('\\')
        && !user
            .chars()
            .any(|char| char.is_control() || is_hidden(char) || "'`\";&<>|(){}".contains(char))
}

/// Nobody can see these, and some of them turn the text around. They would let a name or an
/// address look like another one. The web client has the same list (`visible` in `files/paths.ts`).
fn is_hidden(char: char) -> bool {
    matches!(char,
        '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
        | '\u{180b}'..='\u{180f}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
        | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{feff}'
        | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
}

/// How `known_hosts` names a target. OpenSSH looks it up in lower case.
fn host_marker(host: &str, port: u16) -> String {
    let host = host.to_ascii_lowercase();
    if port == 22 {
        host
    } else {
        format!("[{host}]:{port}")
    }
}

fn validate_target_allowed(host: &str, allowed_targets: &[String]) -> Result<()> {
    if allowed_targets.is_empty() {
        return Ok(());
    }

    if allowed_targets
        .iter()
        .any(|pattern| target_pattern_matches(pattern, host))
    {
        return Ok(());
    }

    bail!("target host '{host}' is not allowed by PORTAL_ALLOWED_TARGETS")
}

fn target_pattern_matches(pattern: &str, host: &str) -> bool {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        return false;
    }
    if pattern == "*" || pattern.eq_ignore_ascii_case(host) {
        return true;
    }
    if let Some((network, prefix)) = pattern.split_once('/') {
        return cidr_matches(network, prefix, host);
    }
    wildcard_matches(pattern, host)
}

fn wildcard_matches(pattern: &str, value: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let value = value.to_ascii_lowercase();
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == value;
    }

    let mut remainder = value.as_str();
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        let Some(pos) = remainder.find(part) else {
            return false;
        };
        if idx == 0 && !pattern.starts_with('*') && pos != 0 {
            return false;
        }
        remainder = &remainder[pos + part.len()..];
    }

    pattern.ends_with('*')
        || parts
            .last()
            .is_some_and(|last| remainder.is_empty() || last.is_empty())
}

fn cidr_matches(network: &str, prefix: &str, host: &str) -> bool {
    let Ok(prefix) = prefix.parse::<u8>() else {
        return false;
    };
    let Ok(network) = network.parse::<IpAddr>() else {
        return false;
    };
    let Ok(host) = host.parse::<IpAddr>() else {
        return false;
    };

    match (network, host) {
        (IpAddr::V4(network), IpAddr::V4(host)) => ipv4_cidr_matches(network, host, prefix),
        (IpAddr::V6(network), IpAddr::V6(host)) => ipv6_cidr_matches(network, host, prefix),
        _ => false,
    }
}

fn ipv4_cidr_matches(network: Ipv4Addr, host: Ipv4Addr, prefix: u8) -> bool {
    if prefix > 32 {
        return false;
    }
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (u32::from(network) & mask) == (u32::from(host) & mask)
}

fn ipv6_cidr_matches(network: Ipv6Addr, host: Ipv6Addr, prefix: u8) -> bool {
    if prefix > 128 {
        return false;
    }
    let network = u128::from(network);
    let host = u128::from(host);
    let mask = if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    };
    (network & mask) == (host & mask)
}

fn ensure_binary(name: &str) -> Result<()> {
    if command_exists(name)? {
        Ok(())
    } else {
        bail!("required binary not found in PATH: {name}")
    }
}

fn command_exists(name: &str) -> Result<bool> {
    let status = Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {name}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .with_context(|| format!("failed to check for {name}"))?;
    Ok(status.success())
}

fn replay_log_tail(path: &Path, max_bytes: u64) -> Result<()> {
    let Some((replay, truncated)) = read_log_tail(path, max_bytes)? else {
        return Ok(());
    };

    let mut stdout = io::stdout().lock();
    if truncated {
        stdout.write_all(b"\r\n[Portal replay truncated]\r\n")?;
    }
    stdout.write_all(&replay)?;
    stdout.flush()?;
    Ok(())
}

fn read_log_tail(path: &Path, max_bytes: u64) -> Result<Option<(Vec<u8>, bool)>> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to open {}", path.display()));
        }
    };

    let len = file.metadata()?.len();
    let start = len.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start))?;
    let mut replay = Vec::new();
    file.read_to_end(&mut replay)?;
    if start == 0 {
        strip_script_header(&mut replay);
    }

    Ok(Some((replay, start > 0)))
}

fn file_modified_at(path: &Path) -> Result<Option<DateTime<Utc>>> {
    let modified = match fs::metadata(path).and_then(|metadata| metadata.modified()) {
        Ok(modified) => modified,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to inspect {}", path.display()));
        }
    };

    Ok(Some(DateTime::<Utc>::from(modified)))
}

fn file_size(path: impl AsRef<Path>) -> Result<u64> {
    match fs::metadata(path.as_ref()) {
        Ok(metadata) => Ok(metadata.len()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(error) => {
            Err(error).with_context(|| format!("failed to inspect {}", path.as_ref().display()))
        }
    }
}

struct LiveLogCompactor {
    stop: Arc<AtomicBool>,
    handle: thread::JoinHandle<()>,
}

impl LiveLogCompactor {
    fn start(path: PathBuf, max_bytes: u64) -> Option<Self> {
        if max_bytes == 0 {
            return None;
        }

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !thread_stop.load(Ordering::Relaxed) {
                thread::sleep(LIVE_LOG_COMPACT_INTERVAL);
                if thread_stop.load(Ordering::Relaxed) {
                    break;
                }
                let _ = compact_live_log_window(&path, max_bytes);
            }
        });

        Some(Self { stop, handle })
    }

    fn stop(self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.handle.join();
    }
}

fn live_log_compaction_target(max_bytes: u64) -> u64 {
    if max_bytes <= 1 {
        max_bytes
    } else {
        (max_bytes / 2).max(1)
    }
}

fn compact_live_log_window(path: &Path, max_bytes: u64) -> Result<Option<(u64, u64)>> {
    if max_bytes == 0 || file_size(path)? <= max_bytes {
        return Ok(None);
    }

    truncate_log_to_tail_in_place(path, live_log_compaction_target(max_bytes))
}

fn log_truncation_sizes(path: &Path, max_bytes: u64) -> Result<Option<(u64, u64)>> {
    let before = file_size(path)?;
    if before <= max_bytes {
        return Ok(None);
    }

    Ok(Some((before, max_bytes)))
}

fn truncate_log_to_tail_in_place(path: &Path, max_bytes: u64) -> Result<Option<(u64, u64)>> {
    let Some((before, _after)) = log_truncation_sizes(path, max_bytes)? else {
        return Ok(None);
    };
    let Some((bytes, _truncated)) = read_log_tail(path, max_bytes)? else {
        return Ok(None);
    };
    let mut file = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .with_context(|| format!("failed to open {} for truncation", path.display()))?;
    file.write_all(&bytes)
        .with_context(|| format!("failed to rewrite {}", path.display()))?;
    file.flush()
        .with_context(|| format!("failed to flush {}", path.display()))?;
    Ok(Some((before, bytes.len() as u64)))
}

fn truncate_log_to_tail(path: &Path, max_bytes: u64) -> Result<Option<(u64, u64)>> {
    let Some((before, after)) = log_truncation_sizes(path, max_bytes)? else {
        return Ok(None);
    };
    let Some((bytes, _truncated)) = read_log_tail(path, max_bytes)? else {
        return Ok(None);
    };
    let temp = with_temp_extension(path);
    fs::write(&temp, bytes).with_context(|| format!("failed to write {}", temp.display()))?;
    fs::rename(&temp, path).with_context(|| format!("failed to move {}", path.display()))?;
    Ok(Some((before, after)))
}

fn remove_file_if_exists(path: impl AsRef<Path>) -> Result<()> {
    match fs::remove_file(path.as_ref()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => {
            Err(error).with_context(|| format!("failed to remove {}", path.as_ref().display()))
        }
    }
}

fn strip_script_header(bytes: &mut Vec<u8>) {
    if !bytes.starts_with(b"Script started on ") {
        return;
    }

    if let Some(line_end) = bytes.iter().position(|byte| *byte == b'\n') {
        bytes.drain(..=line_end);
    }
}

fn shell_join(args: impl IntoIterator<Item = String>) -> String {
    args.into_iter()
        .map(|arg| shell_quote(&arg))
        .collect::<Vec<_>>()
        .join(" ")
}

fn shell_quote(value: &str) -> String {
    if !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.' | b'/' | b':' | b'=' | b'@')
        })
    {
        return value.to_string();
    }

    format!("'{}'", value.replace('\'', "'\\''"))
}

struct State {
    root: PathBuf,
}

impl State {
    fn new(root: PathBuf) -> Self {
        let root = if root.is_absolute() {
            root
        } else {
            env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("/"))
                .join(root)
        };
        Self { root }
    }

    fn ensure_dirs(&self) -> Result<()> {
        runtime::private_dir(&self.root)?;
        runtime::generation(&self.root)?; // also makes the runtime directory
        fs::create_dir_all(self.sessions_dir()).context("failed to create sessions directory")?;
        fs::create_dir_all(self.ssh_dir()).context("failed to create ssh state directory")?;
        fs::create_dir_all(self.logs_dir()).context("failed to create logs directory")?;
        fs::create_dir_all(self.sockets_dir()).context("failed to create sockets directory")?;
        fs::create_dir_all(self.control_dir()).context("failed to create control directory")?;
        fs::create_dir_all(self.sync_dir()).context("failed to create sync directory")?;
        Ok(())
    }

    fn check_writable(&self) -> Result<()> {
        let path = self.root.join(format!(".doctor-{}", Uuid::new_v4()));
        fs::write(&path, b"ok").with_context(|| format!("failed to write {}", path.display()))?;
        remove_file_if_exists(&path)?;
        let path = runtime::run_dir(&self.root).join(format!(".doctor-{}", Uuid::new_v4()));
        fs::write(&path, b"ok")?;
        remove_file_if_exists(path)?;
        Ok(())
    }

    fn is_running(&self, session: &SessionMetadata) -> Result<bool> {
        Ok(session.ended_at.is_none()
            && runtime::session_live(
                &self.root,
                session.session_id,
                session.runtime_generation.as_deref(),
            )?)
    }

    /// When somebody last opened it, or it last printed something. A terminal can run for months
    /// without anybody who looks at it, and ends unseen when the whole server restarts.
    fn last_sign_of_life(&self, session: &SessionMetadata) -> Result<DateTime<Utc>> {
        let output = file_modified_at(&self.session_log_path(session.session_id))?;
        Ok(output.map_or(session.updated_at, |at| at.max(session.updated_at)))
    }

    fn reconcile_sessions(&self) -> Result<()> {
        for mut metadata in self.load_sessions()? {
            if metadata.ended_at.is_none()
                && !self.is_running(&metadata)?
                && (metadata.runtime_generation != runtime::generation(&self.root)?
                    || metadata.updated_at < Utc::now() - ChronoDuration::seconds(5))
            {
                metadata.ended_at = Some(self.last_sign_of_life(&metadata)?);
                metadata.process_id = None;
                metadata.process_group_id = None;
                self.save_session(&metadata)?;
                remove_file_if_exists(self.session_socket_path(metadata.session_id))?;
                remove_file_if_exists(self.control_socket_path(metadata.session_id))?;
            }
        }
        Ok(())
    }

    fn sessions_dir(&self) -> PathBuf {
        self.root.join("sessions")
    }

    fn ssh_dir(&self) -> PathBuf {
        self.root.join("ssh")
    }

    fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }

    fn sockets_dir(&self) -> PathBuf {
        runtime::run_dir(&self.root).join("sockets")
    }

    fn control_dir(&self) -> PathBuf {
        runtime::run_dir(&self.root).join("ctl")
    }

    fn sync_dir(&self) -> PathBuf {
        self.root.join("sync")
    }

    fn audit_log_path(&self) -> PathBuf {
        self.sync_dir().join("audit.log")
    }

    fn known_hosts_path(&self) -> PathBuf {
        self.ssh_dir().join("known_hosts")
    }

    fn session_path(&self, id: Uuid) -> PathBuf {
        self.sessions_dir().join(format!("{id}.json"))
    }

    fn session_log_path(&self, id: Uuid) -> PathBuf {
        self.logs_dir().join(format!("{id}.typescript"))
    }

    fn session_socket_path(&self, id: Uuid) -> PathBuf {
        self.sockets_dir().join(id.to_string())
    }

    fn control_socket_path(&self, id: Uuid) -> PathBuf {
        self.control_dir().join(id.to_string())
    }

    fn load_session(&self, id: Uuid) -> Result<Option<SessionMetadata>> {
        let path = self.session_path(id);
        if !path.exists() {
            return Ok(None);
        }
        let content = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        Ok(Some(serde_json::from_str(&content)?))
    }

    fn load_sessions(&self) -> Result<Vec<SessionMetadata>> {
        self.ensure_dirs()?;
        let mut sessions = Vec::new();
        for entry in fs::read_dir(self.sessions_dir())? {
            let path = entry?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            let content = fs::read_to_string(&path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            sessions.push(serde_json::from_str(&content)?);
        }
        sessions.sort_by_key(|session: &SessionMetadata| session.updated_at);
        sessions.reverse();
        Ok(sessions)
    }

    fn save_session(&self, metadata: &SessionMetadata) -> Result<()> {
        self.ensure_dirs()?;
        let path = self.session_path(metadata.session_id);
        let temp = with_temp_extension(&path);
        fs::write(&temp, serde_json::to_vec_pretty(metadata)?)
            .with_context(|| format!("failed to write {}", temp.display()))?;
        fs::rename(&temp, &path).with_context(|| format!("failed to move {}", path.display()))?;
        Ok(())
    }

    fn audit(&self, event: &str, outcome: &str, detail: Value) -> Result<()> {
        self.ensure_dirs()?;
        let entry = AuditEntry {
            timestamp: Utc::now(),
            event: event.to_string(),
            outcome: outcome.to_string(),
            detail,
        };
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.audit_log_path())
            .context("failed to open audit log")?;
        writeln!(file, "{}", serde_json::to_string(&entry)?).context("failed to write audit log")
    }
}

fn with_temp_extension(path: &Path) -> PathBuf {
    let mut temp = path.to_path_buf();
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map_or_else(|| "tmp".to_string(), |ext| format!("{ext}.tmp"));
    temp.set_extension(format!("{}.{}", extension, Uuid::new_v4()));
    temp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::unix::fs::MetadataExt;

    fn temp_state() -> State {
        State::new(PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4())))
    }

    fn metadata(id: Uuid, ended_at: Option<DateTime<Utc>>) -> SessionMetadata {
        let now = Utc::now();
        SessionMetadata {
            schema_version: METADATA_SCHEMA_VERSION,
            session_id: id,
            session_name: format!("portal-{id}"),
            display_name: None,
            target_host: "example.com".to_string(),
            target_port: 22,
            target_user: "john".to_string(),
            created_at: now,
            updated_at: ended_at.unwrap_or(now),
            ended_at,
            process_group_id: None,
            process_id: None,
            runtime_generation: None,
        }
    }

    #[test]
    fn shell_quote_handles_spaces_and_quotes() {
        assert_eq!(shell_quote("simple-value"), "simple-value");
        assert_eq!(shell_quote("two words"), "'two words'");
        assert_eq!(shell_quote("john's host"), "'john'\\''s host'");
    }

    #[test]
    fn attach_cli_defaults_to_full_replay_and_accepts_zero_replay() {
        let session_id = Uuid::new_v4();
        let default_cli = Cli::try_parse_from([
            "portal",
            "attach",
            "--session-id",
            &session_id.to_string(),
            "--target-host",
            "example.internal",
            "--target-user",
            "john",
        ])
        .unwrap();
        let CommandKind::Attach { replay_bytes, .. } = default_cli.command else {
            panic!("expected attach command");
        };
        assert_eq!(replay_bytes, MAX_REPLAY_BYTES);

        let no_replay_cli = Cli::try_parse_from([
            "portal",
            "attach",
            "--session-id",
            &session_id.to_string(),
            "--target-host",
            "example.internal",
            "--target-user",
            "john",
            "--replay-bytes",
            "0",
        ])
        .unwrap();
        let CommandKind::Attach { replay_bytes, .. } = no_replay_cli.command else {
            panic!("expected attach command");
        };
        assert_eq!(replay_bytes, 0);
    }

    #[test]
    fn target_ssh_command_sets_pty_size_before_ssh() {
        let command = target_ssh_command(
            30,
            100,
            Path::new("/tmp/portal known_hosts"),
            2222,
            "root",
            "192.0.2.6",
            None,
            true,
            false,
            None,
        );

        assert!(command.starts_with("stty rows 30 cols 100 2>/dev/null || true; exec ssh "));
        assert!(command.contains("BatchMode=yes"));
        assert!(command.contains("'UserKnownHostsFile=/tmp/portal known_hosts'"));
        // Nobody was asked about the key: SSH stores the first one it sees.
        assert!(command.contains("StrictHostKeyChecking=accept-new"));
        assert!(command.contains("'HostKeyAlias=[192.0.2.6]:2222'"));
        assert!(command.ends_with(" -- 192.0.2.6"));
    }

    #[test]
    fn target_ssh_command_supports_web_identity_and_interactive_auth() {
        let command = target_ssh_command(
            24,
            80,
            Path::new("/tmp/known_hosts"),
            22,
            "deploy",
            "example.com",
            Some(Path::new("/tmp/portal data/key")),
            false,
            true,
            None,
        );

        assert!(!command.contains("BatchMode=yes"));
        assert!(command.contains("IdentitiesOnly=yes"));
        assert!(command.contains("-i '/tmp/portal data/key'"));
        assert!(command.contains("StrictHostKeyChecking=yes"));
    }

    #[test]
    fn target_ssh_command_supports_control_socket_reuse() {
        let command = target_ssh_command(
            24,
            80,
            Path::new("/tmp/known_hosts"),
            22,
            "deploy",
            "example.com",
            None,
            false,
            true,
            Some(Path::new("/tmp/portal data/ctl/session")),
        );

        assert!(command.contains("ControlMaster=auto"));
        assert!(command.contains("'ControlPath=/tmp/portal data/ctl/session'"));
    }

    #[test]
    fn record_session_command_uses_bounded_recorder() {
        let command =
            record_session_command(Path::new("/tmp/portal log"), 16, "ssh example.com").unwrap();

        assert!(command.contains(" record "));
        assert!(command.contains("--log-path"));
        assert!(command.contains("--max-log-bytes 16"));
        assert!(command.contains("'ssh example.com'"));
        assert!(!command.contains("output-limit"));
    }

    #[test]
    fn a_terminal_runs_in_dtach_and_a_browser_keeps_all_its_keys() {
        let socket = Path::new("/tmp/portal.sock");
        assert_eq!(
            dtach_argv("-A", socket, true),
            ["dtach", "-A", "/tmp/portal.sock", "-r", "winch"]
        );
        // Ctrl+\ and Ctrl+Z are for the program, not for dtach.
        assert_eq!(
            dtach_argv("-a", socket, false),
            ["dtach", "-a", "/tmp/portal.sock", "-E", "-z", "-r", "winch"]
        );
        let mut start = keeper::Start {
            session_id: Uuid::new_v4(),
            command: "ssh example.com".into(),
            environment: Default::default(),
            recording: None,
        };
        assert_eq!(
            session_argv(&start).unwrap(),
            ["sh", "-lc", "ssh example.com"]
        );
        start.recording = Some(keeper::Recording {
            log_path: "/tmp/portal.log".into(),
            max_log_bytes: 16,
        });
        let [_, _, recorded] = session_argv(&start).unwrap();
        let recorded = recorded.to_str().unwrap();
        assert!(recorded.ends_with("--max-log-bytes 16 --command 'ssh example.com'"));
    }

    /// After an update an older `portal keep` can go on for weeks. It runs this with what it has,
    /// in Docker with an older `ssh` too: an option that this `ssh` doesn't know would break every
    /// new terminal. So look twice when this test fails. `contracts/keeper/README.md` says how.
    #[test]
    fn what_an_older_keeper_has_to_run_does_not_change_by_accident() {
        let pinned: Value =
            serde_json::from_str(include_str!("../contracts/keeper/protocol-1.json")).unwrap();
        let mut request = AttachRequest {
            session_id: Uuid::from_u128(1),
            target_host: "web-1.example.net".into(),
            target_port: 2222,
            target_user: "John Smith".into(),
            cols: 120,
            rows: 30,
            max_log_bytes: 16_777_216,
            logging_mode: LoggingMode::Full,
            allowed_targets: Vec::new(),
            identity_file: Some("/run/portal/web-identities/key".into()),
            batch_mode: false,
            host_key_checked: true,
            control_path: Some("/run/portal/ctl/id".into()),
            replay_bytes: 0,
            attach_only: false,
            dtach_keys: false,
        };
        let asked = |request: &AttachRequest| {
            let known_hosts = Path::new("/var/lib/portal/ssh/known_hosts");
            let log = Path::new("/var/lib/portal/logs/id.typescript");
            keeper::as_asked(session_start(request, known_hosts, log))
        };
        assert_eq!(asked(&request), pinned["requests"]["start"]);
        request.identity_file = None;
        request.logging_mode = LoggingMode::Disabled;
        assert_eq!(
            asked(&request),
            pinned["requests"]["start_without_key_and_log"]
        );

        // And where both sides look for the rest.
        let (state, id) = (State::new("/state".into()), request.session_id);
        for (path, name) in [
            (state.session_socket_path(id), "session_socket"),
            (state.control_socket_path(id), "control_socket"),
        ] {
            assert_eq!(
                path.to_str(),
                pinned["run_directory"][name].as_str(),
                "{name}"
            );
        }
    }

    /// The account of a service often has a shell that only says no.
    #[test]
    fn a_terminal_does_not_use_the_shell_of_the_account() {
        let state = temp_state();
        let id = Uuid::new_v4();
        let prepared = PreparedAttach {
            session_id: id,
            target_host: "example.com".into(),
            target_port: 22,
            target_user: "john".into(),
            cols: 80,
            rows: 24,
            max_log_bytes: 16,
            logging_mode: LoggingMode::Full,
            log_path: state.session_log_path(id),
            metadata: metadata(id, None),
            should_replay: false,
            replay_bytes: 0,
            argv: vec!["dtach".into()],
            start: None,
        };
        for controlling_tty in [true, false] {
            let command = prepared.command_builder(controlling_tty);
            assert_eq!(command.get_env("SHELL"), Some(OsStr::new("/bin/sh")));
        }
        let command = prepared.command();
        assert!(
            command
                .get_envs()
                .any(|entry| entry == (OsStr::new("SHELL"), Some(OsStr::new("/bin/sh"))))
        );
    }

    #[test]
    fn strips_script_header_from_replay() {
        let mut bytes = b"Script started on today\nactual output\n".to_vec();
        strip_script_header(&mut bytes);
        assert_eq!(bytes, b"actual output\n");
    }

    #[test]
    fn log_tail_reports_truncation() {
        let path = PathBuf::from("/tmp").join(format!("portal-test-{}.log", Uuid::new_v4()));
        fs::write(&path, b"abcdef").unwrap();

        let (bytes, truncated) = read_log_tail(&path, 3).unwrap().unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(bytes, b"def");
        assert!(truncated);
    }

    #[test]
    fn truncate_log_keeps_tail() {
        let path = PathBuf::from("/tmp").join(format!("portal-test-{}.log", Uuid::new_v4()));
        fs::write(&path, b"abcdef").unwrap();

        let result = truncate_log_to_tail(&path, 3).unwrap().unwrap();
        let bytes = fs::read(&path).unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(result, (6, 3));
        assert_eq!(bytes, b"def");
    }

    #[test]
    fn active_log_compaction_keeps_tail_without_replacing_file() {
        let path = PathBuf::from("/tmp").join(format!("portal-test-{}.log", Uuid::new_v4()));
        fs::write(&path, b"abcdef").unwrap();
        let inode = fs::metadata(&path).unwrap().ino();

        let result = truncate_log_to_tail_in_place(&path, 3).unwrap().unwrap();
        let metadata = fs::metadata(&path).unwrap();
        let bytes = fs::read(&path).unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(result, (6, 3));
        assert_eq!(metadata.ino(), inode);
        assert_eq!(bytes, b"def");
    }

    #[test]
    fn live_log_compaction_uses_moving_window() {
        let path = PathBuf::from("/tmp").join(format!("portal-test-{}.log", Uuid::new_v4()));
        fs::write(&path, b"abcdefghijkl").unwrap();

        let result = compact_live_log_window(&path, 8).unwrap().unwrap();
        let bytes = fs::read(&path).unwrap();
        let _ = fs::remove_file(&path);

        assert_eq!(result, (12, 4));
        assert_eq!(bytes, b"ijkl");
    }

    #[test]
    fn listed_sessions_filters_active_and_includes_preview() {
        let state = temp_state();
        state.ensure_dirs().unwrap();
        let active_id = Uuid::new_v4();
        let ended_id = Uuid::new_v4();
        let mut active = metadata(active_id, None);
        active.runtime_generation = runtime::generation(&state.root).unwrap();
        state.save_session(&active).unwrap();
        state
            .save_session(&metadata(ended_id, Some(Utc::now())))
            .unwrap();
        let _listener =
            std::os::unix::net::UnixListener::bind(state.session_socket_path(active_id)).unwrap();
        fs::write(state.session_log_path(active_id), b"hello").unwrap();

        let sessions = listed_sessions(&state, true, true, 1024).unwrap();
        let _ = fs::remove_dir_all(&state.root);

        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].metadata.session_id, active_id);
        assert_eq!(
            sessions[0].preview_base64,
            Some(BASE64_STANDARD.encode(b"hello"))
        );
    }

    #[test]
    fn audit_writes_jsonl_without_vault_payload() {
        let state = temp_state();
        state
            .audit("sync_put", "success", json!({ "vault_key_count": 2 }))
            .unwrap();

        let audit = fs::read_to_string(state.audit_log_path()).unwrap();
        let _ = fs::remove_dir_all(&state.root);

        assert!(audit.contains("\"event\":\"sync_put\""));
        assert!(audit.contains("\"vault_key_count\":2"));
        assert!(!audit.contains("ciphertext"));
    }

    #[test]
    fn prune_deletes_old_ended_sessions() {
        let state = temp_state();
        state.ensure_dirs().unwrap();
        let id = Uuid::new_v4();
        state
            .save_session(&metadata(id, Some(Utc::now() - ChronoDuration::days(2))))
            .unwrap();
        fs::write(state.session_log_path(id), b"secret output").unwrap();

        prune_sessions(&state, 1, DEFAULT_MAX_LOG_BYTES, false).unwrap();
        let session_exists = state.session_path(id).exists();
        let log_exists = state.session_log_path(id).exists();
        let _ = fs::remove_dir_all(&state.root);

        assert!(!session_exists);
        assert!(!log_exists);
    }

    /// A long job, and nobody opened it for weeks. Then the whole server restarts.
    #[test]
    fn a_session_that_ended_unseen_lives_as_long_after_its_last_output() {
        let state = temp_state();
        state.ensure_dirs().unwrap();
        let weeks_ago = Utc::now() - ChronoDuration::days(21);
        let (busy, quiet) = (Uuid::new_v4(), Uuid::new_v4());
        for id in [busy, quiet] {
            let mut session = metadata(id, None);
            session.updated_at = weeks_ago;
            session.runtime_generation = Some("before the restart".into());
            state.save_session(&session).unwrap();
            fs::write(state.session_log_path(id), b"output").unwrap();
        }
        let log = File::options()
            .write(true)
            .open(state.session_log_path(quiet))
            .unwrap();
        log.set_modified(weeks_ago.into()).unwrap();
        state.reconcile_sessions().unwrap();
        let ended = |id| state.load_session(id).unwrap().unwrap().ended_at.unwrap();
        assert!(Utc::now() - ended(busy) < ChronoDuration::minutes(1));
        assert_eq!(ended(quiet).timestamp(), weeks_ago.timestamp());
        prune_sessions(&state, 14, DEFAULT_MAX_LOG_BYTES, false).unwrap();
        let there = [busy, quiet].map(|id| state.session_log_path(id).exists());
        let _ = fs::remove_dir_all(&state.root);
        assert_eq!(there, [true, false]);
    }

    #[test]
    fn prune_truncates_recent_ended_logs() {
        let state = temp_state();
        state.ensure_dirs().unwrap();
        let id = Uuid::new_v4();
        state.save_session(&metadata(id, Some(Utc::now()))).unwrap();
        fs::write(state.session_log_path(id), b"abcdef").unwrap();

        prune_sessions(&state, 14, 3, false).unwrap();
        let bytes = fs::read(state.session_log_path(id)).unwrap();
        let _ = fs::remove_dir_all(&state.root);

        assert_eq!(bytes, b"def");
    }

    #[test]
    fn rejects_empty_target() {
        assert!(validate_target("", 22, "john").is_err());
        assert!(validate_target("example.com", 0, "john").is_err());
        assert!(validate_target("example.com", 22, "").is_err());
    }

    #[test]
    fn targets_are_plain_names_and_addresses() {
        let longest_label = format!("{}.example", "a".repeat(63));
        for host in [
            "example.com",
            "example.com.",
            "nas",
            "db_1.internal",
            "xn--bcher-kva.example",
            "1host",
            longest_label.as_str(),
            "192.0.2.6",
            "::1",
            "2001:DB8::1",
            "::ffff:192.0.2.6",
            "fe80::1%eth0",
            "fe80::1%br-1a2b.20",
        ] {
            assert!(validate_target(host, 22, "john").is_ok(), "{host}");
        }
        for host in [
            " ",
            "-f/etc/passwd",
            "-oProxyCommand=id",
            "a.-b",
            "example.com,*",
            "*",
            "host?",
            "!host",
            "two hosts",
            "host\n",
            "host\0",
            "/etc/hosts",
            "user@host",
            "host:22",
            "[::1]",
            "$(id)",
            "a..b",
            ".",
            "fe80::1%",
            "fe80::1%-eth0,*",
            "fe80::1%eth0%eth1",
            "192.0.2.6%eth0",
            "example.com%eth0",
            &"a".repeat(64),
            &"a.".repeat(200),
        ] {
            assert!(validate_target(host, 22, "john").is_err(), "{host:?}");
        }
    }

    #[test]
    fn user_names_follow_the_rules_of_ssh() {
        let refused_by_ssh = |user: &str| {
            let output = Command::new("ssh")
                .args(["-F", "/dev/null", "-G", "-l", user, "--", "host"])
                .output()
                .unwrap();
            let accepted =
                String::from_utf8_lossy(&output.stdout).contains(&format!("user {user}\n"));
            !output.status.success() || !accepted
        };
        for user in [
            "john",
            "j.doe-2",
            "john@corp.example",
            "john%h",
            "root+token",
            "John Smith",
            "Jörg",
            "山田",
            "a,b*?/~!#:=[]^",
        ] {
            assert!(validate_target("host", 22, user).is_ok(), "{user}");
            assert!(!refused_by_ssh(user), "{user}");
        }
        // Ubuntu's ssh refuses these by itself and says so. Others need them, for Active
        // Directory and for service accounts, so Portal leaves it to ssh.
        for user in ["_svc$", "$HOME", "CORP\\john"] {
            assert!(validate_target("host", 22, user).is_ok(), "{user}");
        }
        for user in [
            "-oX", "a -b", "a\\", "a'b", "a\"b", "a`b", "a;b", "a&b", "a|b", "a<b", "a>b", "$(id)",
            "${HOME}",
        ] {
            assert!(validate_target("host", 22, user).is_err(), "{user}");
            assert!(refused_by_ssh(user), "{user}");
        }
        for user in [
            "",
            "a\nb",
            "a\tb",
            "a\0",
            "a\u{7f}",
            "a\u{85}",
            // It would show as "root", with the rest turned around.
            "\u{202e}toor",
            "root\u{2060}",
            "root\u{e0061}",
        ] {
            assert!(validate_target("host", 22, user).is_err(), "{user:?}");
        }
        assert!(is_user_name(&"é".repeat(256)));
        assert!(!is_user_name(&"a".repeat(257)));
    }

    #[test]
    fn a_session_keeps_its_target() {
        let session = ("nas", 22, "john");
        check_session_target(session, ("NAS", 22, "john")).unwrap();
        for other in [
            ("nas2", 22, "john"),
            ("nas", 2222, "john"),
            ("nas", 22, "John"),
        ] {
            let error = check_session_target(session, other).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("belongs to john on nas, port 22")
            );
        }
    }

    #[test]
    fn host_marker_uses_openssh_port_format() {
        assert_eq!(host_marker("Example.internal", 22), "example.internal");
        assert_eq!(
            host_marker("example.internal", 2222),
            "[example.internal]:2222"
        );
        assert_eq!(host_marker("FE80::1%eth0", 22), "fe80::1%eth0");
    }

    #[test]
    fn target_allowlist_supports_exact_wildcard_and_cidr() {
        assert!(target_pattern_matches("example.com", "example.com"));
        assert!(target_pattern_matches("*.internal", "db.internal"));
        assert!(target_pattern_matches("192.0.2.0/24", "192.0.2.206"));
        assert!(!target_pattern_matches("192.0.2.0/24", "192.0.3.2"));
    }

    #[test]
    fn target_allowlist_rejects_unmatched_hosts() {
        assert!(validate_target_allowed("db.internal", &["*.internal".to_string()]).is_ok());
        assert!(validate_target_allowed("evil.example", &["*.internal".to_string()]).is_err());
    }
}
