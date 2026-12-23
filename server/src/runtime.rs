//! Ephemeral runtime ownership. Durable metadata is never authority to signal a PID.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub fn require_bootstrap() -> bool {
    // Fail closed on misspelled nonempty values as well as true/1.
    std::env::var("PORTAL_REQUIRE_BOOTSTRAP")
        .is_ok_and(|v| !matches!(v.to_ascii_lowercase().as_str(), "" | "0" | "false"))
}

pub fn run_dir(state_dir: &Path) -> PathBuf {
    std::env::var_os("PORTAL_RUN_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("run"))
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .context("failed to create private directory")?;
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
        bail!("the directory must be a real directory owned by the service user");
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

pub fn ensure(state_dir: &Path) -> Result<PathBuf> {
    let dir = run_dir(state_dir);
    if !dir.is_absolute() || dir == state_dir || state_dir.starts_with(&dir) {
        bail!("PORTAL_RUN_DIR must be a dedicated absolute directory");
    }
    if dir.as_os_str().as_bytes().len() + "/sockets/".len() + 36 >= 108 {
        bail!("runtime socket paths are too long; choose a shorter PORTAL_RUN_DIR");
    }
    private_dir(&dir)?;
    for child in ["sockets", "ctl", "web-identities"] {
        private_dir(&dir.join(child))?;
    }
    Ok(dir)
}

fn private_file(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?)
}

/// Exclusive ownership of a runtime directory by one web process, or by one keeper.
pub struct ServiceLock(File);

impl Drop for ServiceLock {
    fn drop(&mut self) {
        // A flock belongs to the open file description, which a child forked by
        // another thread shares until its exec closes the O_CLOEXEC copy.
        // Unlock explicitly so dropping the guard releases the lock at once.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

/// Held by the web process, and automatically released on crash or termination.
pub fn service_lock(state_dir: &Path) -> Result<ServiceLock> {
    only_one(state_dir, "web.lock")?.context("another Portal process owns this runtime directory")
}

/// Held by `portal keep` in the same way.
pub fn keeper_lock(state_dir: &Path) -> Result<ServiceLock> {
    only_one(state_dir, "keeper.lock")?.context("another `portal keep` owns this runtime directory")
}

fn only_one(state_dir: &Path, name: &str) -> Result<Option<ServiceLock>> {
    let file = private_file(&ensure(state_dir)?.join(name))?;
    Ok(lock(&file).then(|| ServiceLock(file)))
}

/// False when another open file has the lock.
fn lock(file: &File) -> bool {
    unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
}

#[derive(Serialize, Deserialize)]
struct Generation {
    id: String,
    namespace: String,
}

fn namespace_identity() -> Result<String> {
    // Boot ID covers host reboot; PID namespace covers container replacement
    // even when an operator accidentally persists the run directory.
    Ok(format!(
        "{}:{}:{}",
        fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim(),
        fs::read_link("/proc/self/ns/pid")?.display(),
        process_start_time(&fs::read_to_string("/proc/1/stat")?)?,
    ))
}

/// The generation that a session must have to be running. `None` when `portal keep` has not
/// started yet, because then no session runs.
pub fn generation(state_dir: &Path) -> Result<Option<String>> {
    if crate::keeper::required() {
        // The sessions live where the keeper lives, and that can be another container.
        let stored = stored_generation(&ensure(state_dir)?.join("generation.json"))?;
        return Ok(stored.map(|generation| generation.id));
    }
    own_generation(state_dir).map(Some)
}

/// The generation of sessions that this process starts itself.
pub fn own_generation(state_dir: &Path) -> Result<String> {
    let dir = ensure(state_dir)?;
    let lock = private_file(&dir.join("generation.lock"))?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let path = dir.join("generation.json");
    let namespace = namespace_identity()?;
    if let Some(existing) = stored_generation(&path)?
        && existing.namespace == namespace
    {
        return Ok(existing.id);
    }
    let generation = Generation {
        id: Uuid::new_v4().to_string(),
        namespace,
    };
    let temp = dir.join(format!(".generation-{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    file.write_all(&serde_json::to_vec(&generation)?)?;
    file.sync_all()?;
    fs::rename(temp, path)?;
    Ok(generation.id)
}

fn stored_generation(path: &Path) -> Result<Option<Generation>> {
    let Ok(mut file) = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    else {
        return Ok(None);
    };
    let mut contents = String::new();
    file.read_to_string(&mut contents)?;
    Ok(serde_json::from_str(&contents).ok())
}

pub fn live_socket(path: &Path) -> bool {
    match connect_socket(path) {
        Ok(_) => true,
        // A full accept queue is still a live session. Do not block maintenance
        // diagnostics, or declare a busy server dead and discard its socket.
        Err(error) => error.kind() == std::io::ErrorKind::WouldBlock,
    }
}

/// Connected, and without blocking: neither this nor what follows waits for the other side.
pub fn connect_socket(path: &Path) -> std::io::Result<UnixStream> {
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let bytes = path.as_os_str().as_bytes();
    if bytes.len() >= addr.sun_path.len() || bytes.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid runtime socket path",
        ));
    }
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (target, byte) in addr.sun_path.iter_mut().zip(bytes) {
        *target = *byte as libc::c_char;
    }
    let fd = unsafe {
        libc::socket(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            0,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let stream = unsafe { UnixStream::from_raw_fd(fd) };
    let len =
        (std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1) as libc::socklen_t;
    if unsafe {
        libc::connect(
            stream.as_raw_fd(),
            (&addr as *const libc::sockaddr_un).cast(),
            len,
        )
    } != 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(stream)
}

pub fn session_live(state_dir: &Path, id: Uuid, recorded_generation: Option<&str>) -> Result<bool> {
    let generation = generation(state_dir)?;
    Ok(generation.is_some()
        && recorded_generation == generation.as_deref()
        && live_socket(&run_dir(state_dir).join("sockets").join(id.to_string())))
}

/// The user on the other end of a Unix socket.
pub fn peer_user(stream: &UnixStream) -> std::io::Result<u32> {
    let mut peer: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    if unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut peer as *mut libc::ucred).cast(),
            &mut len,
        )
    } != 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(peer.uid)
}

/// Only signal the dtach server authenticated by a live private socket, through
/// a pidfd. Never use stored process/group IDs (they may identify another process).
pub fn terminate_socket(path: &Path) -> Result<bool> {
    let stream = match connect_socket(path) {
        Ok(stream) => stream,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(false);
        }
        Err(error) => return Err(error.into()),
    };
    if peer_user(&stream)? != unsafe { libc::geteuid() } {
        bail!("session socket is not owned by the service user");
    }
    // dtach binds before daemonizing, so SO_PEERCRED.pid can be its exited
    // parent. Resolve the actual listener owner through /proc, not saved PIDs.
    let socket_name = path.to_str().context("session socket path must be UTF-8")?;
    let inodes: Vec<String> = fs::read_to_string("/proc/net/unix")?
        .lines()
        .filter_map(|line| {
            let prefix = line.strip_suffix(socket_name)?;
            if !prefix.ends_with(char::is_whitespace) {
                return None;
            }
            let fields: Vec<_> = prefix.split_whitespace().collect();
            (fields.len() == 7 && fields[3] == "00010000")
                .then(|| format!("socket:[{}]", fields[6]))
        })
        .collect();
    let mut owner = None;
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
        else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        let proc_dir = entry.path();
        let Ok(executable) = fs::read_link(proc_dir.join("exe")) else {
            continue;
        };
        if executable.file_name().and_then(|s| s.to_str()) != Some("dtach") {
            continue;
        }
        let Ok(argv) = fs::read(proc_dir.join("cmdline")) else {
            continue;
        };
        if !argv
            .split(|b| *b == 0)
            .any(|arg| arg == path.as_os_str().as_bytes())
        {
            continue;
        }
        let Ok(before) = fs::read_to_string(proc_dir.join("stat")) else {
            continue;
        };
        let process = match Process::open(pid) {
            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => continue,
            process => process.context("safe session termination requires Linux pidfd support")?,
        };
        let Ok(after) = fs::read_to_string(proc_dir.join("stat")) else {
            continue;
        };
        if process_start_time(&before)? != process_start_time(&after)? {
            continue;
        }
        let Ok(fds) = fs::read_dir(proc_dir.join("fd")) else {
            continue;
        };
        let owns_listener = fds
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| fs::read_link(entry.path()).ok())
            .any(|link| {
                inodes
                    .iter()
                    .any(|inode| link.as_os_str() == std::ffi::OsStr::new(inode))
            });
        if !owns_listener {
            continue;
        }
        if owner.is_some() {
            bail!("session socket has ambiguous process ownership");
        }
        owner = Some(process);
    }
    let Some(owner) = owner else {
        if !live_socket(path) {
            return Ok(false);
        }
        bail!("could not verify the dtach session socket owner");
    };
    match owner.signal(libc::SIGTERM) {
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => Ok(false),
        sent => Ok(sent.map(|()| true)?),
    }
}

/// A process itself (pidfd), and not its number, which another process can have a moment later.
pub struct Process(OwnedFd);

impl Process {
    pub fn open(pid: i32) -> std::io::Result<Self> {
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Self(unsafe { OwnedFd::from_raw_fd(fd as i32) }))
    }

    /// Fails with `ESRCH` once it has ended. Signal 0 only looks whether this is allowed.
    pub fn signal(&self, signal: i32) -> std::io::Result<()> {
        let nothing = std::ptr::null::<libc::siginfo_t>();
        let fd = self.0.as_raw_fd();
        if unsafe { libc::syscall(libc::SYS_pidfd_send_signal, fd, signal, nothing, 0) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

fn process_start_time(stat: &str) -> Result<&str> {
    // comm may contain spaces or parentheses. starttime is field 22.
    stat.rsplit_once(')')
        .and_then(|(_, rest)| rest.split_whitespace().nth(19))
        .context("invalid process identity")
}

pub fn check_process_signaling() -> Result<()> {
    let own = i32::try_from(std::process::id())?;
    Ok(Process::open(own)?.signal(0)?)
}

/// `ssh` reads its key once, to sign in. A host that takes longer than this has failed.
const SIGN_IN_TIME: Duration = Duration::from_secs(5 * 60);
/// A key is written right before its session starts.
const JUST_WRITTEN: Duration = Duration::from_secs(5);

/// The private key that the `ssh` of one session signs in with, as a file that only this user can
/// read. It goes when this is dropped.
///
/// The file is locked as long as this exists. A lock ends with its process, also after a crash, so
/// whoever finds a key without one knows that nobody looks after it any more.
pub struct Identity {
    path: PathBuf,
    run_dir: PathBuf,
    file: File,
}

impl Identity {
    pub fn write(state_dir: &Path, session_id: Uuid, private_key: &str) -> Result<Self> {
        let run_dir = ensure(state_dir)?;
        // Named after its session, so that others can see whether it is still needed.
        let name = format!("{session_id}.{}.key", Uuid::new_v4());
        let path = run_dir.join("web-identities").join(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .context("failed to create web identity file")?;
        lock(&file);
        let mut identity = Self {
            path,
            run_dir,
            file,
        };
        let end = if private_key.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        for part in [private_key, end] {
            identity
                .file
                .write_all(part.as_bytes())
                .context("failed to write web identity file")?;
        }
        Ok(identity)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Identity {
    fn drop(&mut self) {
        // With a keeper the session goes on without this process, and then `ssh` may still have to
        // read its key. The keeper removes that one a moment later.
        if !crate::keeper::required() || !signs_in_with(&self.run_dir, &self.path) {
            let _ = fs::remove_file(&self.path);
        }
        unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

/// Whether the session of this key is running and has not signed in to its host yet.
fn signs_in_with(run_dir: &Path, key: &Path) -> bool {
    let session = key
        .file_name()
        .and_then(|name| name.to_str()?.split_once('.'))
        .and_then(|(session, _)| Uuid::parse_str(session).ok());
    session.is_some_and(|session| {
        age(key) < SIGN_IN_TIME
            && live_socket(&run_dir.join("sockets").join(session.to_string()))
            // `ssh` listens here from the moment that the host has accepted the sign-in.
            && !run_dir.join("ctl").join(session.to_string()).exists()
    })
}

/// Old when that can't be told: a key must not stay because of a clock.
fn age(path: &Path) -> Duration {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|written| written.elapsed().ok())
        .unwrap_or(Duration::MAX)
}

/// Remove keys that were left behind. With a keeper a session can still be signing in with one.
pub fn clear_identities(state_dir: &Path, with_keeper: bool) -> Result<()> {
    let run_dir = ensure(state_dir)?;
    // Legacy versions wrote keys into durable state. Clean these on migration too.
    for dir in [
        run_dir.join("web-identities"),
        state_dir.join("web-identities"),
    ] {
        if !dir.exists() {
            continue;
        }
        private_dir(&dir)?;
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().is_none_or(|ext| ext != "key")
                || (with_keeper && is_looked_after(&run_dir, &path))
            {
                continue;
            }
            match fs::remove_file(path) {
                // Its own web server was faster.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                result => result?,
            }
        }
    }
    Ok(())
}

fn is_looked_after(run_dir: &Path, key: &Path) -> bool {
    age(key) < JUST_WRITTEN
        || signs_in_with(run_dir, key)
        || File::open(key).is_ok_and(|file| !lock(&file))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            Self(std::path::PathBuf::from("/tmp").join(format!("ph-{}", Uuid::new_v4())))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn generation_changes_after_runtime_replacement_or_namespace_change() {
        let fixture = Fixture::new();
        let first = own_generation(&fixture.0).unwrap();
        assert_eq!(own_generation(&fixture.0).unwrap(), first);
        assert_eq!(generation(&fixture.0).unwrap().as_ref(), Some(&first));
        fs::remove_dir_all(run_dir(&fixture.0)).unwrap();
        let second = own_generation(&fixture.0).unwrap();
        assert_ne!(first, second);
        let manifest = run_dir(&fixture.0).join("generation.json");
        fs::write(
            manifest,
            serde_json::to_vec(&Generation {
                id: second.clone(),
                namespace: "previous-container".into(),
            })
            .unwrap(),
        )
        .unwrap();
        assert_ne!(own_generation(&fixture.0).unwrap(), second);
    }

    #[test]
    fn socket_liveness_and_generation_are_both_required() {
        let fixture = Fixture::new();
        let generation = own_generation(&fixture.0).unwrap();
        let id = Uuid::new_v4();
        let socket = run_dir(&fixture.0).join("sockets").join(id.to_string());
        fs::write(&socket, "stale file").unwrap();
        assert!(!session_live(&fixture.0, id, Some(&generation)).unwrap());
        fs::remove_file(&socket).unwrap();
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(session_live(&fixture.0, id, Some(&generation)).unwrap());
        assert!(!session_live(&fixture.0, id, Some("previous-container")).unwrap());
        // A connectable socket owned by this test process must never authorize a signal.
        assert!(terminate_socket(&socket).is_err());
        drop(listener);
        // A process that another test starts shares the listener until its exec closes it.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while session_live(&fixture.0, id, Some(&generation)).unwrap() {
            assert!(
                std::time::Instant::now() < deadline,
                "the socket stays live"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn full_socket_queue_is_active_without_blocking_diagnostics() {
        let fixture = Fixture::new();
        let socket = ensure(&fixture.0).unwrap().join("sockets/busy");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 1) }, 0);
        let mut queued = Vec::new();
        let mut full = false;
        for _ in 0..8 {
            match connect_socket(&socket) {
                Ok(connection) => queued.push(connection),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    full = true;
                    break;
                }
                Err(error) => panic!("unexpected socket error: {error}"),
            }
        }
        assert!(full);
        assert!(live_socket(&socket));
        assert!(terminate_socket(&socket).is_err());
    }

    #[test]
    fn private_runtime_rejects_symlinks_and_excludes_other_users() {
        let fixture = Fixture::new();
        let directory = ensure(&fixture.0).unwrap();
        assert_eq!(
            fs::metadata(&directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let identities = directory.join("web-identities");
        fs::remove_dir(&identities).unwrap();
        std::os::unix::fs::symlink(&fixture.0, &identities).unwrap();
        assert!(ensure(&fixture.0).is_err());
    }

    #[test]
    fn a_key_that_was_left_stays_only_while_its_session_signs_in() {
        let fixture = Fixture::new();
        let run_dir = ensure(&fixture.0).unwrap();
        let keys = run_dir.join("web-identities");
        let written = |path: &Path, seconds_ago: u64| {
            let at = std::time::SystemTime::now() - Duration::from_secs(seconds_ago);
            let file = File::options().write(true).open(path).unwrap();
            file.set_modified(at).unwrap();
        };
        let key = |session: Uuid, seconds_ago: u64| {
            let path = keys.join(format!("{session}.{}.key", Uuid::new_v4()));
            fs::write(&path, "key").unwrap();
            written(&path, seconds_ago);
            path
        };
        let [signing_in, signed_in, over] = [(); 3].map(|()| Uuid::new_v4());
        let _sessions = [signing_in, signed_in].map(|session| {
            let socket = run_dir.join("sockets").join(session.to_string());
            std::os::unix::net::UnixListener::bind(socket).unwrap()
        });
        fs::write(run_dir.join("ctl").join(signed_in.to_string()), "").unwrap();
        // The web server that wrote this one is alive.
        let held = Identity::write(&fixture.0, over, "key").unwrap();
        written(held.path(), 3600);

        let stay = [
            key(signing_in, 60),
            // Its session is about to start.
            key(over, 0),
            held.path().to_path_buf(),
        ];
        // Of version 0.7.0, which gave them other names.
        let old_name = keys.join(format!("{}.key", Uuid::new_v4()));
        fs::write(&old_name, "key").unwrap();
        written(&old_name, 60);
        let go = [
            key(signing_in, 301),
            key(signed_in, 60),
            key(over, 60),
            old_name,
        ];
        clear_identities(&fixture.0, true).unwrap();
        assert_eq!(stay.each_ref().map(|path| path.exists()), [true; 3]);
        assert_eq!(go.each_ref().map(|path| path.exists()), [false; 4]);
        // Without a keeper no session outlives the server, so nothing stays.
        clear_identities(&fixture.0, false).unwrap();
        assert_eq!(fs::read_dir(&keys).unwrap().count(), 0);
    }

    #[test]
    fn a_process_ends_whatever_it_does_with_signals() {
        use std::os::unix::process::ExitStatusExt;
        // It ignores the signals that ask, as a `dtach` that is stuck does.
        let mut child = std::process::Command::new("sh")
            .args(["-c", "trap '' HUP TERM; echo ready; exec sleep 60"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let process = Process::open(child.id() as i32).unwrap();
        let mut ready = [0; 5];
        let output = child.stdout.as_mut().unwrap();
        output.read_exact(&mut ready).unwrap();
        process.signal(libc::SIGHUP).unwrap();
        assert!(child.try_wait().unwrap().is_none());
        process.signal(libc::SIGKILL).unwrap();
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        // Its number is free now, so whoever has it is somebody else.
        let error = process.signal(libc::SIGKILL).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ESRCH));
    }

    #[test]
    fn web_service_lock_is_exclusive_and_released_on_drop() {
        let fixture = Fixture::new();
        let lock = service_lock(&fixture.0).unwrap();
        assert!(service_lock(&fixture.0).is_err());
        drop(lock);
        assert!(service_lock(&fixture.0).is_ok());
    }

    #[test]
    fn real_dtach_peer_termination_closes_the_detached_session() {
        if !crate::command_exists("dtach").unwrap_or(false) {
            eprintln!("skipping real dtach termination: enter the project development shell");
            return;
        }
        let fixture = Fixture::new();
        let socket = ensure(&fixture.0)
            .unwrap()
            .join("sockets")
            .join("termination");
        let status = std::process::Command::new("dtach")
            .arg("-n")
            .arg(&socket)
            .args(["sleep", "30"])
            .status()
            .unwrap();
        assert!(status.success());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !live_socket(&socket) {
            assert!(std::time::Instant::now() < deadline, "dtach did not start");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(terminate_socket(&socket).unwrap());
        while live_socket(&socket) {
            assert!(
                std::time::Instant::now() < deadline,
                "dtach did not terminate"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}
