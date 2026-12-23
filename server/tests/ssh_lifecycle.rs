use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};

mod common;
#[path = "ssh_lifecycle/keeper.rs"]
mod keeper;

fn portal() -> &'static str {
    env!("CARGO_BIN_EXE_portal")
}

#[test]
fn attach_detach_reconnect_replay_and_exit() {
    if missing_any(&[
        "sshd",
        "ssh",
        "ssh-add",
        "ssh-agent",
        "ssh-keygen",
        "dtach",
        "script",
    ]) {
        eprintln!("skipping SSH lifecycle test; required system dependencies are missing");
        return;
    }

    let fixture = SshFixture::start().expect("start local sshd fixture");
    let state_dir = TempDir::new("portal-state");
    let home_dir = TempDir::new("portal-home");
    let home_ssh = home_dir.path.join(".ssh");
    fs::create_dir_all(&home_ssh).unwrap();
    fs::copy(&fixture.client_key, home_ssh.join("id_ed25519")).unwrap();
    set_private_key_permissions(&home_ssh.join("id_ed25519"));

    let session_id = uuid::Uuid::new_v4().to_string();
    let mut first = spawn_attach(&fixture, &state_dir.path, &home_dir.path, &session_id);
    first
        .stdin
        .write_all(
            b"printf PROXY_; printf FIRST_REPLAY_ONLY; printf '\\n'; clear; printf PROXY_; printf CURRENT_SCREEN; printf '\\n'; sleep 30\n",
        )
        .unwrap();
    first
        .reader
        .wait_for(b"PROXY_CURRENT_SCREEN", Duration::from_secs(10));
    first.stdin.write_all(&[0x1c]).unwrap();
    wait_for_attach_exit(first, Duration::from_secs(10));

    let active = list_active_sessions(&state_dir.path);
    assert_eq!(active, 1);

    let mut second = spawn_attach(&fixture, &state_dir.path, &home_dir.path, &session_id);
    second
        .reader
        .wait_for(b"PROXY_FIRST_REPLAY_ONLY", Duration::from_secs(10));
    second.stdin.write_all(&[0x1c]).unwrap();
    wait_for_attach_exit(second, Duration::from_secs(10));

    let active = list_active_sessions(&state_dir.path);
    assert_eq!(active, 1);

    let mut second = spawn_attach_with_replay(
        &fixture,
        &state_dir.path,
        &home_dir.path,
        &session_id,
        Some(0),
    );
    second
        .reader
        .assert_not_seen(b"PROXY_FIRST_REPLAY_ONLY", Duration::from_millis(500));
    second.stdin.write_all(&[0x03]).unwrap();
    second
        .stdin
        .write_all(b"echo PROXY_SECOND\nexit\n")
        .unwrap();
    second
        .reader
        .wait_for(b"PROXY_SECOND", Duration::from_secs(10));
    wait_for_attach_exit(second, Duration::from_secs(10));

    let active = list_active_sessions(&state_dir.path);
    assert_eq!(active, 0);

    // It does not start again on another target.
    let other = Command::new(portal())
        .arg("--state-dir")
        .arg(&state_dir.path)
        .args(["attach", "--session-id", &session_id])
        .args(["--target-host", "192.0.2.7", "--target-user", "john"])
        .output()
        .unwrap();
    assert!(!other.status.success());
    let error = String::from_utf8_lossy(&other.stderr);
    assert!(error.contains("this session belongs to"), "{error}");
}

const WEB_TERMINAL_TOOLS: [&str; 6] = [
    "sshd",
    "ssh",
    "ssh-keyscan",
    "ssh-keygen",
    "dtach",
    "script",
];
const FLOW_WINDOW: usize = 512 * 1024;
/// The window plus the frame that crosses it.
const MOST_UNACKNOWLEDGED: usize = FLOW_WINDOW + 80 * 1024;

#[test]
fn browser_terminal_flow_control_pauses_resumes_and_ends() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping browser terminal test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();

    let mut terminal = server.open_terminal(&fixture, true);
    // Without acknowledgements the flood stops, whatever `yes` still has.
    terminal.type_text("yes flood\n");
    let received = terminal.read_until_quiet();
    assert!(
        received > FLOW_WINDOW && received <= MOST_UNACKNOWLEDGED,
        "{received} bytes arrived without acknowledgement"
    );
    // More input than the PTY can hold must not block the socket, or the
    // acknowledgements behind it would never be read.
    terminal.type_text(&"x".repeat(512 * 1024));
    terminal.send_json(&serde_json::json!({"type": "resize", "cols": 100, "rows": 40}));
    terminal.assert_answers_ping();
    terminal.type_text("\u{3}");

    // Catching up resumes the output and brings Ctrl+C through.
    terminal.acknowledge(received);
    terminal.type_text("\nprintf 'SI%s %s\\n' ZE \"$(stty size)\"\n");
    terminal.read_until(b"SIZE 40 100", true);

    // The session ends while output is paused: nothing is lost, no hang.
    terminal.type_text("head -c 610000 /dev/zero | tr '\\0' z; printf 'LA%s' ST; exit\n");
    let output = terminal.read_to_end();
    let printed = output.iter().filter(|byte| **byte == b'z').count();
    assert!(printed >= 610_000, "only {printed} bytes before the end");
    assert_eq!(count_occurrences(&output, b"LAST"), 1);
}

#[test]
fn a_closed_terminal_leaves_nothing_behind_when_its_program_reads_nothing() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping input test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let paste = |megabytes: usize| tungstenite::Message::Binary(vec![b'x'; megabytes << 20]);

    // A big paste arrives in full.
    let mut terminal = server.open_terminal(&fixture, true);
    let ptys = server.open_ptys();
    assert!(ptys > 0);
    terminal.type_text("stty raw -echo; printf 'RE%s' ADS; head -c 5242880 | wc -c\n");
    terminal.read_until(b"READS", true);
    terminal.socket.send(paste(5)).unwrap();
    terminal.read_until(b"5242880", true);

    // Then nobody reads. The socket goes on, and closing it frees everything.
    terminal.type_text("printf 'SLE%s' EPS; sleep 60\n");
    terminal.read_until(b"SLEEPS", true);
    terminal.socket.send(paste(8)).unwrap();
    terminal.assert_answers_ping();
    drop(terminal);
    server.wait_until_no_pty_is_open();

    // Without end it is no paste, and the server does not keep it.
    let mut start = fixture.start_request();
    start["flow_control"] = true.into();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    assert_eq!(terminal.read_json()["type"], "started");
    terminal.wait_for_shell(true);
    terminal.type_text("stty raw -echo; printf 'SLE%s' EPS; sleep 60\n");
    terminal.read_until(b"SLEEPS", true);
    for _ in 0..3 {
        terminal.socket.send(paste(8)).unwrap();
    }
    let reply = terminal.read_json();
    assert_eq!(reply["type"], "error", "{reply}");
    terminal.assert_dropped();
    server.wait_until_no_pty_is_open();
}

#[test]
fn terminal_without_flow_control_is_never_paused() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping terminal test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut terminal = server.open_terminal(&fixture, false);
    terminal.type_text("yes flood | head -c 3000000; printf 'AF%s\\n' TER\n");
    let output = terminal.read_until(b"AFTER", false);
    assert!(output.len() >= 3_000_000);
    terminal.type_text("exit\n");
    terminal.read_to_end();
}

#[test]
fn every_key_reaches_the_program() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping key test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut terminal = server.open_terminal(&fixture, false);
    terminal.type_text("stty raw -echo; printf 'RE%s' ADS; od -An -v -tx1 -w1\n");
    terminal.read_until(b"READS", false);
    // Ctrl+Z and Ctrl+\ mean something to dtach, when they arrive on their own.
    for (key, shown) in [("\u{1a}", "1a"), ("\u{1c}", "1c"), ("\u{3}", "03")] {
        terminal.type_text(key);
        terminal.read_until(shown.as_bytes(), false);
    }
}

#[test]
fn a_host_is_trusted_by_the_one_key_its_owner_saw() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping host key test; required system dependencies are missing");
        return;
    }
    let all = ["rsa", "ecdsa", "ed25519"];
    let mut fixture = SshFixture::start_with(&all).expect("start local sshd fixture");
    let server = WebServer::start();
    let start = |server: &WebServer, fixture: &SshFixture| {
        let mut terminal = server.connect();
        terminal.send_json(&fixture.start_request());
        let reply = terminal.read_json();
        (terminal, reply)
    };
    let answer = |terminal: &mut WebTerminal, accepted: bool| {
        let answer = serde_json::json!({"type": "host_key_response", "accepted": accepted});
        terminal.send_json(&answer);
        terminal.read_json()
    };

    let (mut terminal, question) = start(&server, &fixture);
    assert_eq!(question["type"], "host_key_verification");
    assert_eq!(question["key_type"], "ssh-ed25519");
    assert_eq!(question["fingerprint"], fixture.fingerprint("ed25519"));
    assert!(
        question
            .get("old_fingerprint")
            .is_none_or(|old| old.is_null())
    );
    assert_eq!(answer(&mut terminal, true)["type"], "started");
    terminal.wait_for_shell(false);
    let stored = |server: &WebServer| fs::read_to_string(server.known_hosts()).unwrap();
    assert_eq!(stored(&server).lines().count(), 1, "{}", stored(&server));
    assert!(stored(&server).contains(" ssh-ed25519 "));

    // The server still offers its other keys, but ssh takes the one it knows.
    let (mut terminal, reply) = start(&server, &fixture);
    assert_eq!(reply["type"], "started", "{reply}");
    terminal.wait_for_shell(false);

    // Older versions stored every key of a host after showing one of them.
    fs::write(server.known_hosts(), fixture.known_hosts_lines(&all)).unwrap();
    let (mut terminal, reply) = start(&server, &fixture);
    assert_eq!(reply["type"], "started", "{reply}");
    terminal.wait_for_shell(false);

    // One of these keys changes. The two others do not make up for it.
    let old = fixture.fingerprint("ecdsa");
    fixture.replace_host_key("ecdsa");
    fixture.serve_host_keys(&all);
    for accepted in [false, true] {
        let (mut terminal, question) = start(&server, &fixture);
        assert_eq!(question["type"], "host_key_verification", "{question}");
        assert_eq!(question["key_type"], "ecdsa-sha2-nistp256");
        assert_eq!(question["fingerprint"], fixture.fingerprint("ecdsa"));
        assert_eq!(question["old_fingerprint"], old);
        let reply = answer(&mut terminal, accepted);
        if accepted {
            assert_eq!(reply["type"], "started", "{reply}");
            terminal.wait_for_shell(false);
        } else {
            assert_eq!(reply["type"], "error", "{reply}");
            assert_eq!(stored(&server).lines().count(), 3);
        }
    }
    assert_eq!(stored(&server).lines().count(), 1, "{}", stored(&server));
    let (mut terminal, reply) = start(&server, &fixture);
    assert_eq!(reply["type"], "started", "{reply}");
    terminal.wait_for_shell(false);
}

#[test]
fn an_older_question_cannot_replace_a_newer_answer() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping host key test; required system dependencies are missing");
        return;
    }
    let mut fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let ask = |fixture: &SshFixture| {
        let mut terminal = server.connect();
        terminal.send_json(&fixture.start_request());
        let reply = terminal.read_json();
        (terminal, reply)
    };
    let accept = serde_json::json!({"type": "host_key_response", "accepted": true});

    // Two tabs ask about the same new host, but another server answered the first.
    let (mut first, question) = ask(&fixture);
    assert_eq!(question["fingerprint"], fixture.fingerprint("ed25519"));
    let wrong = fixture.fingerprint("ed25519");
    fixture.replace_host_key("ed25519");
    fixture.serve_host_keys(&["ed25519"]);
    let (mut second, question) = ask(&fixture);
    let right = fixture.fingerprint("ed25519");
    assert_eq!(question["fingerprint"], right);
    second.accept_question();

    // The server looks again, and now the host is one that the owner knows.
    let stored = fs::read_to_string(server.known_hosts()).unwrap();
    first.accept_question();
    first.wait_for_shell(false);
    assert_eq!(fs::read_to_string(server.known_hosts()).unwrap(), stored);

    // With the other key it is a host that has changed, which the question says.
    fixture.replace_host_key("ed25519");
    fixture.serve_host_keys(&["ed25519"]);
    fs::remove_file(server.known_hosts()).unwrap();
    let (mut third, question) = ask(&fixture);
    assert!(question.get("old_fingerprint").is_none());
    fs::write(server.known_hosts(), &stored).unwrap();
    third.send_json(&accept);
    let question = third.read_json();
    assert_eq!(question["type"], "host_key_verification", "{question}");
    assert_eq!(question["old_fingerprint"], right);
    assert_ne!(question["fingerprint"], wrong);
    third.accept_question();
    third.wait_for_shell(false);
}

#[test]
fn a_revoked_host_key_is_refused_in_plain_words() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping host key test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let line = fixture.known_hosts_lines(&["ed25519"]);
    let (_, key) = line.split_once(' ').unwrap();
    fs::create_dir_all(server.known_hosts().parent().unwrap()).unwrap();
    // Also when it is trusted as well.
    for known in [
        format!("@revoked * {key}"),
        format!("{line}@revoked * {key}"),
    ] {
        fs::write(server.known_hosts(), &known).unwrap();
        let mut terminal = server.connect();
        terminal.send_json(&fixture.start_request());
        let reply = terminal.read_json();
        assert_eq!(reply["type"], "error", "{reply}");
        let message = reply["message"].as_str().unwrap();
        assert!(message.contains("marked as revoked"), "{message}");
        assert_eq!(fs::read_to_string(server.known_hosts()).unwrap(), known);
    }
    // An authority for this host does not get in the way.
    let authority = format!("@cert-authority {line}");
    fs::write(server.known_hosts(), &authority).unwrap();
    server.open_terminal(&fixture, false);
    let stored = fs::read_to_string(server.known_hosts()).unwrap();
    assert!(stored.starts_with(&authority) && stored.lines().count() == 2);
}

#[test]
fn a_running_session_opens_without_asking_its_host_again() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping attach test; required system dependencies are missing");
        return;
    }
    let mut fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let start = fixture.start_request();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    terminal.accept_host_key();
    terminal.wait_for_shell(false);
    drop(terminal);

    // Connections that are open live on, but nobody can scan or connect now.
    fixture.stop_listening();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    let reply = terminal.read_json();
    assert_eq!(reply["type"], "started", "{reply}");
    terminal.type_text("printf 'STI%s' LL\n");
    terminal.read_until(b"STILL", false);

    let refuse_other_target = || {
        let mut other = start.clone();
        other["target_user"] = "somebody else".into();
        for attach_only in [false, true] {
            other["attach_only"] = attach_only.into();
            let mut terminal = server.connect();
            terminal.send_json(&other);
            let reply = terminal.read_json();
            assert_eq!(reply["type"], "error", "{reply}");
            let message = reply["message"].as_str().unwrap();
            assert!(message.contains("this session belongs to"), "{message}");
        }
    };
    // This is how it looks after the host was edited.
    let mut moved = start.clone();
    moved["target_user"] = "somebody else".into();
    let mut same = server.connect();
    same.send_json(&moved);
    assert_eq!(same.read_json()["type"], "started");
    drop(same);

    let mut other = server.connect();
    other.send_json(&fixture.start_request());
    let reply = other.read_json();
    assert_eq!(reply["type"], "error", "{reply}");

    // A client that only wants to look never starts a session over an ended one.
    terminal.type_text("printf 'LA%s\\n' ST; exit\n");
    terminal.read_to_end();
    let log = || server.log(&start["session_id"]);
    assert_eq!(count_occurrences(&log(), b"LAST"), 1);
    let mut look = start.clone();
    look["attach_only"] = true.into();
    let mut terminal = server.connect();
    terminal.send_json(&look);
    let reply = terminal.read_json();
    assert_eq!(reply["message"], "this session has ended", "{reply}");
    refuse_other_target();
    assert_eq!(count_occurrences(&log(), b"LAST"), 1);
}

#[test]
fn signing_out_closes_what_this_browser_opened_and_nothing_else() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping sign-out test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let start = fixture.start_request();
    let mut browser = server.connect();
    browser.send_json(&start);
    browser.accept_host_key();
    browser.wait_for_shell(false);
    let mut other = server.connect_as(WebServer::OTHER);
    other.send_json(&start);
    assert_eq!(other.read_json()["type"], "started");
    // Opened, but it has not said yet what it wants.
    let mut waiting = server.connect();
    let mut events = server.request("GET", "/api/sync/v2/events");
    let mut head = [0; 12];
    events.read_exact(&mut head).unwrap();
    assert_eq!(&head, b"HTTP/1.1 200");
    browser.assert_answers_ping();

    let mut reply = String::new();
    let mut sign_out = server.request("DELETE", "/api/web/session");
    sign_out.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
    let signed_out = Instant::now();
    browser.assert_dropped();
    // Fails when the stream is still open after the socket's read timeout.
    events.read_to_end(&mut Vec::new()).unwrap();
    assert!(signed_out.elapsed() < Duration::from_secs(3));
    waiting.send_json(&fixture.start_request());
    waiting.assert_dropped();

    // The session itself and the other browser that shows it do not notice.
    other.assert_answers_ping();
    other.type_text("printf 'STI%s' LL\n");
    other.read_until(b"STILL", false);
}

#[test]
fn locking_closes_what_this_browser_opened_and_its_session_goes_on() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping lock test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let start = fixture.start_request();
    let mut browser = server.connect();
    browser.send_json(&start);
    browser.accept_host_key();
    browser.wait_for_shell(false);
    browser.type_text("KEEP=still-here\n");
    let mut other = server.connect_as(WebServer::OTHER);
    other.send_json(&start);
    assert_eq!(other.read_json()["type"], "started");
    let mut waiting = server.connect();
    let mut events = server.request("GET", "/api/sync/v2/events");
    let mut head = [0; 12];
    events.read_exact(&mut head).unwrap();
    assert_eq!(&head, b"HTTP/1.1 200");

    // Its time is over. The next request notices, and with it everything that is open.
    let change = |set: &str| {
        let db = rusqlite::Connection::open(server.root.path.join("data/portal.db")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        let sql = format!("UPDATE web_sessions SET {set} WHERE token_hash = ?1");
        let hash = WebServer::hash(WebServer::BROWSER.0);
        assert_eq!(db.execute(&sql, [hash]).unwrap(), 1);
    };
    change("lock_after_minutes = 15, active_at = 'long ago'");
    let locked = Instant::now();
    let mut reply = String::new();
    let mut request = server.request("GET", "/api/sessions");
    request.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 423"), "{reply}");
    browser.assert_dropped();
    events.read_to_end(&mut Vec::new()).unwrap();
    assert!(locked.elapsed() < Duration::from_secs(3));
    waiting.send_json(&fixture.start_request());
    waiting.assert_dropped();

    // The session itself and the other browser that shows it do not notice.
    other.assert_answers_ping();
    // Open again, this browser finds the same shell.
    change("lock_after_minutes = NULL");
    let mut back = server.connect();
    back.send_json(&start);
    assert_eq!(back.read_json()["type"], "started");
    back.type_text("echo $KEEP-1\n");
    back.read_until(b"still-here-1", false);
}

#[test]
fn ending_a_session_ends_its_program_on_the_host() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping end of session test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut terminal = server.open_terminal(&fixture, false);
    // This one does not care that its input ends.
    let number = fixture.root.path.join("program");
    terminal.type_text(&format!(
        "echo $$ > '{}'; exec sleep 60\n",
        number.display()
    ));
    let program = || fs::read_to_string(&number).unwrap_or_default();
    wait_until("the program", || program().ends_with('\n'));
    let command = format!("/proc/{}/cmdline", program().trim());
    // One that has ended has no command line, also when nobody has asked how it ended.
    let runs = || fs::read(&command).is_ok_and(|line| !line.is_empty());
    assert!(runs());

    let session = server.sessions().remove(0);
    let path = format!("/api/sessions/{}", session["session_id"].as_str().unwrap());
    let mut reply = String::new();
    let mut end = server.request("DELETE", &path);
    end.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    wait_until("the end of the program", || !runs());
}

#[test]
fn a_program_that_needs_the_owner_is_noticed_without_a_browser() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping activity test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut start = fixture.start_request();
    let mut terminal = server.connect();
    terminal.send_json(&start);
    terminal.accept_host_key();
    terminal.wait_for_shell(false);
    // The prompt of the account's own shell may have set a title.
    let session = server.sessions().remove(0);
    assert_eq!(session["activity"]["state"], serde_json::Value::Null);

    // It asks when nobody is there any more.
    let ask = r"\033]7501;state=blocked:kind=permission:app=claude-code:msg=UnVuIGl0Pw==\033\\";
    terminal.type_text(&format!("sleep 1; printf '{ask}'\n"));
    terminal.read_until(b"printf", false);
    drop(terminal);
    let mut events = server.request("GET", "/api/sync/v2/events");
    let activity = server.wait_for_session(|session| session["activity"]["needs_you"] == true);
    let activity = &activity["activity"];
    assert_eq!(activity["state"], "blocked");
    assert_eq!(activity["kind"], "permission");
    assert_eq!(activity["app"], "claude-code");
    assert_eq!(activity["message"], "Run it?");
    // Every open browser hears that at once.
    let (mut heard, mut piece) = (String::new(), [0; 1024]);
    while !heard.contains("event: sessions") {
        let size = events.read(&mut piece).unwrap();
        heard += &String::from_utf8_lossy(&piece[..size]);
    }

    // Open is not enough. The owner has to look.
    start["attach_only"] = true.into();
    let mut terminal = server.connect_as(WebServer::OTHER);
    terminal.send_json(&start);
    assert_eq!(terminal.read_json()["type"], "started");
    thread::sleep(Duration::from_millis(600));
    assert_eq!(server.sessions()[0]["activity"]["needs_you"], true);
    terminal.send_json(&serde_json::json!({"type": "watching", "visible": true}));
    let seen = server.wait_for_session(|session| session["activity"]["needs_you"].is_null());
    assert_eq!(seen["activity"]["state"], "blocked");
    terminal.type_text("printf '\\033]7501;state=clear\\033\\\\'\n");
    server.wait_for_session(|session| session["activity"]["state"].is_null());

    // The shell ends while nobody has it open.
    terminal.type_text("sleep 1; exit\n");
    terminal.read_until(b"exit", false);
    drop(terminal);
    server.wait_for_session(|session| session["active"] == false);
    let ended = server.wait_for_session(|session| !session["ended_at"].is_null());
    assert!(ended["ended_at"].as_str() > ended["created_at"].as_str());
}

#[test]
fn without_recorded_output_there_are_no_alerts_and_it_says_why() {
    let server = WebServer::start_with(
        TempDir::new("ph"),
        None,
        &[("PORTAL_LOGGING_MODE", "disabled")],
    );
    let alerts = server.read_json("GET", "/api/alerts");
    assert_eq!(alerts["available"], false);
    assert!(
        alerts["reason"]
            .as_str()
            .unwrap()
            .contains("keeps no output")
    );
    let server = WebServer::start();
    let alerts = server.read_json("GET", "/api/alerts");
    assert_eq!(
        (&alerts["available"], &alerts["reason"]),
        (&true.into(), &serde_json::Value::Null)
    );
}

#[test]
fn a_terminal_must_say_quickly_and_plainly_what_it_wants() {
    let server = WebServer::start();
    let mut silent = server.connect();
    let opened = Instant::now();

    let mut start = serde_json::json!({
        "session_id": uuid::Uuid::new_v4(),
        "target_host": "127.0.0.1",
        "target_port": 22,
        "target_user": "john",
        "cols": 80,
        "rows": 24,
    });
    for (field, value) in [
        ("target_host", "-oProxyCommand=id"),
        ("target_host", "127.0.0.1,github.com"),
        ("target_host", "*"),
        ("target_host", "host name"),
        ("target_host", "../host"),
        ("target_user", "-l"),
        ("target_user", "john -x"),
        ("target_user", "john;id"),
    ] {
        let good = start[field].take();
        start[field] = value.into();
        let mut terminal = server.connect();
        terminal.send_json(&start);
        let reply = terminal.read_json();
        assert_eq!(reply["type"], "error", "{field} {value}: {reply}");
        let message = reply["message"].as_str().unwrap();
        assert!(message.contains("target"), "{message}");
        start[field] = good;
    }
    // Nothing was asked of these hosts, so nothing was stored either.
    assert!(!server.known_hosts().exists());

    silent.assert_dropped();
    let waited = opened.elapsed();
    assert!(waited > Duration::from_secs(23) && waited < Duration::from_secs(28));
}

#[test]
fn a_user_name_with_a_space_reaches_the_server() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping user name test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut asked = false;
    for (user, shown, some_refuse) in [
        ("John  * Smith", "John  * Smith", false),
        ("CORP\\John  $HOME", "John  $HOME", true),
    ] {
        let mut start = fixture.start_request();
        start["session_id"] = uuid::Uuid::new_v4().to_string().into();
        start["target_user"] = user.into();
        let mut terminal = server.connect();
        terminal.send_json(&start);
        if std::mem::replace(&mut asked, true) {
            assert_eq!(terminal.read_json()["type"], "started");
        } else {
            terminal.accept_host_key();
        }
        // Only one account can sign in to the test server.
        let output = terminal.read_to_end();
        let output = String::from_utf8_lossy(&output);
        let reached = output.contains(&format!("{shown}@127.0.0.1: Permission denied"));
        // Ubuntu's ssh does not take a `$` or a backslash from anybody, and says so.
        let refused = some_refuse && output.contains("remote username contains invalid characters");
        assert!(reached || refused, "{user}: {output}");
    }
}

#[test]
fn the_largest_image_fits_in_one_websocket_frame() {
    use base64::Engine;
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping upload test; required system dependencies are missing");
        return;
    }
    let fixture = SshFixture::start().expect("start local sshd fixture");
    let server = WebServer::start();
    let mut terminal = server.open_terminal(&fixture, false);
    let image = vec![0; 48 * 1024 * 1024];
    // The server reads the whole message and refuses the name, so that this test
    // leaves nothing in the account's home folder.
    terminal.send_json(&serde_json::json!({
        "type": "upload_file",
        "request_id": uuid::Uuid::new_v4(),
        "filename": "../image.png",
        "contents_base64": base64::prelude::BASE64_STANDARD.encode(image),
    }));
    let reply = terminal.read_json();
    assert_eq!(reply["type"], "upload_file_result", "{reply}");
    assert!(reply["error"].as_str().unwrap().contains("filename"));
    terminal.assert_answers_ping();
}

#[test]
fn a_key_goes_onto_a_host_over_the_open_connection_and_signs_in_there() {
    if missing_any(&WEB_TERMINAL_TOOLS) {
        eprintln!("skipping key test; required system dependencies are missing");
        return;
    }
    let mut fixture = SshFixture::start().expect("start local sshd fixture");
    let home = fixture.move_home();
    let keys = home.join(".ssh/authorized_keys");
    let server = WebServer::start();
    let mut terminal = server.open_terminal(&fixture, false);
    // Never the home folder of whoever runs this test.
    terminal.type_text("printf 'HOME%s;' \"=$HOME\"\n");
    terminal.read_until(format!("HOME={};", home.display()).as_bytes(), false);
    assert!(!home.join(".ssh").exists());

    let new_key = fixture.root.path.join("new key");
    generate_key("ed25519", &new_key);
    let public_key = fs::read_to_string(new_key.with_extension("pub")).unwrap();
    let install = |terminal: &mut WebTerminal, public_key: &str| {
        let request_id = uuid::Uuid::new_v4().to_string();
        terminal.send_json(&serde_json::json!({
            "type": "install_key", "request_id": request_id, "public_key": public_key,
        }));
        let reply = terminal.read_json();
        assert_eq!(reply["type"], "install_key_result", "{reply}");
        assert_eq!(reply["request_id"], request_id);
        reply["error"].as_str().unwrap_or_default().to_string()
    };
    for hostile in [
        public_key.clone(),
        format!("command=\"id\" {}", public_key.trim()),
        format!("{} x\nssh-ed25519 AAAA", public_key.trim()),
    ] {
        let error = install(&mut terminal, &hostile);
        assert!(error.contains("not a public key"), "{hostile}: {error}");
    }
    assert!(!home.join(".ssh").exists());

    let before = fixture.sign_ins();
    for _ in 0..2 {
        assert_eq!(install(&mut terminal, public_key.trim()), "");
        assert_eq!(fs::read_to_string(&keys).unwrap(), public_key);
    }
    assert_eq!(fixture.sign_ins(), before, "it signed in again");
    terminal.assert_answers_ping();

    // A session that runs opens by its ID, whatever address a client gives. The audit log
    // names the host that got the key.
    let mut start = fixture.start_request();
    start["session_id"] = server.sessions()[0]["session_id"].clone();
    let real = (start["target_port"].clone(), start["target_user"].clone());
    start["target_host"] = "other.example".into();
    start["target_port"] = 2222.into();
    start["target_user"] = "nobody".into();
    let mut other = server.connect();
    other.send_json(&start);
    assert_eq!(other.read_json()["type"], "started");
    assert_eq!(install(&mut other, public_key.trim()), "");
    let db = rusqlite::Connection::open(server.root.path.join("data/portal.db")).unwrap();
    let last =
        "SELECT detail FROM audit_events WHERE event = 'key_install' ORDER BY id DESC LIMIT 1";
    let logged: String = db.query_row(last, [], |row| row.get(0)).unwrap();
    let logged: serde_json::Value = serde_json::from_str(&logged).unwrap();
    assert_eq!(logged["target_host"], "127.0.0.1");
    assert_eq!(
        (&logged["target_port"], &logged["target_user"]),
        (&real.0, &real.1)
    );
    drop(other);

    // Only the new key is left, and it opens a session.
    fs::remove_file(fixture.root.path.join("authorized_keys")).unwrap();
    let mut start = fixture.start_request();
    start["private_key"] = fs::read_to_string(&new_key).unwrap().into();
    let mut with_key = server.connect();
    with_key.send_json(&start);
    assert_eq!(with_key.read_json()["type"], "started");
    with_key.wait_for_shell(false);
    assert_eq!(fixture.sign_ins(), before + 1);

    // A host that takes one command per connection, which the terminal is.
    fixture.configure("MaxSessions 1");
    start["session_id"] = uuid::Uuid::new_v4().to_string().into();
    let mut alone = server.connect();
    alone.send_json(&start);
    assert_eq!(alone.read_json()["type"], "started");
    alone.wait_for_shell(false);
    let before = fixture.sign_ins();
    let error = install(&mut alone, public_key.trim());
    assert!(error.contains("does not take another command"), "{error}");
    assert_eq!(fixture.sign_ins(), before, "it knocked on the door");
    // An image that somebody pastes signs in for itself, with the key that the browser sent. Its
    // file is there while that lasts and no longer.
    let keys = server.root.path.join("run/web-identities");
    let no_keys = || fs::read_dir(&keys).unwrap().next().is_none();
    wait_until("the key goes once the host has accepted it", no_keys);
    alone.send_json(&serde_json::json!({
        "type": "upload_file",
        "request_id": uuid::Uuid::new_v4(),
        "filename": "pasted.png",
        "contents_base64": "cG5n",
    }));
    let reply = alone.read_json();
    let path = Path::new(reply["path"].as_str().unwrap_or_else(|| panic!("{reply}")));
    assert!(path.starts_with(&home), "{reply}");
    assert_eq!(fs::read(path).unwrap(), b"png");
    assert_eq!(fixture.sign_ins(), before + 1);
    assert!(no_keys(), "a key is left");
    alone.assert_answers_ping();
}

fn wait_until(what: &str, mut happens: impl FnMut() -> bool) {
    let start = Instant::now();
    while !happens() {
        assert!(start.elapsed() < Duration::from_secs(20), "never: {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

/// The server with two browsers that are signed in.
struct WebServer {
    root: TempDir,
    server: Child,
    port: u16,
    /// Has to end its terminals before the folder goes, so it is not a variable of its own.
    keeper: Option<keeper::Keeper>,
}

impl WebServer {
    /// The cookie and the key of a browser.
    const BROWSER: (&str, &str) = ("test-browser-session", "test-browser-key");
    const OTHER: (&str, &str) = ("test-other-session", "test-other-key");

    fn start() -> Self {
        Self::start_with(TempDir::new("ph"), None, &[])
    }

    fn start_with(
        root: TempDir,
        keeper: Option<keeper::Keeper>,
        settings: &[(&str, &str)],
    ) -> Self {
        let (server, port) = Self::spawn(&root.path, settings);
        let server = Self {
            root,
            server,
            port,
            keeper,
        };
        server.sign_in();
        server
    }

    fn spawn(root: &Path, settings: &[(&str, &str)]) -> (Child, u16) {
        common::start_web(|| {
            let mut command = Command::new(portal());
            command
                .arg("--state-dir")
                .arg(root.join("data"))
                .env("PORTAL_RUN_DIR", root.join("run"))
                .envs(settings.iter().copied())
                .stdin(Stdio::null())
                .stdout(Stdio::null());
            command
        })
    }

    fn hash(secret: &str) -> String {
        use sha2::Digest;
        sha2::Sha256::digest(secret)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn sign_in(&self) {
        let db = rusqlite::Connection::open(self.root.path.join("data/portal.db")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db.execute(
            "INSERT INTO users (id, username, created_at) VALUES ('owner-id', 'owner', '')",
            [],
        )
        .unwrap();
        for (token, key) in [Self::BROWSER, Self::OTHER] {
            db.execute(
                "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
                 VALUES (?1, ?2, 'owner-id', '', '', '2999-01-01T00:00:00Z', '')",
                [Self::hash(token), Self::hash(key)],
            )
            .unwrap();
        }
    }

    fn known_hosts(&self) -> PathBuf {
        self.root.path.join("data/ssh/known_hosts")
    }

    /// What was recorded of a session.
    fn log(&self, session_id: &serde_json::Value) -> Vec<u8> {
        let name = format!("data/logs/{}.typescript", session_id.as_str().unwrap());
        fs::read(self.root.path.join(name)).unwrap()
    }

    /// How many terminals the server holds.
    fn open_ptys(&self) -> usize {
        let files = fs::read_dir(format!("/proc/{}/fd", self.server.id())).unwrap();
        files
            .filter_map(|file| fs::read_link(file.ok()?.path()).ok())
            .filter(|target| target.ends_with("ptmx"))
            .count()
    }

    fn wait_until_no_pty_is_open(&self) {
        let start = Instant::now();
        while self.open_ptys() > 0 {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// What a browser adds to requests by itself.
    fn browser(&self, token: &str) -> [(&'static str, String); 2] {
        let origin = format!("http://portal.localhost:{}", self.port);
        let cookie = format!("portal_web={token}");
        [("cookie", cookie), ("origin", origin)]
    }

    /// A request of the browser; the reply is still to be read.
    fn request(&self, method: &str, path: &str) -> TcpStream {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\n");
        for (name, value) in self.browser(Self::BROWSER.0) {
            request += &format!("{name}: {value}\r\n");
        }
        request += &format!(
            "X-Portal-Key: {}\r\nConnection: close\r\n\r\n",
            Self::BROWSER.1
        );
        stream.write_all(request.as_bytes()).unwrap();
        stream
    }

    fn read_json(&self, method: &str, path: &str) -> serde_json::Value {
        let mut reply = String::new();
        self.request(method, path)
            .read_to_string(&mut reply)
            .unwrap();
        let (_, body) = reply.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(body).unwrap()
    }

    fn sessions(&self) -> Vec<serde_json::Value> {
        let list = self.read_json("GET", "/api/sessions")["sessions"].take();
        serde_json::from_value(list).unwrap()
    }

    /// The only session, once it is like that.
    fn wait_for_session(&self, is_so: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
        let start = Instant::now();
        loop {
            let session = self.sessions().remove(0);
            if is_so(&session) {
                return session;
            }
            assert!(start.elapsed() < Duration::from_secs(15), "{session:#}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// A terminal socket of the browser.
    fn connect(&self) -> WebTerminal {
        self.connect_as(Self::BROWSER)
    }

    fn connect_as(&self, (token, key): (&str, &str)) -> WebTerminal {
        let [cookie, origin] = self.browser(token);
        let headers = [
            cookie,
            origin,
            ("sec-websocket-protocol", format!("portal, {key}")),
        ];
        use tungstenite::client::IntoClientRequest;
        let mut request = format!("ws://127.0.0.1:{}/api/sessions/terminal", self.port)
            .into_client_request()
            .unwrap();
        for (name, value) in headers {
            request.headers_mut().insert(name, value.parse().unwrap());
        }
        use tungstenite::{Error, HandshakeError};
        for _ in 0..5 {
            let stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            match tungstenite::client(request.clone(), stream) {
                Ok((socket, _)) => return WebTerminal { socket },
                // A signal arrived while it waited for the answer.
                Err(HandshakeError::Failure(Error::Io(error)))
                    if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => panic!("open terminal socket: {error}"),
            }
        }
        panic!("signals kept interrupting the terminal socket");
    }

    fn open_terminal(&self, fixture: &SshFixture, flow_control: bool) -> WebTerminal {
        let mut terminal = self.connect();
        let mut start = fixture.start_request();
        if flow_control {
            start["flow_control"] = true.into();
        }
        terminal.send_json(&start);
        terminal.accept_host_key();
        terminal.wait_for_shell(flow_control);
        terminal
    }
}

impl Drop for WebServer {
    fn drop(&mut self) {
        // SIGTERM, so that the server also ends its detached sessions.
        unsafe { libc::kill(self.server.id() as i32, libc::SIGTERM) };
        let start = Instant::now();
        while self.server.try_wait().is_ok_and(|status| status.is_none()) {
            if start.elapsed() > Duration::from_secs(10) {
                let _ = self.server.kill();
                let _ = self.server.wait();
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        self.keeper = None;
    }
}

struct WebTerminal {
    socket: tungstenite::WebSocket<TcpStream>,
}

impl WebTerminal {
    /// The next message, or `None` when nothing arrives for a second.
    fn next(&mut self) -> Option<tungstenite::Message> {
        match self.socket.read() {
            Ok(message) => Some(message),
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                None
            }
            Err(error) => panic!("terminal socket failed: {error}"),
        }
    }

    /// Accept the key of a host that is new to the server.
    fn accept_host_key(&mut self) {
        assert_eq!(self.read_json()["type"], "host_key_verification");
        self.accept_question();
    }

    fn accept_question(&mut self) {
        self.send_json(&serde_json::json!({"type": "host_key_response", "accepted": true}));
        let reply = self.read_json();
        assert_eq!(reply["type"], "started", "{reply}");
    }

    /// `started` does not tell yet that ssh got in.
    fn wait_for_shell(&mut self, acknowledge: bool) {
        // The account's own shell may be anything.
        self.type_text("exec sh -c \"printf 'RE%s' ADY; exec sh\"\n");
        self.read_until(b"READY", acknowledge);
    }

    /// The server cuts the connection without a word, as when it stops. A Close message
    /// would tell clients that the remote shell has ended.
    fn assert_dropped(&mut self) {
        use tungstenite::{Error, Message, error::ProtocolError};
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(30) {
            match self.socket.read() {
                Ok(Message::Close(_)) | Err(Error::ConnectionClosed) => {
                    panic!("the server closed the socket as if the session had ended")
                }
                Ok(message) => assert!(message.is_binary(), "{message}"),
                Err(Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)) => return,
                Err(Error::Io(error)) => match error.kind() {
                    std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::TimedOut
                    // A signal arrived while it waited; that says nothing about the socket.
                    | std::io::ErrorKind::Interrupted => {}
                    std::io::ErrorKind::ConnectionReset => return,
                    _ => panic!("terminal socket failed: {error}"),
                },
                Err(error) => panic!("terminal socket failed: {error}"),
            }
        }
        panic!("the socket is still open");
    }

    fn send_json(&mut self, message: &serde_json::Value) {
        let text = tungstenite::Message::Text(message.to_string());
        self.socket.send(text).unwrap();
    }

    fn read_json(&mut self) -> serde_json::Value {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(15) {
            if let Some(tungstenite::Message::Text(text)) = self.next() {
                return serde_json::from_str(&text).unwrap();
            }
        }
        panic!("no control message arrived");
    }

    fn type_text(&mut self, text: &str) {
        let input = tungstenite::Message::Binary(text.as_bytes().to_vec());
        self.socket.send(input).unwrap();
    }

    fn acknowledge(&mut self, bytes: usize) {
        self.send_json(&serde_json::json!({"type": "ack", "bytes": bytes}));
    }

    fn read_until(&mut self, needle: &[u8], acknowledge: bool) -> Vec<u8> {
        let mut output = Vec::new();
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            if let Some(tungstenite::Message::Binary(bytes)) = self.next() {
                if acknowledge {
                    self.acknowledge(bytes.len());
                }
                let searched = output.len().saturating_sub(needle.len());
                output.extend(bytes);
                if count_occurrences(&output[searched..], needle) > 0 {
                    return output;
                }
            }
        }
        panic!(
            "{:?} did not arrive; the last of {} bytes: {}",
            String::from_utf8_lossy(needle),
            output.len(),
            String::from_utf8_lossy(&output[output.len().saturating_sub(500)..])
        );
    }

    /// How much arrives until nothing does any more.
    fn read_until_quiet(&mut self) -> usize {
        let mut received = 0;
        while let Some(message) = self.next() {
            received += message.into_data().len();
            assert!(received < 8 * FLOW_WINDOW, "the output never stops");
        }
        received
    }

    fn assert_answers_ping(&mut self) {
        self.socket
            .send(tungstenite::Message::Ping(b"alive".to_vec()))
            .unwrap();
        // Page scripts can only send this one.
        self.send_json(&serde_json::json!({"type": "ping"}));
        let (mut frame, mut message) = (false, false);
        for _ in 0..5 {
            match self.next() {
                Some(tungstenite::Message::Pong(data)) => frame = data == b"alive",
                Some(tungstenite::Message::Text(text)) => message = text == r#"{"type":"pong"}"#,
                _ => {}
            }
            if frame && message {
                return;
            }
        }
        panic!("the server stopped reading the socket");
    }

    /// Everything until the server says that the session is closed, unacknowledged.
    fn read_to_end(&mut self) -> Vec<u8> {
        let mut output = Vec::new();
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            match self.next() {
                Some(tungstenite::Message::Binary(bytes)) => output.extend(bytes),
                Some(tungstenite::Message::Text(text)) => {
                    let message: serde_json::Value = serde_json::from_str(&text).unwrap();
                    assert_eq!(message["type"], "closed", "{message}");
                    return output;
                }
                _ => {}
            }
        }
        panic!("the session did not close; {} bytes arrived", output.len());
    }
}

struct AttachProcess {
    child: Box<dyn portable_pty::Child + Send + Sync>,
    child_killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    stdin: Box<dyn Write + Send>,
    reader: OutputReader,
}

fn spawn_attach(
    fixture: &SshFixture,
    state_dir: &Path,
    home_dir: &Path,
    session_id: &str,
) -> AttachProcess {
    spawn_attach_with_replay(fixture, state_dir, home_dir, session_id, None)
}

fn spawn_attach_with_replay(
    fixture: &SshFixture,
    state_dir: &Path,
    home_dir: &Path,
    session_id: &str,
    replay_bytes: Option<u64>,
) -> AttachProcess {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("open attach pty");
    let mut argv = vec![
        portal().into(),
        "--state-dir".into(),
        state_dir.as_os_str().to_os_string(),
        "--max-log-bytes".into(),
        "1048576".into(),
        "attach".into(),
        "--session-id".into(),
        session_id.into(),
        "--target-host".into(),
        "127.0.0.1".into(),
        "--target-port".into(),
        fixture.port.to_string().into(),
        "--target-user".into(),
        fixture.user.clone().into(),
        "--cols".into(),
        "80".into(),
        "--rows".into(),
        "24".into(),
    ];
    if let Some(replay_bytes) = replay_bytes {
        argv.push("--replay-bytes".into());
        argv.push(replay_bytes.to_string().into());
    }
    let mut command = CommandBuilder::from_argv(argv);
    command.env("HOME", home_dir);
    command.env("SSH_AUTH_SOCK", &fixture.agent_sock);
    command.env("TERM", "xterm-256color");

    let child = pair
        .slave
        .spawn_command(command)
        .expect("spawn portal attach");
    let child_killer = child.clone_killer();
    let stdout = pair.master.try_clone_reader().expect("clone pty reader");
    let stdin = pair.master.take_writer().expect("take pty writer");
    let reader = OutputReader::new(stdout);
    AttachProcess {
        child,
        child_killer,
        stdin,
        reader,
    }
}

fn list_active_sessions(state_dir: &Path) -> usize {
    let output = Command::new(portal())
        .arg("--state-dir")
        .arg(state_dir)
        .arg("list")
        .arg("--active")
        .arg("--format")
        .arg("v1")
        .output()
        .expect("list sessions");
    assert!(
        output.status.success(),
        "list failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    json["sessions"].as_array().unwrap().len()
}

struct OutputReader {
    rx: mpsc::Receiver<Vec<u8>>,
    buffer: Vec<u8>,
}

impl OutputReader {
    fn new(mut stdout: Box<dyn Read + Send>) -> Self {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Self {
            rx,
            buffer: Vec::new(),
        }
    }

    fn wait_for(&mut self, needle: &[u8], timeout: Duration) {
        self.wait_for_occurrences(needle, 1, timeout);
    }

    fn wait_for_occurrences(&mut self, needle: &[u8], count: usize, timeout: Duration) {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if count_occurrences(&self.buffer, needle) >= count {
                return;
            }
            if let Ok(bytes) = self.rx.recv_timeout(Duration::from_millis(100)) {
                self.buffer.extend(bytes);
            }
        }
        panic!(
            "timed out waiting for {} occurrences of {:?}; output was:\n{}",
            count,
            String::from_utf8_lossy(needle),
            String::from_utf8_lossy(&self.buffer)
        );
    }

    fn assert_not_seen(&mut self, needle: &[u8], duration: Duration) {
        let start = Instant::now();
        while start.elapsed() < duration {
            if let Ok(bytes) = self.rx.recv_timeout(Duration::from_millis(50)) {
                self.buffer.extend(bytes);
            }
            assert!(
                !self
                    .buffer
                    .windows(needle.len())
                    .any(|window| window == needle),
                "unexpected replay of {:?}; output was:\n{}",
                String::from_utf8_lossy(needle),
                String::from_utf8_lossy(&self.buffer)
            );
        }
    }
}

fn count_occurrences(haystack: &[u8], needle: &[u8]) -> usize {
    haystack
        .windows(needle.len())
        .filter(|window| *window == needle)
        .count()
}

fn wait_for_attach_exit(mut attach: AttachProcess, timeout: Duration) {
    drop(attach.stdin);
    let mut child_killer = attach.child_killer;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(attach.child.wait());
    });

    if rx.recv_timeout(timeout).is_ok() {
        return;
    }

    let _ = child_killer.kill();
    panic!("child did not exit within {timeout:?}");
}

struct SshFixture {
    root: TempDir,
    child: Child,
    user: String,
    port: u16,
    client_key: PathBuf,
    sshd_log: PathBuf,
    agent_sock: PathBuf,
    agent_pid: u32,
}

impl SshFixture {
    fn start() -> std::io::Result<Self> {
        Self::start_with(&["ed25519"])
    }

    fn start_with(host_keys: &[&str]) -> std::io::Result<Self> {
        let root = TempDir::new("portal-sshd");
        let client_key = root.path.join("client_ed25519");
        let authorized_keys = root.path.join("authorized_keys");
        generate_key("ed25519", &client_key);
        for name in host_keys {
            generate_key(name, &root.path.join(format!("host_{name}")));
        }
        fs::copy(client_key.with_extension("pub"), &authorized_keys)?;
        let agent_sock = root.path.join("ssh-agent.sock");
        let agent_pid = start_agent(&agent_sock);
        run_success(
            Command::new(command_path("ssh-add"))
                .env("SSH_AUTH_SOCK", &agent_sock)
                .arg(&client_key),
        );

        let port = common::free_port();
        let user = std::env::var("USER").unwrap_or_else(|_| "runner".to_string());
        fs::write(
            root.path.join("sshd_config"),
            format!(
                r#"
Port {port}
ListenAddress 127.0.0.1
PidFile {pid}
AuthorizedKeysFile {authorized_keys}
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PubkeyAuthentication yes
StrictModes no
AllowUsers {user}
SetEnv XDG_CACHE_HOME={cache}
LogLevel ERROR
"#,
                port = port,
                cache = root.path.join("cache").display(),
                pid = root.path.join("sshd.pid").display(),
                authorized_keys = authorized_keys.display(),
                user = user
            ),
        )?;

        let sshd_log = root.path.join("sshd.log");
        let child = spawn_sshd(&root.path, host_keys)?;

        let fixture = Self {
            root,
            child,
            user,
            port,
            client_key,
            sshd_log,
            agent_sock,
            agent_pid,
        };
        fixture.wait_until_ready();
        Ok(fixture)
    }

    /// What a client asks the server for to open a new session on this server.
    fn start_request(&self) -> serde_json::Value {
        serde_json::json!({
            "session_id": uuid::Uuid::new_v4(),
            "target_host": "127.0.0.1",
            "target_port": self.port,
            "target_user": self.user,
            "cols": 80,
            "rows": 24,
            "private_key": fs::read_to_string(&self.client_key).unwrap(),
        })
    }

    /// Give the account another home folder, with a file of keys that counts too.
    fn move_home(&mut self) -> PathBuf {
        let home = self.root.path.join("home");
        fs::create_dir(&home).unwrap();
        // sshd takes the first value it finds.
        let config = self.root.path.join("sshd_config");
        let old = fs::read_to_string(&config).unwrap();
        let place = home.join(".ssh/authorized_keys");
        let both = |line: &str| match line.strip_prefix("AuthorizedKeysFile ") {
            Some(file) => format!("AuthorizedKeysFile {file} {}\n", place.display()),
            None => format!("{line}\n"),
        };
        fs::write(&config, old.lines().map(both).collect::<String>()).unwrap();
        self.configure(&format!("LogLevel INFO\nSetEnv HOME={}", home.display()));
        home
    }

    /// Set something of the server and start it again. What it is already doing goes on.
    fn configure(&mut self, settings: &str) {
        let config = self.root.path.join("sshd_config");
        let old = fs::read_to_string(&config).unwrap();
        fs::write(&config, format!("{settings}\n{old}")).unwrap();
        self.stop_listening();
        self.sshd_log = self.root.path.join("sshd.log");
        self.child = spawn_sshd(&self.root.path, &["ed25519"]).unwrap();
        self.wait_until_listening();
    }

    /// How often somebody has signed in since the last start.
    fn sign_ins(&self) -> usize {
        let log = fs::read(&self.sshd_log).unwrap();
        count_occurrences(&log, b"Accepted publickey")
    }

    fn wait_until_listening(&self) {
        let start = Instant::now();
        while TcpStream::connect(("127.0.0.1", self.port)).is_err() {
            assert!(start.elapsed() < Duration::from_secs(10), "no sshd");
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Stop the server but not the connections it already has.
    fn stop_listening(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
    }

    fn serve_host_keys(&mut self, names: &[&str]) {
        self.stop_listening();
        self.child = spawn_sshd(&self.root.path, names).unwrap();
        self.wait_until_ready();
    }

    fn host_key(&self, name: &str) -> PathBuf {
        self.root.path.join(format!("host_{name}"))
    }

    fn replace_host_key(&self, name: &str) {
        fs::remove_file(self.host_key(name)).unwrap();
        generate_key(name, &self.host_key(name));
    }

    fn fingerprint(&self, name: &str) -> String {
        let output = Command::new(command_path("ssh-keygen"))
            .arg("-lf")
            .arg(self.host_key(name))
            .output()
            .unwrap();
        let line = String::from_utf8(output.stdout).unwrap();
        line.split(' ').nth(1).unwrap().to_string()
    }

    fn known_hosts_lines(&self, names: &[&str]) -> String {
        let line = |name: &&str| {
            let key = fs::read_to_string(self.host_key(name).with_extension("pub")).unwrap();
            format!("[127.0.0.1]:{} {key}", self.port)
        };
        names.iter().map(line).collect()
    }

    fn wait_until_ready(&self) {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(10) {
            let status = Command::new(command_path("ssh"))
                .arg("-i")
                .arg(&self.client_key)
                .arg("-p")
                .arg(self.port.to_string())
                .arg("-o")
                .arg("BatchMode=yes")
                .arg("-o")
                .arg("StrictHostKeyChecking=no")
                .arg("-o")
                .arg("UserKnownHostsFile=/dev/null")
                .arg(format!("{}@127.0.0.1", self.user))
                .arg("true")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            if status.is_ok_and(|status| status.success()) {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let sshd_status = if self.child.id() == 0 {
            "unknown".to_string()
        } else {
            format!("pid {}", self.child.id())
        };
        panic!(
            "sshd fixture did not become ready on port {} ({}); root: {}; sshd log:\n{}",
            self.port,
            sshd_status,
            self.root.path.display(),
            fs::read_to_string(&self.sshd_log)
                .unwrap_or_else(|error| format!("failed to read sshd log: {error}"))
        );
    }
}

impl Drop for SshFixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = Command::new("kill")
            .arg(self.agent_pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn spawn_sshd(root: &Path, host_keys: &[&str]) -> std::io::Result<Child> {
    let mut command = Command::new(command_path("sshd"));
    command.arg("-De").arg("-f").arg(root.join("sshd_config"));
    for name in host_keys {
        command.arg("-h").arg(root.join(format!("host_{name}")));
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(fs::File::create(root.join("sshd.log"))?)
        .spawn()
}

fn generate_key(key_type: &str, path: &Path) {
    run_success(
        Command::new(command_path("ssh-keygen"))
            .args(["-q", "-N", "", "-t", key_type, "-f"])
            .arg(path),
    );
}

fn run_success(command: &mut Command) {
    let status = command.status().expect("run command");
    assert!(status.success(), "command failed: {command:?}");
}

fn missing_any(names: &[&str]) -> bool {
    names.iter().any(|name| {
        Command::new("sh")
            .arg("-c")
            .arg(format!("command -v {name}"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_or(true, |status| !status.success())
    })
}

fn command_path(name: &str) -> PathBuf {
    let output = Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {name}"))
        .output()
        .unwrap_or_else(|error| panic!("failed to resolve {name}: {error}"));
    assert!(
        output.status.success(),
        "failed to resolve {}: {}",
        name,
        String::from_utf8_lossy(&output.stderr)
    );
    PathBuf::from(String::from_utf8_lossy(&output.stdout).trim())
}

fn start_agent(socket_path: &Path) -> u32 {
    let output = Command::new(command_path("ssh-agent"))
        .arg("-a")
        .arg(socket_path)
        .arg("-s")
        .output()
        .expect("start ssh-agent");
    assert!(
        output.status.success(),
        "ssh-agent failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    parse_agent_pid(&String::from_utf8_lossy(&output.stdout))
}

fn parse_agent_pid(output: &str) -> u32 {
    output
        .split(';')
        .find_map(|part| {
            part.trim()
                .strip_prefix("SSH_AGENT_PID=")
                .and_then(|pid| pid.parse().ok())
        })
        .expect("ssh-agent did not print SSH_AGENT_PID")
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path =
            std::path::PathBuf::from("/tmp").join(format!("{}-{}", prefix, uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(unix)]
fn set_private_key_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path).unwrap().permissions();
    permissions.set_mode(0o600);
    fs::set_permissions(path, permissions).unwrap();
}

#[cfg(not(unix))]
fn set_private_key_permissions(_path: &Path) {}
