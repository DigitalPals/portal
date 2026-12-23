//! `portal keep` starts and ends terminals, so that they stay open while `portal web` restarts,
//! crashes or is replaced by a new version.
//!
//! The web server decides everything: which host, which `ssh` command, which log. It asks the
//! keeper to run that inside `dtach`, and attaches to it by itself, through the socket in the
//! runtime directory that both use. So the keeper needs no port, no database and no settings, and
//! a terminal doesn't need the keeper once it runs.
//!
//! An update leaves the keeper alone, so for weeks a new web server can talk to an old keeper.
//! What they say to each other is in `contracts/keeper`, and the tests hold on to it. The runtime
//! directory belongs to it as well: `sockets/<session>`, `ctl/<session>`, `generation.json` and
//! `web-identities/<session>.<anything>.key`.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, unix};
use tokio::signal::unix::{SignalKind, signal};
use uuid::Uuid;

use crate::runtime;

/// Goes up when an older keeper or web server would get something wrong. A new field needs no new
/// number when the other side can do without it.
pub const PROTOCOL: u32 = 1;
/// The keepers that this web server can work with. Leave an old one in as long as that is easy:
/// without it, an update ends the terminals that are open.
const UNDERSTOOD: [u32; 1] = [1];

const SOCKET: &str = "keeper.sock";
/// Both sides are on one computer, and the slowest thing the keeper does is to start a process.
const PATIENCE: Duration = Duration::from_secs(10);
/// How long a keeper may take to come back when it is restarted right now.
const RESTART_PATIENCE: Duration = Duration::from_secs(3);
const MAX_REQUEST_BYTES: u64 = 256 * 1024;
/// A session that nobody has looked at after this time never starts.
const ATTACH_PATIENCE: Duration = Duration::from_secs(60);
const END_PATIENCE: Duration = Duration::from_secs(5);
const TIDY_INTERVAL: Duration = Duration::from_secs(5);

pub const NOT_RUNNING: &str =
    "the process that keeps terminals open (portal keep) is not running on the server";

/// Whether terminals belong to a keeper instead of to the web server. Only a setting decides that.
/// Without this, a web server that finds no keeper could start terminals of its own, which its next
/// restart would end after all.
pub fn required() -> bool {
    // Like PORTAL_REQUIRE_BOOTSTRAP: a misspelled value counts too.
    std::env::var("PORTAL_KEEPER")
        .is_ok_and(|value| !matches!(value.to_ascii_lowercase().as_str(), "" | "0" | "false"))
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "request", rename_all = "snake_case")]
enum Request {
    /// Who are you? This one never changes, whatever the protocol.
    Hello,
    Start(Start),
    End {
        session_id: Uuid,
    },
}

/// A session to start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Start {
    pub session_id: Uuid,
    /// One line for `sh`. It runs where the keeper is, with the programs that are there: an
    /// `ssh` that is older than the web server.
    pub command: String,
    pub environment: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording: Option<Recording>,
}

/// Where the output of a session goes: a new file for every start. How it gets there is up to the
/// keeper.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Recording {
    pub log_path: PathBuf,
    /// 0 keeps everything.
    pub max_log_bytes: u64,
}

#[derive(Debug, Serialize)]
struct Asked<'a> {
    protocol: u32,
    #[serde(flatten)]
    request: &'a Request,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Answer {
    protocol: u32,
    version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// To hello: which sessions can still be running, see [`runtime::generation`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation: Option<String>,
    /// To start: false when the session was running already.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started: Option<bool>,
    /// To end: false when there was nothing to end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ended: Option<bool>,
}

/// A keeper that this web server can't use. Waiting doesn't help.
#[derive(Debug)]
struct Unfit(String);

impl std::fmt::Display for Unfit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Unfit {}

fn socket_path(state_dir: &Path) -> PathBuf {
    runtime::run_dir(state_dir).join(SOCKET)
}

/// The running keeper, as the web server sees it. Every call blocks, but never for long.
pub struct Keeper {
    connection: BufReader<UnixStream>,
    protocol: u32,
    pub version: String,
    pub generation: String,
}

impl Keeper {
    /// Fails with something to show to a person when there is no keeper that this can work with.
    pub fn reach(state_dir: &Path) -> Result<Self> {
        // What the system says about it stays behind this text: people would think that it is
        // about the host of the terminal.
        let stream = runtime::connect_socket(&socket_path(state_dir)).context(NOT_RUNNING)?;
        if runtime::peer_user(&stream)? != unsafe { libc::geteuid() } {
            bail!(Unfit("`portal keep` runs as another user than this".into()));
        }
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(PATIENCE))?;
        stream.set_write_timeout(Some(PATIENCE))?;
        let mut keeper = Self {
            connection: BufReader::new(stream),
            protocol: PROTOCOL,
            version: String::new(),
            generation: String::new(),
        };
        let answer = keeper.ask(&Request::Hello)?;
        if !UNDERSTOOD.contains(&answer.protocol) {
            bail!(Unfit(format!(
                "`portal keep` has version {}, which Portal {} can't work with; bring it up to date \
                 as docs/manual-install.md, \"Updating\", describes",
                answer.version,
                env!("CARGO_PKG_VERSION")
            )));
        }
        keeper.protocol = answer.protocol;
        keeper.version = answer.version;
        keeper.generation = answer
            .generation
            .context("`portal keep` has no generation")?;
        Ok(keeper)
    }

    /// Like [`Self::reach`], but gives a keeper that is just being restarted a moment. It can
    /// also go away between the greeting and the answer.
    pub fn reach_patiently(state_dir: &Path) -> Result<Self> {
        let deadline = Instant::now() + RESTART_PATIENCE;
        loop {
            match Self::reach(state_dir) {
                Err(error) if !error.is::<Unfit>() && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                result => return result,
            }
        }
    }

    /// False when the session was running already.
    pub fn start(&mut self, start: Start) -> Result<bool> {
        let answer = self.ask(&Request::Start(start))?;
        answer
            .started
            .context("`portal keep` did not say whether it started the terminal")
    }

    /// False when the session had ended already.
    pub fn end(&mut self, session_id: Uuid) -> Result<bool> {
        let answer = self.ask(&Request::End { session_id })?;
        answer
            .ended
            .context("`portal keep` did not say whether it ended the terminal")
    }

    fn ask(&mut self, request: &Request) -> Result<Answer> {
        let mut line = serde_json::to_vec(&Asked {
            protocol: self.protocol,
            request,
        })?;
        line.push(b'\n');
        let mut answer = String::new();
        self.connection
            .get_mut()
            .write_all(&line)
            .and_then(|()| self.connection.read_line(&mut answer))
            .context("`portal keep` does not answer")?;
        let answer: Answer =
            serde_json::from_str(&answer).context("`portal keep` gave no good answer")?;
        match answer.error {
            Some(error) => bail!(error),
            None => Ok(answer),
        }
    }
}

/// Tell the log of a web server that starts when its terminals are not in good hands.
pub fn report(state_dir: &Path) {
    if required() {
        if let Err(error) = Keeper::reach_patiently(state_dir) {
            eprintln!("Portal can't open terminals: {error:#}");
        }
    } else if Keeper::reach(state_dir).is_ok() {
        eprintln!(
            "`portal keep` is running, but PORTAL_KEEPER=required is not set here: \
             all terminals end when this server stops"
        );
    }
}

/// `portal keep --check`, for whoever wants to know from outside.
pub fn check(state_dir: &Path) -> Result<()> {
    let keeper = Keeper::reach(state_dir)?;
    println!("portal keep {} is running", keeper.version);
    Ok(())
}

/// `portal keep`: runs until it is told to stop, and then ends its sessions.
pub fn keep(state_dir: &Path) -> Result<()> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("failed to start Tokio runtime")?
        .block_on(async {
            let _lock = runtime::keeper_lock(state_dir)?;
            runtime::check_process_signaling()
                .context("ending a terminal safely needs pidfd, so Linux 5.3 or newer")?;
            // First of all, so that a stop right after the start is clean too.
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            let mut hangup = signal(SignalKind::hangup())?;
            let mut tidy = tokio::time::interval(TIDY_INTERVAL);

            let sessions = Arc::new(Sessions::new(state_dir)?);
            let listener = listen(&socket_path(state_dir))?;
            eprintln!(
                "Portal {} keeps terminals open in {}",
                env!("CARGO_PKG_VERSION"),
                sessions.run_dir.display()
            );
            loop {
                tokio::select! {
                    connection = listener.accept() => match connection {
                        Ok((stream, _)) => {
                            let sessions = sessions.clone();
                            tokio::spawn(async move { sessions.converse(stream).await });
                        }
                        // Too many open files, for example. The terminals must not suffer from it.
                        Err(error) => {
                            eprintln!("Portal could not accept a connection: {error}");
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    },
                    _ = tidy.tick() => sessions.tidy(),
                    _ = hangup.recv() => {
                        let error = sessions.become_the_installed_version().await;
                        eprintln!("Portal could not take the installed version: {error:#}");
                    }
                    _ = terminate.recv() => break,
                    _ = interrupt.recv() => break,
                }
            }
            drop(listener);
            sessions.end_all().await;
            sessions.tidy();
            let _ = fs::remove_file(socket_path(state_dir));
            Ok(())
        })
}

fn listen(path: &Path) -> Result<UnixListener> {
    // This process has the lock, so what is there belongs to nobody.
    crate::remove_file_if_exists(path)?;
    let listener = UnixListener::bind(path).context("failed to listen for the web server")?;
    // The directory lets nobody else in either.
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

struct Sessions {
    state_dir: PathBuf,
    run_dir: PathBuf,
    generation: String,
    /// The only user that may ask for anything: the one that this runs as.
    user: u32,
    /// Starts go one by one, so that no session starts twice.
    starting: tokio::sync::Mutex<()>,
    stopping: AtomicBool,
}

impl Sessions {
    fn new(state_dir: &Path) -> Result<Self> {
        Ok(Self {
            state_dir: state_dir.to_path_buf(),
            run_dir: runtime::ensure(state_dir)?,
            generation: runtime::own_generation(state_dir)?,
            user: unsafe { libc::geteuid() },
            starting: tokio::sync::Mutex::new(()),
            stopping: AtomicBool::new(false),
        })
    }

    /// Answer the requests of one connection, until it closes or stays silent.
    async fn converse(&self, stream: tokio::net::UnixStream) {
        if !stream.peer_cred().is_ok_and(|peer| peer.uid() == self.user) {
            eprintln!("Portal refused another user at the socket of `portal keep`");
            return;
        }
        let (reader, mut writer) = stream.into_split();
        let mut reader = tokio::io::BufReader::new(reader);
        while let Ok(Some(line)) = tokio::time::timeout(PATIENCE, read_line(&mut reader))
            .await
            .unwrap_or(Ok(None))
        {
            let mut answer = self.answer(&line).await;
            answer.push(b'\n');
            if writer.write_all(&answer).await.is_err() {
                break;
            }
        }
    }

    async fn answer(&self, line: &[u8]) -> Vec<u8> {
        let mut answer = self.act(line).await.unwrap_or_else(|error| Answer {
            error: Some(format!("{error:#}")),
            ..Answer::default()
        });
        answer.protocol = PROTOCOL;
        answer.version = env!("CARGO_PKG_VERSION").to_string();
        serde_json::to_vec(&answer).unwrap_or_default()
    }

    async fn act(&self, line: &[u8]) -> Result<Answer> {
        let asked: Value = serde_json::from_slice(line).context("this is no request")?;
        if asked["request"] != "hello" && asked["protocol"] != PROTOCOL {
            bail!(
                "`portal keep` {} speaks protocol {PROTOCOL}, not {}",
                env!("CARGO_PKG_VERSION"),
                asked["protocol"]
            );
        }
        let request = serde_json::from_value(asked).context("`portal keep` can't do this")?;
        Ok(match request {
            Request::Hello => Answer {
                generation: Some(self.generation.clone()),
                ..Answer::default()
            },
            Request::Start(start) => Answer {
                started: Some(self.start(start).await?),
                ..Answer::default()
            },
            Request::End { session_id } => Answer {
                ended: Some(self.end(session_id).await?),
                ..Answer::default()
            },
        })
    }

    fn socket(&self, session_id: Uuid) -> PathBuf {
        self.run_dir.join("sockets").join(session_id.to_string())
    }

    async fn start(&self, start: Start) -> Result<bool> {
        let _one_by_one = self.starting.lock().await;
        if self.stopping.load(Ordering::SeqCst) {
            bail!("`portal keep` is being stopped");
        }
        let socket = self.socket(start.session_id);
        if runtime::live_socket(&socket) {
            return Ok(false);
        }
        // What an earlier session under this name left behind. Here, because two browsers can start
        // the same one at once, and only one of them does.
        let id = start.session_id.to_string();
        crate::remove_file_if_exists(&socket)?;
        crate::remove_file_if_exists(self.run_dir.join("ctl").join(id))?;
        if let Some(recording) = &start.recording {
            crate::remove_file_if_exists(&recording.log_path)?;
        }
        // `-n` starts the session without anybody who looks at it, see `run_when_attached`.
        let dtach = tokio::process::Command::new("dtach")
            .arg("-n")
            .arg(&socket)
            .args(["-r", "winch"])
            .args(held_command(&socket, &start))
            .envs(&start.environment)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let output = tokio::time::timeout(PATIENCE, dtach)
            .await
            .context("dtach takes too long")?
            .context("failed to start dtach")?;
        if !output.status.success() {
            let said = [output.stdout, output.stderr].concat();
            bail!("dtach failed: {}", String::from_utf8_lossy(&said).trim());
        }
        Ok(true)
    }

    /// Only a process that proves to be the session's own gets the signal.
    async fn end(&self, session_id: Uuid) -> Result<bool> {
        let socket = self.socket(session_id);
        tokio::task::spawn_blocking(move || runtime::terminate_socket(&socket)).await?
    }

    async fn end_all(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        // Whatever is being started now has to end too.
        let _nothing_starts = self.starting.lock().await;
        let running = self.sockets();
        for session_id in &running {
            if let Err(error) = self.end(*session_id).await {
                eprintln!("Portal session shutdown failed: {error:#}");
            }
        }
        // They need a moment to say goodbye to their hosts. Whatever is left when this process ends
        // gets killed, by systemd or by the end of the container.
        let deadline = Instant::now() + END_PATIENCE;
        while has_processes(&running) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn sockets(&self) -> Vec<Uuid> {
        let Ok(entries) = fs::read_dir(self.run_dir.join("sockets")) else {
            return Vec::new();
        };
        entries
            .filter_map(|entry| Uuid::parse_str(entry.ok()?.file_name().to_str()?).ok())
            .collect()
    }

    /// Remove the keys of web servers that are gone, as soon as `ssh` has used them.
    fn tidy(&self) {
        if let Err(error) = runtime::clear_identities(&self.state_dir, true) {
            eprintln!("Portal could not remove a used key: {error:#}");
        }
    }

    /// Go on as the program that is on the disk now. Terminals don't need this process, so they
    /// don't notice. Only returns when that fails.
    async fn become_the_installed_version(&self) -> anyhow::Error {
        let _nothing_half_done = self.starting.lock().await;
        let program = match crate::portal_executable() {
            Ok(program) => program,
            Err(error) => return error,
        };
        if let Err(error) = try_out(&program).await {
            return error;
        }
        eprintln!("Portal keeps terminals open with {}", program.display());
        // The new program needs a moment before it handles this signal. A second one in that
        // moment would end it, and every terminal with it. What is ignored stays so.
        let mut before: libc::sigaction = unsafe { std::mem::zeroed() };
        let mut ignore: libc::sigaction = unsafe { std::mem::zeroed() };
        ignore.sa_sigaction = libc::SIG_IGN;
        unsafe { libc::sigaction(libc::SIGHUP, &ignore, &mut before) };
        let error = Command::new(program)
            .args(std::env::args_os().skip(1))
            .exec();
        unsafe { libc::sigaction(libc::SIGHUP, &before, std::ptr::null_mut()) };
        error.into()
    }
}

/// One that was built for another system, or that refuses a setting, would take every terminal
/// with it. Then this one goes on.
async fn try_out(program: &Path) -> Result<()> {
    let version = tokio::process::Command::new(program)
        .arg("version")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(PATIENCE, version)
        .await
        .context("it takes too long to start")??;
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr);
        bail!("it does not run here: {}", said.trim());
    }
    Ok(())
}

/// Everything that runs for a session has its name somewhere in its arguments. This is good enough
/// to wait for, and never for a signal.
fn has_processes(sessions: &[Uuid]) -> bool {
    let names: Vec<String> = sessions.iter().map(Uuid::to_string).collect();
    let Ok(processes) = fs::read_dir("/proc") else {
        return false;
    };
    processes
        .filter_map(|process| fs::read(process.ok()?.path().join("cmdline")).ok())
        .any(|arguments| {
            let arguments = String::from_utf8_lossy(&arguments);
            names.iter().any(|name| arguments.contains(name))
        })
}

/// `None` at the end.
async fn read_line(
    reader: &mut tokio::io::BufReader<unix::OwnedReadHalf>,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    reader
        .take(MAX_REQUEST_BYTES)
        .read_until(b'\n', &mut line)
        .await?;
    Ok(line.ends_with(b"\n").then_some(line))
}

/// What `dtach` runs for a session: this same program. Its file on the disk can be of another
/// version by now, so it is not used by its name.
fn held_command(socket: &Path, start: &Start) -> Vec<OsString> {
    let mut command: Vec<OsString> = vec![
        format!("/proc/{}/exe", std::process::id()).into(),
        "held".into(),
        "--socket".into(),
        socket.into(),
        "--command".into(),
        start.command.clone().into(),
    ];
    if let Some(recording) = &start.recording {
        command.extend([
            "--log-path".into(),
            recording.log_path.clone().into(),
            "--max-log-bytes".into(),
            recording.max_log_bytes.to_string().into(),
        ]);
    }
    command
}

/// Runs inside `dtach`. A session without anybody who looks at it loses its output, and `ssh` asks
/// for a password only once. So nothing happens until the web server has attached to it.
pub fn run_when_attached(socket: &Path, command: &str, recording: Option<Recording>) -> Result<()> {
    // By the way it is started, `ps` would call it `exe`.
    unsafe { libc::prctl(libc::PR_SET_NAME, c"portal".as_ptr()) };
    let deadline = Instant::now() + ATTACH_PATIENCE;
    while !is_attached(socket) {
        if Instant::now() > deadline {
            bail!("nobody opened this terminal");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    // As without a keeper, a login shell sets the environment of `ssh`.
    let mut shell = Command::new("sh");
    match recording {
        Some(Recording {
            log_path,
            max_log_bytes,
        }) => {
            shell.args(["-lc", "exec script \"$@\"", "sh"]);
            crate::record_with(shell, &log_path, max_log_bytes, command)
        }
        None => Err(shell.args(["-lc", command]).exec().into()),
    }
}

/// `dtach` marks its socket as executable while somebody is attached to it.
fn is_attached(socket: &Path) -> bool {
    fs::metadata(socket).is_ok_and(|metadata| metadata.permissions().mode() & 0o100 != 0)
}

#[cfg(test)]
pub fn as_asked(start: Start) -> Value {
    let request = Request::Start(start);
    serde_json::to_value(Asked {
        protocol: PROTOCOL,
        request: &request,
    })
    .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::net::UnixListener as StdListener;
    use tokio::net::UnixStream as Stream;

    const PINNED: &str = include_str!("../contracts/keeper/protocol-1.json");

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            let folder = PathBuf::from("/tmp").join(format!("ph-{}", Uuid::new_v4()));
            runtime::ensure(&folder).unwrap();
            Self(folder)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Something that listens where a keeper would, and gives one answer to everything.
    fn pretend_keeper(folder: &Folder, answer: &str) -> std::thread::JoinHandle<Vec<Value>> {
        let listener = StdListener::bind(socket_path(&folder.0)).unwrap();
        let answer = format!("{answer}\n");
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut asked = Vec::new();
            for line in BufReader::new(stream.try_clone().unwrap()).lines() {
                asked.push(serde_json::from_str(&line.unwrap()).unwrap());
                (&stream).write_all(answer.as_bytes()).unwrap();
            }
            asked
        })
    }

    /// Send a line to a keeper as it is, and get its answer: null when it hangs up.
    async fn say(stream: &mut Stream, line: &str) -> Value {
        // Both fail when it hangs up.
        let mut answer = String::new();
        let _ = stream.write_all(format!("{line}\n").as_bytes()).await;
        let _ = tokio::io::BufReader::new(stream)
            .read_line(&mut answer)
            .await;
        serde_json::from_str(&answer).unwrap_or_default()
    }

    #[test]
    fn requests_and_answers_of_protocol_1_are_pinned() {
        assert_eq!(PROTOCOL, 1, "a new protocol needs a file of its own");
        let pinned: Value = serde_json::from_str(PINNED).unwrap();
        let session_id = Uuid::from_u128(1);
        for (name, request) in [
            ("hello", Request::Hello),
            ("end", Request::End { session_id }),
        ] {
            let request = Asked {
                protocol: 1,
                request: &request,
            };
            let request = serde_json::to_value(request).unwrap();
            assert_eq!(request, pinned["requests"][name], "{name}");
        }
        // The keeper understands them all.
        for (name, request) in pinned["requests"].as_object().unwrap() {
            let request: Request = serde_json::from_value(request.clone())
                .unwrap_or_else(|error| panic!("{name}: {error}"));
            if let Request::Start(start) = request {
                assert_eq!(&as_asked(start), &pinned["requests"][name]);
            }
        }
        for (name, given) in pinned["answers"].as_object().unwrap() {
            let answer: Answer = serde_json::from_value(given.clone()).unwrap();
            assert_eq!(&serde_json::to_value(answer).unwrap(), given, "{name}");
        }
    }

    /// The installer decides by this label whether terminals can stay open during an update.
    #[test]
    fn the_image_tells_which_keepers_it_can_work_with() {
        let protocols = UNDERSTOOD.map(|protocol| protocol.to_string()).join(" ");
        let label = format!("io.portal.keeper-protocols=\"{protocols}\"\n");
        assert!(include_str!("../../deploy/Dockerfile").contains(&label));
        // Its own keeper speaks the last one.
        assert_eq!(UNDERSTOOD.last(), Some(&PROTOCOL));
    }

    #[test]
    fn a_keeper_of_an_unknown_protocol_is_turned_down_in_plain_words() {
        let folder = Folder::new();
        let keeper = pretend_keeper(
            &folder,
            r#"{"protocol":99,"version":"9.1.0","generation":"id","more":[1]}"#,
        );
        let error = Keeper::reach(&folder.0).err().unwrap().to_string();
        assert!(error.contains("version 9.1.0"), "{error}");
        assert!(error.contains(env!("CARGO_PKG_VERSION")), "{error}");
        assert!(error.contains("bring it up to date"), "{error}");
        // It only said hello.
        assert_eq!(
            keeper.join().unwrap(),
            [json!({"protocol": 1, "request": "hello"})]
        );
    }

    #[test]
    fn what_goes_wrong_is_never_taken_for_a_problem_of_the_host() {
        let folder = Folder::new();
        let mut errors = vec![Keeper::reach(&folder.0).err().unwrap()];
        for answer in ["", "nonsense", r#"{"protocol":1,"version":"1.0.0"}"#] {
            let _ = fs::remove_file(socket_path(&folder.0));
            let keeper = pretend_keeper(&folder, answer);
            errors.push(Keeper::reach(&folder.0).err().unwrap());
            keeper.join().unwrap();
        }
        // It listened once, and is gone.
        errors.push(Keeper::reach(&folder.0).err().unwrap());
        assert_eq!(errors[0].to_string(), NOT_RUNNING);
        assert_eq!(errors[4].to_string(), NOT_RUNNING);
        for error in errors {
            let error = error.to_string();
            assert!(error.contains("portal keep"), "{error}");
            // `explain` in the web client reads these as something about the host.
            for word in [
                "refused",
                "timed out",
                "not known",
                "unreachable",
                "No such",
            ] {
                assert!(!error.contains(word), "{error}");
            }
        }
    }

    #[tokio::test]
    async fn another_user_gets_no_answer() {
        let folder = Folder::new();
        let mut sessions = Sessions::new(&folder.0).unwrap();
        for (user, answered) in [(sessions.user, true), (sessions.user + 1, false)] {
            sessions.user = user;
            let (mut client, server) = Stream::pair().unwrap();
            let hello = r#"{"protocol":1,"request":"hello"}"#;
            let (answer, ()) = tokio::join!(
                async {
                    let answer = say(&mut client, hello).await;
                    drop(client);
                    answer
                },
                sessions.converse(server)
            );
            assert_eq!(answer["generation"] == json!(sessions.generation), answered);
            assert_eq!(answer.is_null(), !answered);
        }
    }

    #[tokio::test]
    async fn a_keeper_says_what_it_cannot_do_and_goes_on() {
        let folder = Folder::new();
        let sessions = Sessions::new(&folder.0).unwrap();
        let id = Uuid::new_v4();
        let start = |protocol: u32| {
            json!({"protocol": protocol, "request": "start", "session_id": id,
                "command": "true", "environment": {}})
        };
        let dance = json!({"protocol": 1, "request": "dance"});
        let lost = json!({"protocol": 1, "request": "end", "session_id": "../../etc"});
        for (line, says) in [
            ("nonsense".to_string(), "no request"),
            (start(2).to_string(), "speaks protocol 1, not 2"),
            (json!({"request": "end"}).to_string(), "not null"),
            (dance.to_string(), "can't do this"),
            (lost.to_string(), "can't do this"),
        ] {
            let answer = sessions.answer(line.as_bytes()).await;
            let answer: Answer = serde_json::from_slice(&answer).unwrap();
            assert_eq!(answer.protocol, PROTOCOL);
            assert_eq!(answer.version, env!("CARGO_PKG_VERSION"));
            let error = answer.error.unwrap();
            assert!(error.contains(says), "{line}: {error}");
        }
        assert!(sessions.sockets().is_empty());
        // Hello is for everybody, also for a web server that is years ahead.
        let hello = json!({"protocol": 7, "request": "hello", "more": true}).to_string();
        let answer = sessions.answer(hello.as_bytes()).await;
        let answer: Answer = serde_json::from_slice(&answer).unwrap();
        assert_eq!(answer.generation, Some(sessions.generation.clone()));
        // Ending what is not there is no error, and once it stops nothing starts any more.
        let end = json!({"protocol": 1, "request": "end", "session_id": id}).to_string();
        let answer = sessions.answer(end.as_bytes()).await;
        let answer: Answer = serde_json::from_slice(&answer).unwrap();
        assert_eq!(answer.ended, Some(false));
        sessions.end_all().await;
        let answer = sessions.answer(start(1).to_string().as_bytes()).await;
        let answer: Answer = serde_json::from_slice(&answer).unwrap();
        assert!(answer.error.unwrap().contains("being stopped"));
    }
}
