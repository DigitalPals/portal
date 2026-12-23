//! Terminals that a `portal keep` holds, while the web server comes and goes.
use super::*;
use serde_json::{Value, json};
use std::net::TcpListener;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

const KEPT: [(&str, &str); 1] = [("PORTAL_KEEPER", "required")];
const TERM: i32 = libc::SIGTERM;
const KILL: i32 = libc::SIGKILL;

/// `portal keep` on the state of a test.
pub struct Keeper {
    process: Child,
}

impl Keeper {
    fn start(root: &Path) -> Self {
        Self::start_as(Path::new(portal()), root)
    }

    fn start_as(program: &Path, root: &Path) -> Self {
        let process = Command::new(program)
            .arg("--state-dir")
            .arg(root.join("data"))
            .env("PORTAL_RUN_DIR", root.join("run"))
            .arg("keep")
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let keeper = Self { process };
        wait_until("the keeper listens", || check(root).status.success());
        keeper
    }

    fn signal(&self, signal: i32) {
        assert_eq!(unsafe { libc::kill(self.process.id() as i32, signal) }, 0);
    }

    /// Tell it to stop, and wait until it has.
    fn stop(&mut self) -> std::process::ExitStatus {
        self.signal(TERM);
        let mut status = None;
        wait_until("the keeper stops", || {
            status = self.process.try_wait().unwrap();
            status.is_some()
        });
        status.unwrap()
    }
}

impl Drop for Keeper {
    fn drop(&mut self) {
        if self.process.try_wait().is_ok_and(|status| status.is_none()) {
            // SIGTERM, so that it also ends its sessions.
            let _ = self.stop();
        }
    }
}

/// As an update does it. With `fs::copy`, a process that another test starts at that moment
/// would hold the new file open, and a file that is being written can't be run.
fn put_in_place(program: &Path) {
    let install = Command::new("install")
        .args(["-m", "0755", portal()])
        .arg(program)
        .status();
    assert!(install.unwrap().success());
}

fn check(root: &Path) -> std::process::Output {
    Command::new(portal())
        .arg("--state-dir")
        .arg(root.join("data"))
        .env("PORTAL_RUN_DIR", root.join("run"))
        .args(["keep", "--check"])
        .output()
        .unwrap()
}

fn processes_with(argument: &str) -> usize {
    fs::read_dir("/proc")
        .unwrap()
        .filter_map(|entry| fs::read(entry.ok()?.path().join("cmdline")).ok())
        .filter(|arguments| String::from_utf8_lossy(arguments).contains(argument))
        .count()
}

impl WebServer {
    fn start_kept() -> Self {
        let root = TempDir::new("ph");
        let keeper = Keeper::start(&root.path);
        Self::start_with(root, Some(keeper), &KEPT)
    }

    fn keeper(&mut self) -> &mut Keeper {
        self.keeper.as_mut().unwrap()
    }

    fn signal(&self, signal: i32) {
        assert_eq!(unsafe { libc::kill(self.server.id() as i32, signal) }, 0);
    }

    /// End the web server with this signal and start another one in its place.
    fn replace(&mut self, signal: i32) {
        self.signal(signal);
        let status = self.server.wait().unwrap();
        assert_eq!(status.success(), signal == TERM, "{status}");
        (self.server, self.port) = Self::spawn(&self.root.path, &KEPT);
    }

    fn open_kept(&self, fixture: &SshFixture) -> (Value, WebTerminal) {
        let start = fixture.start_request();
        let mut terminal = self.connect();
        terminal.send_json(&start);
        terminal.accept_host_key();
        terminal.wait_for_shell(false);
        (start, terminal)
    }

    /// Come back to a session, as a browser does after it lost the connection.
    fn return_to(&self, start: &Value) -> WebTerminal {
        let mut again = start.clone();
        again["attach_only"] = true.into();
        again.as_object_mut().unwrap().remove("private_key");
        let mut terminal = self.connect();
        terminal.send_json(&again);
        let reply = terminal.read_json();
        assert_eq!(reply["type"], "started", "{reply}");
        terminal
    }

    fn json(&self, method: &str, path: &str) -> Value {
        let mut reply = String::new();
        let mut request = self.request(method, path);
        // Asking the keeper can take as long as it takes to be sure that there is none.
        request
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        request.read_to_string(&mut reply).unwrap();
        serde_json::from_str(reply.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    fn running(&self) -> Vec<Value> {
        let list = self.json("GET", "/api/sessions?active=true");
        list["sessions"].as_array().unwrap().clone()
    }

    fn doctor(&self) -> Value {
        let output = Command::new(portal())
            .arg("--state-dir")
            .arg(self.root.path.join("data"))
            .env("PORTAL_RUN_DIR", self.root.path.join("run"))
            .env("PORTAL_NETWORK_MODE", "sidecar")
            .envs(KEPT)
            .args(["doctor", "--json"])
            .output()
            .unwrap();
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        let checks = report["checks"].as_array().unwrap();
        let keeper = checks.iter().find(|check| check["name"] == "keeper");
        keeper.unwrap().clone()
    }

    fn files(&self, folder: &str) -> Vec<String> {
        fs::read_dir(self.root.path.join(folder))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    /// The processes that this server started: one `dtach` for every open terminal.
    fn children(&self) -> Vec<i32> {
        let parent = self.server.id().to_string();
        fs::read_dir("/proc")
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().to_str()?.parse().ok())
            .filter(|pid: &i32| {
                let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
                let fields = stat.rsplit_once(')').map_or("", |(_, rest)| rest);
                fields.split_whitespace().nth(1) == Some(&parent)
            })
            .collect()
    }
}

#[test]
fn terminals_outlive_the_web_server() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let mut server = WebServer::start_kept();
    assert_eq!(server.doctor()["ok"], true, "{}", server.doctor());
    let info = server.json("GET", "/api/info");
    assert_eq!(info["capabilities"]["terminals"], true, "{info}");
    let (start, mut terminal) = server.open_kept(&fixture);
    // What is typed just before a stop can get lost, so wait until the shell has it.
    terminal.type_text("MINE=still-here; echo $((40 + 2))-set\n");
    terminal.read_until(b"42-set", false);

    // A restart, a crash, and a restart in which every process of the service gets the signal, as
    // systemd does it by default. The browser hears nothing of an end, because there is none.
    for (round, signal) in [TERM, KILL, TERM].into_iter().enumerate() {
        if round == 2 {
            for client in server.children() {
                unsafe { libc::kill(client, TERM) };
            }
            terminal.assert_dropped();
        }
        server.signal(signal);
        if round < 2 {
            terminal.assert_dropped();
        }
        server.replace(signal);
        assert_eq!(server.running().len(), 1);
        terminal = server.return_to(&start);
        terminal.type_text(&format!("echo $MINE-{round}\n"));
        terminal.read_until(format!("still-here-{round}").as_bytes(), false);
    }

    // What runs next to the terminal finds the connection of the session, without a key.
    assert!(server.files("run/web-identities").is_empty());
    terminal.send_json(&json!({
        "type": "upload_file",
        "request_id": uuid::Uuid::new_v4(),
        "filename": "after-a-restart.png",
        "contents_base64": "cG5n",
    }));
    let reply = terminal.read_json();
    assert_eq!(fs::read(reply["path"].as_str().unwrap()).unwrap(), b"png");

    // The new web server can end what the old one started.
    let path = format!("/api/sessions/{}", start["session_id"].as_str().unwrap());
    let reply = server.json("DELETE", &path);
    assert_eq!(reply["process_signaled"], true, "{reply}");
    terminal.read_to_end();
    assert!(server.running().is_empty());
    assert!(server.files("run/sockets").is_empty());
}

#[test]
fn nothing_that_a_new_terminal_says_is_lost() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    for logging in ["full", "disabled"] {
        let fixture = SshFixture::start().expect("start local sshd fixture");
        let root = TempDir::new("ph");
        let keeper = Keeper::start(&root.path);
        let settings = [KEPT[0], ("PORTAL_LOGGING_MODE", logging)];
        let server = WebServer::start_with(root, Some(keeper), &settings);
        fs::create_dir_all(server.known_hosts().parent().unwrap()).unwrap();
        fs::write(
            server.known_hosts(),
            fixture.known_hosts_lines(&["ed25519"]),
        )
        .unwrap();
        // `ssh` says this once, right after the start, and then the session is over. No more than
        // twice: sshd locks out who fails too often.
        for _ in 0..2 {
            let mut start = fixture.start_request();
            start["target_user"] = "somebody".into();
            let mut terminal = server.connect();
            terminal.send_json(&start);
            let reply = terminal.read_json();
            assert_eq!(reply["type"], "started", "{reply}");
            let output = String::from_utf8(terminal.read_to_end()).unwrap();
            assert!(output.contains("Permission denied"), "{output}");
        }
        assert!(server.running().is_empty());
        assert_eq!(server.files("data/logs").is_empty(), logging == "disabled");
    }
}

#[test]
fn two_browsers_that_start_the_same_session_share_it() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start_kept();
    server.open_kept(&fixture);
    for round in 0..5 {
        let start = fixture.start_request();
        let mut terminals: Vec<_> = (0..3).map(|_| server.connect()).collect();
        for terminal in &mut terminals {
            terminal.send_json(&start);
        }
        for terminal in &mut terminals {
            let reply = terminal.read_json();
            assert_eq!(reply["type"], "started", "{reply}");
        }
        terminals[0].wait_for_shell(false);
        terminals[1].type_text(&format!("echo $((40 + {round}))-both\n"));
        for terminal in &mut terminals {
            terminal.read_until(format!("{}-both", 40 + round).as_bytes(), false);
        }
        assert!(count_occurrences(&server.log(&start["session_id"]), b"-both") > 1);
    }
    assert_eq!(server.running().len(), 6);
}

#[test]
fn without_its_keeper_the_server_opens_no_terminal_and_says_so() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let mut server = WebServer::start_with(TempDir::new("ph"), None, &KEPT);
    let mut terminal = server.connect();
    terminal.send_json(&fixture.start_request());
    // Before it asks anything about the host.
    let reply = terminal.read_json();
    assert_eq!(reply["type"], "error", "{reply}");
    let message = reply["message"].as_str().unwrap();
    assert!(
        message.contains("is not running on the server"),
        "{message}"
    );
    assert!(server.files("data/sessions").is_empty());
    assert!(server.files("run/web-identities").is_empty());
    let info = server.json("GET", "/api/info");
    assert_eq!(info["capabilities"]["terminals"], false, "{info}");
    let doctor = server.doctor();
    assert_eq!(doctor["ok"], false);
    assert!(doctor["message"].as_str().unwrap().contains("not running"));
    let check = check(&server.root.path);
    assert!(!check.status.success());
    assert!(String::from_utf8_lossy(&check.stderr).contains("not running"));

    // It needs no restart to find one.
    server.keeper = Some(Keeper::start(&server.root.path));
    let (start, mut terminal) = server.open_kept(&fixture);
    assert_eq!(server.doctor()["ok"], true);

    // Another one stays out of its way.
    let second = Command::new(portal())
        .arg("--state-dir")
        .arg(server.root.path.join("data"))
        .env("PORTAL_RUN_DIR", server.root.path.join("run"))
        .arg("keep")
        .output()
        .unwrap();
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("another `portal keep`"));

    // It takes its terminals with it, down to the last process, and tells who is looking.
    let id = start["session_id"].as_str().unwrap();
    assert!(processes_with(id) > 2);
    assert!(server.keeper().stop().success());
    assert_eq!(processes_with(id), 0);
    terminal.read_to_end();
    assert!(server.running().is_empty());
    assert!(server.files("run/sockets").is_empty());
    assert!(server.files("run/web-identities").is_empty());
    let mut look = start.clone();
    look["attach_only"] = true.into();
    let mut terminal = server.connect();
    terminal.send_json(&look);
    assert_eq!(terminal.read_json()["message"], "this session has ended");
}

#[test]
fn a_keeper_does_not_depend_on_its_file_and_can_take_a_new_one() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let root = TempDir::new("ph");
    let program = root.path.join("portal");
    put_in_place(&program);
    let keeper = Keeper::start_as(&program, &root.path);
    let process = keeper.process.id();
    let reload = || assert_eq!(unsafe { libc::kill(process as i32, libc::SIGHUP) }, 0);
    let server = WebServer::start_with(root, Some(keeper), &KEPT);
    let (start, mut terminal) = server.open_kept(&fixture);
    terminal.type_text("MINE=still-here\n");

    // An update takes the file away. The old keeper goes on with what it was started from.
    fs::remove_file(&program).unwrap();
    let mut second = server.connect();
    second.send_json(&fixture.start_request());
    assert_eq!(second.read_json()["type"], "started");
    second.wait_for_shell(false);

    // Without a new file there is nothing to change to.
    reload();
    thread::sleep(Duration::from_millis(200));
    assert!(check(&server.root.path).status.success());

    let running = || fs::metadata(format!("/proc/{process}/exe")).unwrap();
    let before = running().ino();
    // One that can't run here, such as a build for another system, would end every terminal.
    fs::write(
        &program,
        "#!/bin/sh\necho 'GLIBC_9.99 not found' >&2\nexit 1\n",
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    reload();
    thread::sleep(Duration::from_millis(400));
    assert_eq!(running().ino(), before);
    assert!(check(&server.root.path).status.success());
    put_in_place(&program);
    // Twice: the second signal can arrive while the new program is starting.
    reload();
    wait_until("the keeper runs the new file", || running().ino() != before);
    reload();
    wait_until("the keeper listens again", || {
        check(&server.root.path).status.success()
    });
    assert_eq!(running().ino(), fs::metadata(&program).unwrap().ino());

    // The terminals did not notice, and new ones open.
    terminal.type_text("echo $MINE-1\n");
    terminal.read_until(b"still-here-1", false);
    drop(terminal);
    let mut terminal = server.return_to(&start);
    terminal.type_text("echo $MINE-2\n");
    terminal.read_until(b"still-here-2", false);
    let mut third = server.connect();
    third.send_json(&fixture.start_request());
    assert_eq!(third.read_json()["type"], "started");
    third.wait_for_shell(false);
    assert_eq!(server.running().len(), 3);
}

/// Passes connections on to an SSH server. From the second one on they wait until `open` grows:
/// the first is the look at the host's key, the second is `ssh` itself.
fn slow_host(ssh_port: u16) -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let open = Arc::new(AtomicUsize::new(1));
    let limit = open.clone();
    thread::spawn(move || {
        for (number, client) in listener.incoming().enumerate() {
            let (client, limit) = (client.unwrap(), limit.clone());
            thread::spawn(move || {
                while number >= limit.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(10));
                }
                let host = TcpStream::connect(("127.0.0.1", ssh_port)).unwrap();
                let (mut from, mut to) = (client.try_clone().unwrap(), host.try_clone().unwrap());
                thread::spawn(move || {
                    let _ = std::io::copy(&mut from, &mut to);
                    let _ = to.shutdown(std::net::Shutdown::Write);
                });
                let _ = std::io::copy(&mut (&host), &mut (&client));
                let _ = client.shutdown(std::net::Shutdown::Both);
            });
        }
    });
    (port, open)
}

#[test]
fn a_key_stays_until_ssh_has_used_it_and_no_longer() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping keeper test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let mut server = WebServer::start_kept();
    let keys = |server: &WebServer| server.files("run/web-identities");
    let (port, open) = slow_host(fixture.port);
    let mut start = fixture.start_request();
    start["target_port"] = port.into();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    terminal.accept_host_key();
    let written = keys(&server);
    assert_eq!(written.len(), 1);
    let id = start["session_id"].as_str().unwrap();
    assert!(written[0].starts_with(&format!("{id}.")) && written[0].ends_with(".key"));

    // The host has not answered yet when the web server goes away, in two ways.
    for signal in [TERM, KILL] {
        server.replace(signal);
        assert_eq!(keys(&server), written);
    }
    // Also not when the browser goes away.
    drop(server.return_to(&start));
    thread::sleep(Duration::from_millis(200));
    assert_eq!(keys(&server), written);
    open.store(usize::MAX, Ordering::SeqCst);
    let mut terminal = server.return_to(&start);
    terminal.wait_for_shell(false);

    // Nobody looks after this file any more, so the keeper does.
    wait_until("the used key is removed", || keys(&server).is_empty());
    // A web server that is alive does it itself, and the terminal goes on.
    let mut start = fixture.start_request();
    start["target_port"] = port.into();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    assert_eq!(terminal.read_json()["type"], "started");
    terminal.wait_for_shell(false);
    wait_until("the used key is removed", || keys(&server).is_empty());
    terminal.assert_answers_ping();
}
