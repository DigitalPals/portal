use std::fs;
use std::io::{BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

mod common;

struct Fixture {
    root: PathBuf,
    server: Option<Child>,
}

impl Fixture {
    fn new() -> Self {
        let root = std::path::PathBuf::from("/tmp").join(format!("ph-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self { root, server: None }
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_portal"));
        cmd.arg("--state-dir")
            .arg(self.root.join("data"))
            .env("PORTAL_RUN_DIR", self.root.join("run"))
            .env("PORTAL_REQUIRE_BOOTSTRAP", "true")
            .env("PORTAL_NETWORK_MODE", "sidecar")
            .env_remove("SSH_ORIGINAL_COMMAND")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd
    }

    fn owner_setup(&self, args: &[&str]) -> Output {
        self.command()
            .arg("owner-setup")
            .arg("--json")
            .args(args)
            .output()
            .unwrap()
    }

    fn status(&self) -> Value {
        response(
            self.command()
                .args(["bootstrap-status", "--json"])
                .output()
                .unwrap(),
        )
    }

    fn db(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.root.join("data/portal.db")).unwrap()
    }

    /// An owner who already finished passkey setup. The passkey content is
    /// opaque to these runtime tests; ceremonies are covered by unit tests.
    fn seed_owner(&self) {
        response(self.owner_setup(&["--username", "owner"]));
        let db = self.db();
        db.execute(
            "INSERT INTO users (id, username, created_at) VALUES ('owner-id', 'owner', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO passkeys (id, user_id, passkey, created_at) VALUES ('passkey-id', 'owner-id', '{}', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        db.execute("DELETE FROM owner_setup_tokens", []).unwrap();
    }

    fn start_web(&mut self) -> u16 {
        let (server, port) = common::start_web(|| self.command());
        self.server = Some(server);
        port
    }

    fn stop_web(&mut self) {
        let mut server = self.server.take().unwrap();
        assert_eq!(unsafe { libc::kill(server.id() as i32, libc::SIGTERM) }, 0);
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(status) = server.try_wait().unwrap() {
                assert!(status.success(), "server did not shut down cleanly");
                return;
            }
            if Instant::now() >= deadline {
                let _ = server.kill();
                let _ = server.wait();
                panic!("graceful shutdown exceeded its bound");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(server) = &mut self.server {
            let _ = server.kill();
            let _ = server.wait();
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn response(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn token_hash(token: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(token.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn owner_setup_links_are_local_single_and_stored_only_as_hashes() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.status(),
        json!({"owner_exists":false, "owner_ready":false})
    );
    assert!(
        !fixture.root.join("data").exists(),
        "status should not create state"
    );
    // A new owner needs a name; other modes need an existing owner.
    assert!(!fixture.owner_setup(&[]).status.success());
    assert!(!fixture.owner_setup(&["--mode", "add"]).status.success());
    assert!(!fixture.owner_setup(&["--mode", "reset"]).status.success());
    assert!(
        !fixture
            .owner_setup(&["--username", "bad name!"])
            .status
            .success()
    );

    let first = response(fixture.owner_setup(&["--username", "owner"]));
    assert_eq!(first["username"], "owner");
    assert_eq!(first["mode"], "setup");
    assert!(
        first["setup_url"].is_null(),
        "no HTTPS address is known yet"
    );
    let token = first["token"].as_str().unwrap();
    assert_eq!(token.len(), 43);
    // The link only authorizes creating the owner; it does not create one.
    assert_eq!(
        fixture.status(),
        json!({"owner_exists":false, "owner_ready":false})
    );
    let second = response(
        fixture
            .command()
            .args(["owner-setup", "--json", "--username", "owner"])
            .env("PORTAL_PUBLIC_URL", "https://portal.example.ts.net/")
            .output()
            .unwrap(),
    );
    let second_token = second["token"].as_str().unwrap();
    assert_eq!(
        second["setup_url"],
        format!("https://portal.example.ts.net/setup#token={second_token}")
    );
    let stored: Vec<String> = fixture
        .db()
        .prepare("SELECT token_hash FROM owner_setup_tokens")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(stored, vec![token_hash(second_token)]);

    let denied = fixture
        .command()
        .args(["owner-setup", "--json", "--username", "owner"])
        .env("SSH_ORIGINAL_COMMAND", "anything")
        .output()
        .unwrap();
    assert!(!denied.status.success());
    assert!(String::from_utf8_lossy(&denied.stderr).contains("local service administrator"));
    assert!(denied.stdout.is_empty());
    assert_eq!(
        fs::metadata(fixture.root.join("data"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
}

#[test]
fn concurrent_setup_links_leave_exactly_one_valid_link() {
    let fixture = Fixture::new();
    response(fixture.owner_setup(&["--username", "owner"]));
    let attempts: Vec<_> = (0..6)
        .map(|i| {
            fixture
                .command()
                .args(["owner-setup", "--json", "--username", &format!("owner-{i}")])
                .spawn()
                .unwrap()
        })
        .collect();
    let tokens: Vec<String> = attempts
        .into_iter()
        .map(|child| {
            response(child.wait_with_output().unwrap())["token"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    let stored: String = fixture
        .db()
        .query_row("SELECT token_hash FROM owner_setup_tokens", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        tokens
            .iter()
            .filter(|token| token_hash(token) == stored)
            .count(),
        1
    );
}

#[test]
fn web_never_creates_an_owner_and_sees_cli_changes_without_restart() {
    let mut fixture = Fixture::new();
    let port = fixture.start_web();
    let request = |method: &str, path: &str, body: &str| http(port, method, path, "", body);
    let password =
        json!({"username":"public-owner", "password":"unique-test-password"}).to_string();
    for path in ["/auth/register", "/auth/login"] {
        let reply = request("POST", path, &password);
        assert!(
            reply.starts_with("HTTP/1.1 404") || reply.starts_with("HTTP/1.1 405"),
            "{reply}"
        );
    }
    let guess = json!({"token": "not-a-real-setup-token"}).to_string();
    for path in ["/webauthn/setup/info", "/webauthn/setup/start"] {
        let reply = request("POST", path, &guess);
        assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
    }
    assert!(request("GET", "/", "").contains("Create your passkey."));
    fixture.seed_owner();
    assert_eq!(
        fixture.status(),
        json!({"owner_exists":true, "owner_ready":true})
    );
    let home = request("GET", "/", "");
    if has_web_client(port) {
        assert!(home.contains("<div id=\"root\">"), "{home}");
    } else {
        assert!(home.contains("Portal is running"), "{home}");
        assert!(home.contains("This build has no web client."), "{home}");
    }
    fixture.stop_web();
}

#[test]
fn data_of_portal_hub_moves_along_without_what_only_the_old_apps_used() {
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    let db = fixture.db();
    db.execute_batch(
        r#"
        PRAGMA user_version = 0;
        CREATE TABLE access_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
        INSERT INTO access_tokens VALUES ('hash', 'owner-id', '2999-01-01T00:00:00Z', '');
        CREATE TABLE vault_enrollments (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_name TEXT NOT NULL);
        INSERT INTO vault_enrollments VALUES ('id', 'owner-id', 'Pixel');
        CREATE TABLE profiles (user_id TEXT PRIMARY KEY, revision TEXT NOT NULL, profile TEXT NOT NULL, vault TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO profiles VALUES ('owner-id', 'old',
            '{"hosts": {"hosts": ["stale"], "groups": []}, "settings": {"theme": "nord"}, "snippets": {"snippets": ["kept"]}}',
            '{"keys": ["key"]}', '');
        INSERT INTO sync_services (user_id, service, revision, payload, tombstones, updated_at)
        VALUES ('owner-id', 'hosts', 'new', '{"hosts": ["newer"], "groups": []}', '["gone"]', '');
        "#,
    )
    .unwrap();
    drop(db);
    let data = fixture.root.join("data");
    fs::rename(data.join("portal.db"), data.join("hub.db")).unwrap();

    fixture.start_web();
    assert!(!data.join("hub.db").exists());
    assert_eq!(
        fixture.status(),
        json!({"owner_exists":true, "owner_ready":true})
    );
    let db = fixture.db();
    let tables: String = db
        .query_row(
            "SELECT group_concat(name) FROM sqlite_master WHERE name IN ('access_tokens', 'vault_enrollments', 'profiles')",
            [],
            |row| Ok(row.get::<_, Option<String>>(0)?.unwrap_or_default()),
        )
        .unwrap();
    assert_eq!(tables, "");
    let settings = "SELECT COUNT(*) FROM sync_services WHERE service = 'settings'";
    let settings: i64 = db.query_row(settings, [], |row| row.get(0)).unwrap();
    assert_eq!(settings, 0);
    for (service, revision, payload, tombstones) in [
        (
            "hosts",
            "new",
            r#"{"hosts": ["newer"], "groups": []}"#,
            r#"["gone"]"#,
        ),
        ("snippets", "old", r#"{"snippets": ["kept"]}"#, "[]"),
        ("vault", "old", r#"{"keys": ["key"]}"#, "[]"),
    ] {
        let row: (String, String, String) = db
            .query_row(
                "SELECT revision, payload, tombstones FROM sync_services WHERE service = ?1",
                [service],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        let parse = |text: &str| serde_json::from_str::<Value>(text).unwrap();
        assert_eq!(row.0, revision, "{service}");
        assert_eq!(parse(&row.1), parse(payload), "{service}");
        assert_eq!(parse(&row.2), parse(tombstones), "{service}");
    }
    fixture.stop_web();
}

/// One request on its own connection. `headers` are whole lines with CR LF.
fn http(port: u16, method: &str, path: &str, headers: &str, body: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n{}", body.len(), body).unwrap();
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply).unwrap();
    String::from_utf8_lossy(&reply).into_owned()
}

fn has_web_client(port: u16) -> bool {
    let info = http(port, "GET", "/api/info", "", "");
    let info: Value = serde_json::from_str(info.split_once("\r\n\r\n").unwrap().1).unwrap();
    info["capabilities"]["web_client"].as_bool().unwrap()
}

fn header<'a>(reply: &'a str, name: &str) -> &'a str {
    let head = reply.split_once("\r\n\r\n").unwrap().0;
    head.lines()
        .filter_map(|line| line.split_once(": "))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map_or("", |(_, value)| value)
}

#[test]
fn web_client_pages_and_files_are_served_next_to_the_other_pages() {
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    let port = fixture.start_web();
    let get = |path: &str, headers: &str| http(port, "GET", path, headers, "");
    for path in [
        "/assets/",
        "/assets/missing.js",
        "/assets/../index.html",
        "/index.htm",
        "/hosts",
        "/t",
        "/api/nothing",
        // What only the retired desktop and Android apps used.
        "/admin",
        "/pair/android",
        "/oauth/authorize",
        "/oauth/token",
        "/api/sync",
        "/api/vault/enrollments",
    ] {
        let reply = get(path, "");
        assert!(reply.starts_with("HTTP/1.1 404"), "{path}: {reply}");
    }
    // Pages of the server itself keep their inline scripts, but no site can frame them.
    let page = get("/setup", "");
    assert!(page.contains("Create your passkey."), "{page}");
    for (name, value) in [
        ("content-security-policy", "frame-ancestors 'none'"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
    ] {
        assert_eq!(header(&page, name), value);
    }

    if has_web_client(port) {
        for path in [
            "/",
            "/sessions",
            "/snippets",
            "/vault",
            "/settings",
            "/t/00000000-0000-0000-0000-000000000001",
        ] {
            let page = get(path, "");
            assert!(page.starts_with("HTTP/1.1 200"), "{path}: {page}");
            assert!(page.contains("<div id=\"root\">"), "{path}");
            assert_eq!(header(&page, "content-type"), "text/html; charset=utf-8");
            assert_eq!(header(&page, "cache-control"), "no-cache");
            assert!(header(&page, "content-security-policy").contains("script-src 'self'"));
        }
        let page = get("/", "");
        let length = header(&page, "content-length");
        let head = http(port, "HEAD", "/", "", "");
        assert!(head.starts_with("HTTP/1.1 200") && head.ends_with("\r\n\r\n"));
        assert_eq!(header(&head, "content-length"), length);
        let known = format!("If-None-Match: {}\r\n", header(&page, "etag"));
        assert!(get("/", &known).starts_with("HTTP/1.1 304"));
        let packed = get("/", "Accept-Encoding: gzip, deflate, br\r\n");
        assert_eq!(header(&packed, "content-encoding"), "br");
        assert_ne!(header(&packed, "etag"), header(&page, "etag"));

        let script = page
            .split('"')
            .find(|part| part.starts_with("/assets/") && part.ends_with(".js"))
            .expect("the page loads a script");
        let script = get(script, "");
        assert!(script.starts_with("HTTP/1.1 200"));
        assert_eq!(
            header(&script, "content-type"),
            "text/javascript; charset=utf-8"
        );
        assert!(header(&script, "cache-control").contains("immutable"));
        let manifest = get("/manifest.webmanifest", "");
        assert_eq!(
            header(&manifest, "content-type"),
            "application/manifest+json"
        );
    }
    fixture.stop_web();
}

#[test]
fn a_session_cookie_opens_the_api_and_terminal_only_from_the_servers_own_origin() {
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    let expires = chrono::Utc::now() + chrono::Duration::days(1);
    fixture
        .db()
        .execute(
            "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
             VALUES (?1, ?2, 'owner-id', ?3, ?3, ?4, '')",
            [
                token_hash("browser"),
                token_hash("page"),
                chrono::Utc::now().to_rfc3339(),
                expires.to_rfc3339(),
            ],
        )
        .unwrap();
    let port = fixture.start_web();
    let cookie = "Cookie: theme=dark; portal_web=browser\r\n";
    let key = "X-Portal-Key: page\r\n";
    let both = format!("{cookie}{key}");
    let ours = format!("Origin: http://portal.localhost:{port}\r\n");
    let theirs = "Origin: http://evil.localhost\r\n";
    // The WebSocket upgrade is a GET that browsers allow from any site.
    let upgrade = "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    for (headers, status) in [
        (format!("{both}{ours}"), 200),
        (format!("{both}Sec-Fetch-Site: same-origin\r\n"), 200),
        (format!("{both}{theirs}"), 403),
        (both.clone(), 403),
        (ours.clone(), 401),
        (format!("{key}{ours}"), 401),
        // The cookie alone is worth nothing.
        (format!("{cookie}{ours}"), 401),
        (format!("{cookie}X-Portal-Key: browser\r\n{ours}"), 401),
        (format!("Cookie: portal_web=other\r\n{key}{ours}"), 401),
        // Portal gives out no tokens, so none of them opens anything.
        (format!("Authorization: Bearer browser\r\n{ours}"), 401),
        (format!("Authorization: Bearer page\r\n{ours}"), 401),
    ] {
        for path in ["/api/me", "/api/sessions", "/api/sync/v2"] {
            let reply = http(port, "GET", path, &headers, "");
            assert!(
                reply.starts_with(&format!("HTTP/1.1 {status}")),
                "{path} {headers}: {reply}"
            );
        }
        let handshake = headers.clone() + upgrade;
        let reply = websocket_handshake(port, &handshake);
        let status = if status == 200 { 101 } else { status };
        assert!(
            reply.starts_with(&format!("HTTP/1.1 {status}")),
            "{headers}: {reply}"
        );
        assert_eq!(header(&reply, "sec-websocket-protocol"), "");
    }
    // Page scripts cannot send the header with a WebSocket, so the key goes along as
    // a subprotocol. The server picks the other one: browsers insist on an answer.
    for (protocols, status) in [
        ("portal, page", 101),
        ("portal", 401),
        ("portal, browser", 401),
        ("page", 401),
    ] {
        let headers = format!("{cookie}{ours}Sec-WebSocket-Protocol: {protocols}\r\n{upgrade}");
        let reply = websocket_handshake(port, &headers);
        assert!(
            reply.starts_with(&format!("HTTP/1.1 {status}")),
            "{protocols}: {reply}"
        );
        let selected = if status == 101 { "portal" } else { "" };
        assert_eq!(header(&reply, "sec-websocket-protocol"), selected);
    }
    for (method, path) in [
        ("POST", "/api/web/session/start"),
        ("POST", "/api/web/session/finish"),
        ("DELETE", "/api/web/session"),
    ] {
        let reply = http(port, method, path, &format!("{both}{theirs}"), "{}");
        assert!(reply.starts_with("HTTP/1.1 403"), "{path}: {reply}");
        assert!(reply.contains("{\"error\":"), "{reply}");
    }
    let reply = http(port, "POST", "/api/web/session/finish", &ours, "{}");
    assert!(reply.contains("{\"error\":"), "{reply}");

    // Signing out without the key only clears this browser's cookie.
    let path = "/api/web/session";
    let reply = http(port, "DELETE", path, &format!("{cookie}{ours}"), "");
    assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
    assert!(header(&reply, "set-cookie").contains("Max-Age=0"));
    let everywhere = format!("{path}?everywhere=true");
    let reply = http(port, "DELETE", &everywhere, &format!("{cookie}{ours}"), "");
    assert!(reply.starts_with("HTTP/1.1 401"), "{reply}");
    let me = |headers: &str| http(port, "GET", "/api/me", headers, "");
    assert!(me(&format!("{both}{ours}")).starts_with("HTTP/1.1 200"));
    let reply = http(port, "DELETE", &everywhere, &format!("{both}{ours}"), "");
    assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
    assert!(me(&format!("{both}{ours}")).starts_with("HTTP/1.1 401"));
    fixture.stop_web();
}

/// How the server writes down when a login was used, `minutes` ago.
fn used(minutes: i64) -> String {
    let mut count = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    assert_eq!(
        unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut count) },
        0
    );
    let time = chrono::Utc::now() - chrono::Duration::minutes(minutes);
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    // A computer that has just started counts from its start; the clock says the rest.
    let count = (count.tv_sec - minutes * 60).max(0);
    format!("{} {count} {}", time.to_rfc3339(), boot.trim())
}

#[test]
fn a_locked_browser_gets_nothing_from_any_route_also_after_a_restart() {
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    let expires = (chrono::Utc::now() + chrono::Duration::days(1)).to_rfc3339();
    let mut port = fixture.start_web();
    // One was used an hour ago, one a moment ago. Both lock after 15 minutes.
    for (token, minutes) in [("away", 60), ("here", 1)] {
        fixture
            .db()
            .execute(
                "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent,
                   id, passkey_id, lock_after_minutes, active_at)
                 VALUES (?1, ?2, 'owner-id', '', '', ?3, '', ?1, 'passkey-id', 15, ?4)",
                [token_hash(token), token_hash("page"), expires.clone(), used(minutes)],
            )
            .unwrap();
    }
    let session = "/api/sessions/00000000-0000-0000-0000-000000000001";
    let output = format!("{session}/output");
    let credential = r#"{"id":"AA","rawId":"AA","type":"public-key","response":{"attestationObject":"AA","clientDataJSON":"AA"}}"#;
    let made = format!(r#"{{"flow_id":"a","credential":{credential}}}"#);
    // Every route that shows or changes anything belongs in this list.
    let routes = [
        ("GET", "/api/me", ""),
        ("GET", "/api/sessions", ""),
        ("GET", &output, ""),
        ("PATCH", session, r#"{"display_name":"a"}"#),
        ("DELETE", session, ""),
        ("GET", "/api/hosts/facts", ""),
        ("GET", "/api/sync/v2", ""),
        ("PUT", "/api/sync/v2", r#"{"services":{}}"#),
        ("GET", "/api/sync/v2/events", ""),
        ("GET", "/api/vault/passkeys", ""),
        (
            "PUT",
            "/api/vault/passkeys/AA",
            r#"{"sealed_secret":"AA","secret_id":"AA"}"#,
        ),
        ("DELETE", "/api/vault/passkeys", ""),
        ("GET", "/api/account", ""),
        ("POST", "/api/account/passkeys/start", "{}"),
        ("POST", "/api/account/passkeys/finish", &made),
        (
            "PATCH",
            "/api/account/passkeys/passkey-id",
            r#"{"name":"a"}"#,
        ),
        ("DELETE", "/api/account/passkeys/passkey-id", ""),
        ("DELETE", "/api/account/browsers/a", ""),
        ("PUT", "/api/account/lock", r#"{"after_minutes":15}"#),
        ("POST", "/api/web/session/active", "{}"),
        ("DELETE", "/api/web/session?everywhere=true", ""),
    ];
    let headers = |port: u16, token: &str| {
        format!(
            "Cookie: portal_web={token}\r\nX-Portal-Key: page\r\nOrigin: http://portal.localhost:{port}\r\n"
        )
    };
    let upgrade = "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    let assert_locked = |port: u16| {
        let away = headers(port, "away");
        for (method, path, body) in routes {
            let reply = http(port, method, path, &away, body);
            assert!(
                reply.starts_with("HTTP/1.1 423"),
                "{method} {path}: {reply}"
            );
            assert!(
                reply.contains(r#""code":"locked""#),
                "{method} {path}: {reply}"
            );
            assert_eq!(header(&reply, "set-cookie"), "", "{method} {path}");
        }
        let reply = websocket_handshake(port, &(away.clone() + upgrade));
        assert!(reply.starts_with("HTTP/1.1 423"), "{reply}");
        let reply = http(port, "GET", "/api/web/session", &away, "");
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(reply.contains(r#""locked":true"#), "{reply}");
    };
    let is_open = |port: u16| {
        let reply = http(port, "GET", "/api/me", &headers(port, "here"), "");
        reply.starts_with("HTTP/1.1 200")
    };
    // The one that is used can do all of it, so the list proves something.
    assert!(is_open(port));
    let here = headers(port, "here");
    let reply = http(port, "POST", "/api/account/passkeys/start", &here, "{}");
    assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
    assert!(reply.contains(r#""code":"confirm""#), "{reply}");
    assert_locked(port);

    fixture.stop_web();
    port = fixture.start_web();
    assert_locked(port);
    assert!(is_open(port), "a restart locks nobody who is there");

    // Set back by hand, a clock does not help. The time of the last use is gone.
    let kept: Option<String> = fixture
        .db()
        .query_row(
            "SELECT active_at FROM web_sessions WHERE token_hash = ?1",
            [token_hash("away")],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kept, None);

    // It can still sign out, and only that.
    let reply = http(
        port,
        "DELETE",
        "/api/web/session",
        &headers(port, "away"),
        "",
    );
    assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
    let reply = http(port, "GET", "/api/web/session", &headers(port, "away"), "");
    assert!(reply.starts_with("HTTP/1.1 401"), "{reply}");
    assert!(is_open(port));
    fixture.stop_web();
}

/// The reply's head: an accepted socket stays open.
fn websocket_handshake(port: u16, headers: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(
        stream,
        "GET /api/sessions/terminal HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n{headers}\r\n"
    )
    .unwrap();
    let mut reply = Vec::new();
    for byte in BufReader::new(stream).bytes() {
        reply.push(byte.unwrap());
        if reply.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8(reply).unwrap()
}

#[test]
fn doctor_sidecar_checks_real_prerequisites_without_requiring_tailscale() {
    let fixture = Fixture::new();
    fixture.seed_owner();
    let bin = fixture.root.join("bin");
    fs::create_dir(&bin).unwrap();
    for name in ["sh", "ssh", "ssh-keygen", "ssh-keyscan", "script", "dtach"] {
        symlink("/bin/sh", bin.join(name)).unwrap();
    }
    let output = fixture
        .command()
        .args(["doctor", "--json"])
        .env("PATH", &bin)
        .output()
        .unwrap();
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["network_mode"], "sidecar");
    assert_eq!(report["owner_exists"], true);
    assert_eq!(report["owner_ready"], true);
    let checks = report["checks"].as_array().unwrap();
    assert!(
        !checks
            .iter()
            .any(|check| check["name"] == "binary:tailscale")
    );
    assert!(
        checks
            .iter()
            .find(|check| check["name"] == "binary:dtach")
            .unwrap()["ok"]
            .as_bool()
            .unwrap()
    );
    assert_eq!(output.status.success(), unsafe { libc::geteuid() } != 0);
    fs::remove_file(bin.join("ssh-keyscan")).unwrap();
    let output = fixture
        .command()
        .args(["doctor", "--json"])
        .env("PATH", &bin)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "binary:ssh-keyscan")
            .unwrap()["ok"],
        false
    );
}

#[test]
fn replaced_runtime_reconciles_metadata_and_preserves_durable_data() {
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    fixture.start_web();
    fixture.stop_web();
    let session_id = uuid::Uuid::new_v4();
    let metadata = json!({"schema_version":2,"session_id":session_id,"session_name":"old", "target_host":"host", "target_port":22, "target_user":"user", "created_at":chrono::Utc::now(), "updated_at":chrono::Utc::now(), "ended_at":null, "process_id":std::process::id(), "process_group_id":unsafe {libc::getpgrp()}, "runtime_generation":"previous-container"});
    let metadata_path = fixture
        .root
        .join("data/sessions")
        .join(format!("{session_id}.json"));
    fs::write(&metadata_path, metadata.to_string()).unwrap();
    fs::write(
        fixture
            .root
            .join("data/logs")
            .join(format!("{session_id}.typescript")),
        "retained output",
    )
    .unwrap();
    fs::write(
        fixture.root.join("run/web-identities/old.key"),
        "ephemeral key",
    )
    .unwrap();
    fs::write(
        fixture
            .root
            .join("run/sockets")
            .join(session_id.to_string()),
        "stale socket",
    )
    .unwrap();
    fixture.start_web();
    let ended: Value = serde_json::from_slice(&fs::read(&metadata_path).unwrap()).unwrap();
    assert!(!ended["ended_at"].is_null());
    assert!(ended["process_id"].is_null());
    assert!(ended["process_group_id"].is_null());
    assert!(!fixture.root.join("run/web-identities/old.key").exists());
    assert!(!fixture.root.join("data/sockets").exists());
    assert_eq!(
        response(
            fixture
                .command()
                .args(["list", "--active"])
                .output()
                .unwrap()
        ),
        json!([])
    );
    assert_eq!(fixture.status()["owner_ready"], true);
    fixture.stop_web();
    assert_eq!(
        fs::read_to_string(
            fixture
                .root
                .join("data/logs")
                .join(format!("{session_id}.typescript"))
        )
        .unwrap(),
        "retained output"
    );
}

#[test]
fn graceful_web_shutdown_terminates_live_detached_sessions() {
    if !Command::new("sh")
        .args(["-c", "command -v dtach"])
        .stdout(Stdio::null())
        .status()
        .unwrap()
        .success()
    {
        eprintln!("skipping real dtach shutdown: enter the project development shell");
        return;
    }
    let mut fixture = Fixture::new();
    fixture.seed_owner();
    fixture.start_web();
    let session_id = uuid::Uuid::new_v4();
    let socket = fixture
        .root
        .join("run/sockets")
        .join(session_id.to_string());
    let generation: Value =
        serde_json::from_slice(&fs::read(fixture.root.join("run/generation.json")).unwrap())
            .unwrap();
    let metadata = json!({"schema_version":2,"session_id":session_id,"session_name":"live", "target_host":"host", "target_port":22, "target_user":"user", "created_at":chrono::Utc::now(), "updated_at":chrono::Utc::now(), "ended_at":null, "runtime_generation":generation["id"]});
    let metadata_path = fixture
        .root
        .join("data/sessions")
        .join(format!("{session_id}.json"));
    fs::write(&metadata_path, metadata.to_string()).unwrap();
    assert!(
        Command::new("dtach")
            .arg("-n")
            .arg(&socket)
            .args(["sleep", "30"])
            .status()
            .unwrap()
            .success()
    );
    let deadline = Instant::now() + Duration::from_secs(3);
    while std::os::unix::net::UnixStream::connect(&socket).is_err() {
        assert!(Instant::now() < deadline, "detached session did not start");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        response(
            fixture
                .command()
                .args(["list", "--active"])
                .output()
                .unwrap()
        )
        .as_array()
        .unwrap()
        .len(),
        1
    );
    fixture.stop_web();
    assert!(std::os::unix::net::UnixStream::connect(socket).is_err());
    let ended: Value = serde_json::from_slice(&fs::read(metadata_path).unwrap()).unwrap();
    assert!(!ended["ended_at"].is_null());
}
