//! Alerts from the terminal to the browser, with a pretend push service in between.
use super::push::tests::{Browser, verify};
use super::*;
use openssl::asn1::Asn1Time;
use openssl::bn::BigNum;
use openssl::ec::{EcGroup, EcKey};
use openssl::hash::MessageDigest;
use openssl::nid::Nid;
use openssl::pkey::{PKey, Private};
use openssl::ssl::{SslAcceptor, SslMethod};
use openssl::x509::extension::{BasicConstraints, SubjectAlternativeName};
use openssl::x509::{X509, X509NameBuilder};
use std::collections::VecDeque;
use std::net::TcpListener;

const ENDPOINT: &str = "https://fcm.googleapis.com/fcm/send/device";
const PATIENCE: Duration = Duration::from_secs(10);

struct Received {
    head: String,
    body: Vec<u8>,
}

impl Received {
    fn header(&self, name: &str) -> &str {
        let mut headers = self.head.lines().filter_map(|line| line.split_once(": "));
        headers
            .find(|(key, _)| *key == name)
            .map_or("", |(_, value)| value)
    }
}

/// Speaks TLS as `fcm.googleapis.com`, with a certificate that only these tests trust.
#[derive(Clone)]
struct PushService {
    address: SocketAddr,
    certificate: PathBuf,
    received: Arc<Mutex<Vec<Received>>>,
    /// Status lines for the next requests. After those it says yes.
    answers: Arc<Mutex<VecDeque<&'static str>>>,
}

fn certificate(name: &str) -> (PKey<Private>, X509) {
    let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
    let key = PKey::from_ec_key(EcKey::generate(&group).unwrap()).unwrap();
    let mut subject = X509NameBuilder::new().unwrap();
    subject.append_entry_by_text("CN", name).unwrap();
    let subject = subject.build();
    let mut builder = X509::builder().unwrap();
    builder.set_version(2).unwrap();
    let serial = BigNum::from_u32(1).unwrap().to_asn1_integer().unwrap();
    builder.set_serial_number(&serial).unwrap();
    builder.set_subject_name(&subject).unwrap();
    builder.set_issuer_name(&subject).unwrap();
    builder.set_pubkey(&key).unwrap();
    builder
        .set_not_before(&Asn1Time::days_from_now(0).unwrap())
        .unwrap();
    builder
        .set_not_after(&Asn1Time::days_from_now(1).unwrap())
        .unwrap();
    let authority = BasicConstraints::new().critical().ca().build().unwrap();
    builder.append_extension(authority).unwrap();
    let names = SubjectAlternativeName::new()
        .dns(name)
        .build(&builder.x509v3_context(None, None))
        .unwrap();
    builder.append_extension(names).unwrap();
    builder.sign(&key, MessageDigest::sha256()).unwrap();
    (key, builder.build())
}

impl PushService {
    fn start(name: &str) -> Self {
        let (key, certificate) = certificate(name);
        let path = PathBuf::from("/tmp").join(format!("portal-test-{}.pem", Uuid::new_v4()));
        fs::write(&path, certificate.to_pem().unwrap()).unwrap();
        let mut acceptor = SslAcceptor::mozilla_intermediate_v5(SslMethod::tls()).unwrap();
        acceptor.set_private_key(&key).unwrap();
        acceptor.set_certificate(&certificate).unwrap();
        let acceptor = acceptor.build();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let service = Self {
            address: listener.local_addr().unwrap(),
            certificate: path,
            received: Arc::default(),
            answers: Arc::default(),
        };
        let shared = service.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                // A client that does not trust the certificate goes away again.
                let Ok(mut stream) = acceptor.accept(stream.unwrap()) else {
                    continue;
                };
                let mut request = Vec::new();
                let (head, mut body) = loop {
                    let mut piece = [0; 4096];
                    let size = stream.read(&mut piece).unwrap();
                    request.extend_from_slice(&piece[..size]);
                    if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                        let head = String::from_utf8(request[..end].to_vec()).unwrap();
                        break (head, request[end + 4..].to_vec());
                    }
                };
                let mut received = Received {
                    head,
                    body: Vec::new(),
                };
                let size: usize = received.header("Content-Length").parse().unwrap();
                let read = body.len();
                body.resize(size, 0);
                stream.read_exact(&mut body[read..]).unwrap();
                received.body = body;
                shared.received.lock().unwrap().push(received);
                let answer = shared
                    .answers
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or("201 Created");
                let _ = stream.write_all(
                    format!("HTTP/1.1 {answer}\r\nContent-Length: 0\r\n\r\n").as_bytes(),
                );
                let _ = stream.shutdown();
            }
        });
        service
    }

    fn post(&self) -> Result<post::Post> {
        let mut post = post::Post::trusting(&self.certificate)?;
        post.instead = Some(self.address);
        Ok(post)
    }

    fn count(&self) -> usize {
        self.received.lock().unwrap().len()
    }

    /// The first request that nobody took yet, as the browser reads it.
    async fn next(&self, browser: &Browser) -> (Received, Value) {
        // By the clock on the wall. The one of the test can be hours further by then.
        let started = std::time::Instant::now();
        while started.elapsed() < PATIENCE {
            let next = self.received.lock().unwrap().pop();
            if let Some(received) = next {
                let message = serde_json::from_slice(&browser.read(&received.body)).unwrap();
                return (received, message);
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("nothing was sent");
    }
}

impl Drop for PushService {
    fn drop(&mut self) {
        if Arc::strong_count(&self.received) <= 2 {
            let _ = fs::remove_file(&self.certificate);
        }
    }
}

/// A server with one owner, and the outbox at work.
struct Server {
    state: AppState,
    owner: String,
    service: PushService,
    outbox: mpsc::Sender<Alert>,
}

impl Server {
    fn start() -> Self {
        let state = super::super::tests::test_state();
        let owner = Uuid::new_v4();
        insert_user(&state.db.lock().unwrap(), owner, "owner", "").unwrap();
        let service = PushService::start("fcm.googleapis.com");
        let (outbox, alerts) = mpsc::channel(16);
        let shared = service.clone();
        tokio::spawn(outbox::deliver(state.clone(), alerts, move || {
            shared.post()
        }));
        Self {
            state,
            owner: owner.to_string(),
            service,
            outbox,
        }
    }

    fn sign_in(&self) -> HeaderMap {
        browser::tests::signed_in_headers(&self.state, &self.owner)
    }

    async fn save(&self, headers: &HeaderMap, body: Value) -> (StatusCode, Value) {
        let request = serde_json::from_value(body).unwrap();
        answer(
            save(
                State(self.state.clone()),
                headers.clone(),
                Ok(Json(request)),
            )
            .await,
        )
        .await
    }

    /// A signed-in browser with alerts.
    async fn subscribe(&self, endpoint: &str, events: Value) -> (Browser, HeaderMap) {
        let (browser, headers) = (Browser::new(), self.sign_in());
        let body = json!({"subscription": browser.subscription(endpoint), "events": events});
        assert_eq!(self.save(&headers, body).await.0, StatusCode::OK);
        (browser, headers)
    }

    async fn overview(&self, headers: &HeaderMap) -> Value {
        let response = overview(State(self.state.clone()), headers.clone()).await;
        let (status, body) = answer(response).await;
        assert_eq!(status, StatusCode::OK);
        body
    }

    async fn remove(&self, headers: &HeaderMap, id: &str) -> StatusCode {
        let path = AxumPath(id.to_string());
        remove(State(self.state.clone()), headers.clone(), path)
            .await
            .status()
    }

    fn devices(&self) -> i64 {
        let db = self.state.db.lock().unwrap();
        db.query_row("SELECT COUNT(*) FROM alert_devices", [], |row| row.get(0))
            .unwrap()
    }

    fn execute(&self, sql: &str) {
        self.state.db.lock().unwrap().execute(sql, []).unwrap();
    }

    /// Something happened in a session that has ended, so nobody can look at it.
    async fn alert(&self, session_id: Uuid, what: What, text: &str) {
        let news = vec![activity::News::test(what, text)];
        let alert = Alert {
            session_id,
            news,
            is_last: true,
        };
        self.outbox.send(alert).await.ok().unwrap();
    }
}

async fn answer(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let body = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, serde_json::from_slice(&body).unwrap_or_default())
}

fn all() -> Value {
    json!({"attention": true, "commands": true, "bell": true})
}

#[tokio::test]
async fn a_browser_reads_what_nobody_else_can() {
    let server = Server::start();
    let (browser, _) = server.subscribe(ENDPOINT, all()).await;
    let session = Uuid::new_v4();
    server
        .alert(
            session,
            What::Blocked,
            "Claude Code needs permission: Run cargo test?",
        )
        .await;
    let (received, message) = server.service.next(&browser).await;
    assert_eq!(message["session"], session.to_string());
    assert_eq!(
        message["body"],
        "Claude Code needs permission: Run cargo test?"
    );

    assert!(
        received
            .head
            .starts_with("POST /fcm/send/device HTTP/1.1\r\nHost: fcm.googleapis.com\r\n")
    );
    assert_eq!(received.header("Content-Encoding"), "aes128gcm");
    assert_eq!(received.header("TTL"), "86400");
    assert_eq!(received.header("Urgency"), "high");
    let claims = verify(received.header("Authorization"));
    assert_eq!(claims["aud"], "https://fcm.googleapis.com");
    let key = server.overview(&server.sign_in()).await["public_key"].clone();
    assert!(
        received
            .header("Authorization")
            .ends_with(&format!("k={}", key.as_str().unwrap()))
    );
    // The service learns that there was something, and not what or where.
    let seen = format!(
        "{}{}",
        received.head,
        String::from_utf8_lossy(&received.body)
    );
    for secret in ["cargo", "Claude", &session.to_string(), "portal.localhost"] {
        assert!(!seen.contains(secret), "{secret}");
    }

    // The next one about this terminal takes its place, one about another does not.
    let topic = received.header("Topic").to_string();
    server.alert(session, What::Bell, "The bell rang").await;
    let (again, _) = server.service.next(&browser).await;
    assert_eq!(
        (again.header("Topic"), again.header("Urgency")),
        (topic.as_str(), "normal")
    );
    server
        .alert(Uuid::new_v4(), What::Done, "Codex is done")
        .await;
    assert_ne!(server.service.next(&browser).await.0.header("Topic"), topic);
}

#[tokio::test]
async fn every_device_hears_what_it_asked_for() {
    let server = Server::start();
    let at = |name: &str| format!("https://fcm.googleapis.com/{name}");
    let (one, _) = server.subscribe(&at("one"), json!({})).await;
    let (two, _) = server
        .subscribe(&at("two"), json!({"attention": false, "bell": true}))
        .await;
    let session_id = Uuid::new_v4();
    let news = [
        (What::Notice, "Built"),
        (What::CommandEnded, "make is done"),
        (What::Bell, "The bell rang"),
    ];
    let send = |news: Vec<activity::News>| {
        server.outbox.send(Alert {
            session_id,
            news,
            is_last: true,
        })
    };
    let news = news.map(|(what, text)| activity::News::test(what, text));
    send(news.to_vec()).await.ok().unwrap();
    let mut bodies = Vec::new();
    for _ in 0..2 {
        while server.service.count() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let received = server.service.received.lock().unwrap().remove(0);
        let browser = if received.head.starts_with("POST /one") {
            &one
        } else {
            &two
        };
        let message: Value = serde_json::from_slice(&browser.read(&received.body)).unwrap();
        bodies.push(message["body"].as_str().unwrap().to_string());
    }
    bodies.sort();
    assert_eq!(bodies, ["Built", "make is done"]);

    // Known already to whoever got the most important one.
    let mut news = news.to_vec();
    news[0].told = true;
    send(news).await.ok().unwrap();
    assert_eq!(server.service.next(&two).await.1["body"], "make is done");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(server.service.count(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_alert_is_tried_again_and_then_given_up() {
    let server = Server::start();
    let (browser, _) = server.subscribe(ENDPOINT, all()).await;
    let busy = ["500 Oops", "429 Slow down\r\nRetry-After: 1800"];
    server.service.answers.lock().unwrap().extend(busy);
    let started = tokio::time::Instant::now();
    server
        .alert(Uuid::new_v4(), What::Done, "Codex is done")
        .await;
    for waited in [0, 20, 1820] {
        assert_eq!(
            server.service.next(&browser).await.1["body"],
            "Codex is done"
        );
        assert_eq!(started.elapsed().as_secs(), waited);
    }
    // Five times, and that is it. The subscription stays.
    server
        .service
        .answers
        .lock()
        .unwrap()
        .extend(["503 Down"; 9]);
    server
        .alert(Uuid::new_v4(), What::Done, "Codex is done")
        .await;
    tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
    assert_eq!(server.service.count(), 5);
    assert_eq!(server.devices(), 1);
}

#[tokio::test(start_paused = true)]
async fn being_offline_keeps_one_alert_per_terminal() {
    let server = Server::start();
    let (browser, _) = server.subscribe(ENDPOINT, all()).await;
    server.service.answers.lock().unwrap().push_back("500 Oops");
    let session = Uuid::new_v4();
    server.alert(session, What::Done, "First").await;
    assert_eq!(server.service.next(&browser).await.1["body"], "First");
    for round in 0..50 {
        // The device is busy, or waits for the next try.
        server.service.answers.lock().unwrap().push_back("500 Oops");
        server
            .alert(session, What::Done, &format!("Later {round}"))
            .await;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    server.service.answers.lock().unwrap().clear();
    tokio::time::sleep(Duration::from_secs(3600)).await;
    let last = server.service.next(&browser).await.1;
    assert_eq!(last["body"], "Later 49");
}

#[tokio::test]
async fn an_address_that_is_gone_is_forgotten() {
    for answer in ["404 Not Found", "410 Gone"] {
        let server = Server::start();
        let (browser, _) = server.subscribe(ENDPOINT, all()).await;
        server
            .subscribe("https://fcm.googleapis.com/other", all())
            .await;
        server.execute("DELETE FROM alert_devices WHERE endpoint LIKE '%other'");
        server.service.answers.lock().unwrap().push_back(answer);
        server
            .alert(Uuid::new_v4(), What::Done, "Codex is done")
            .await;
        server.service.next(&browser).await;
        let forgotten = async {
            while server.devices() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        timeout(PATIENCE, forgotten).await.unwrap();
    }
}

#[tokio::test]
async fn a_service_that_cannot_prove_its_name_gets_nothing() {
    let server = Server::start();
    let (_, headers) = server.subscribe(ENDPOINT, all()).await;
    let imposter = PushService::start("evil.example");
    let login = authenticated_login(&server.state, &headers).unwrap();
    let device = {
        let db = server.state.db.lock().unwrap();
        device_of(&db, "token_hash", &login.token_hash)
            .unwrap()
            .unwrap()
    };
    let try_with = |post: post::Post| {
        let message = json!({"title": "Portal"});
        outbox::send(&server.state, &post, &device, &message, Uuid::nil(), true)
    };
    // Its certificate is trusted, but it is one for another name.
    let error = try_with(imposter.post().unwrap()).unwrap_err().to_string();
    assert!(
        error.contains("no secure connection to fcm.googleapis.com"),
        "{error}"
    );
    // The right name on a certificate that nobody trusts.
    let mut post = post::Post::trusting(&imposter.certificate).unwrap();
    post.instead = Some(server.service.address);
    assert!(try_with(post).is_err());
    assert_eq!((imposter.count(), server.service.count()), (0, 0));
    assert_eq!(
        try_with(server.service.post().unwrap()).unwrap(),
        outbox::Outcome::Sent
    );
}

#[tokio::test]
async fn alerts_end_with_the_login_however_it_ends() {
    let server = Server::start();
    let endings: [(&str, &str); 3] = [
        (
            "one browser",
            "DELETE FROM web_sessions WHERE rowid = (SELECT MAX(rowid) FROM web_sessions)",
        ),
        ("all browsers", "DELETE FROM web_sessions"),
        (
            "the owner's",
            "DELETE FROM web_sessions WHERE user_id IN (SELECT id FROM users)",
        ),
    ];
    for (whose, sql) in endings {
        server.subscribe(ENDPOINT, all()).await;
        assert_eq!(server.devices(), 1);
        server.execute(sql);
        assert_eq!(server.devices(), 0, "{whose}");
    }
    // A login that has run out is still in the table until somebody signs in.
    let (_, headers) = server.subscribe(ENDPOINT, all()).await;
    let watcher = server.sign_in();
    assert_eq!(
        server.overview(&watcher).await["devices"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    server.execute(
        "UPDATE web_sessions SET expires_at = '2020-01-01T00:00:00+00:00'
         WHERE token_hash IN (SELECT token_hash FROM alert_devices)",
    );
    assert_eq!(server.overview(&watcher).await["devices"], json!([]));
    server
        .alert(Uuid::new_v4(), What::Done, "Codex is done")
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.service.count(), 0);
    let body = json!({"subscription": Browser::new().subscription(ENDPOINT)});
    assert_eq!(
        server.save(&headers, body).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[test]
fn an_older_database_gets_what_alerts_need_and_keeps_its_logins() {
    let db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();
    db.execute_batch(
        "DROP TABLE alert_devices; DROP TABLE alert_key;
         DROP TRIGGER alert_devices_end_with_their_login;
         INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
         VALUES ('a', '', 'owner', '', '', '2999-01-01T00:00:00Z', '')",
    )
    .unwrap();
    // The second time is the next start of the server.
    for _ in 0..2 {
        init_db(&db).unwrap();
        assert!(lock::is_signed_in(&db, "a").unwrap());
        let key = server_key(&db).unwrap().to_text().unwrap();
        assert_eq!(server_key(&db).unwrap().to_text().unwrap(), key);
    }
}

#[tokio::test]
async fn a_browser_turns_alerts_on_changes_them_and_turns_them_off() {
    let server = Server::start();
    let (laptop, phone) = (server.sign_in(), server.sign_in());
    let empty = server.overview(&laptop).await;
    assert_eq!(
        (&empty["available"], &empty["devices"]),
        (&json!(true), &json!([]))
    );
    assert_eq!(empty["public_key"].as_str().unwrap().len(), 87);
    assert!(empty["signed_in_at"].is_string());

    let browser = Browser::new();
    let body = json!({"subscription": browser.subscription(ENDPOINT)});
    let (status, saved) = server.save(&laptop, body).await;
    assert_eq!(status, StatusCode::OK);
    let device = &saved["device"];
    assert_eq!(device["name"], "Unknown browser");
    assert_eq!(
        device["events"],
        json!({"attention": true, "commands": true, "bell": false})
    );

    let seen = server.overview(&phone).await;
    assert_eq!(seen["public_key"], empty["public_key"], "made once");
    assert_eq!(
        (&seen["devices"][0]["id"], &seen["devices"][0]["this"]),
        (&device["id"], &json!(false))
    );
    // Nothing in the list helps anybody to send something.
    assert!(!seen.to_string().contains("googleapis"));

    let body = json!({"subscription": browser.subscription(ENDPOINT), "events": {"bell": true, "commands": false}});
    let (_, changed) = server.save(&laptop, body).await;
    assert_eq!(changed["device"]["id"], device["id"]);
    assert_eq!(changed["device"]["created_at"], device["created_at"]);
    assert_eq!(
        changed["device"]["events"],
        json!({"attention": true, "commands": false, "bell": true})
    );

    // The same browser after signing in again. It must not hear everything twice.
    let body = json!({"subscription": browser.subscription(ENDPOINT)});
    server.save(&phone, body).await;
    assert_eq!(server.devices(), 1);
    let id = server.overview(&phone).await["devices"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        server.remove(&laptop, "nobody").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(server.remove(&laptop, &id).await, StatusCode::NO_CONTENT);
    assert_eq!(server.devices(), 0);
    let audited: i64 = {
        let db = server.state.db.lock().unwrap();
        let sql = "SELECT COUNT(*) FROM audit_events WHERE event LIKE 'alert_device_%'";
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    };
    assert_eq!(audited, 3);
}

#[tokio::test]
async fn only_a_signed_in_browser_gets_anywhere() {
    let server = Server::start();
    let nobody = HeaderMap::new();
    let state = || State(server.state.clone());
    let subscription = || json!({"subscription": Browser::new().subscription(ENDPOINT)});
    assert_eq!(
        overview(state(), nobody.clone()).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        server.save(&nobody, subscription()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(server.remove(&nobody, "x").await, StatusCode::UNAUTHORIZED);
    assert_eq!(
        test(state(), nobody).await.status(),
        StatusCode::UNAUTHORIZED
    );

    let headers = server.sign_in();
    let refused = |endpoint: &str| json!({"subscription": Browser::new().subscription(endpoint)});
    let (status, body) = server.save(&headers, refused("https://10.0.0.1/x")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("only through the push services")
    );
    let mut broken = subscription();
    broken["subscription"]["keys"]["auth"] = "short".into();
    assert_eq!(
        server.save(&headers, broken).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(server.devices(), 0);
    assert_eq!(test(state(), headers).await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn nothing_is_sent_about_what_the_owner_has_seen() {
    let server = Server::start();
    server.subscribe(ENDPOINT, all()).await;
    let news = vec![activity::News::test(What::Blocked, "Allow?")];
    // The board knows of no terminal that waits, because somebody has looked.
    let alert = Alert {
        session_id: Uuid::new_v4(),
        news,
        is_last: false,
    };
    server.outbox.send(alert).await.ok().unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.service.count(), 0);
}

#[test]
fn a_locked_browser_learns_no_names_and_no_texts() {
    let session = Uuid::new_v4();
    let locked = outbox::compose(
        None,
        "Claude Code needs permission: rm -rf /",
        session,
        &[session],
    );
    let expected = json!({"session": session, "title": "Portal", "body": "A terminal needs you", "waiting": [session]});
    assert_eq!(locked, expected);
}

#[tokio::test]
async fn an_alert_is_named_after_its_terminal() {
    let server = Server::start();
    let id = Uuid::new_v4();
    let now = Utc::now();
    let mut session = SessionMetadata {
        schema_version: 2,
        session_id: id,
        session_name: format!("portal-{id}"),
        display_name: None,
        target_host: "10.0.0.12".into(),
        target_port: 22,
        target_user: "john".into(),
        created_at: now,
        updated_at: now,
        ended_at: None,
        process_group_id: None,
        process_id: None,
        runtime_generation: None,
    };
    let dir = &server.state.state_dir;
    ensure_session_dirs(dir).unwrap();
    let name = |id| {
        let db = server.state.db.lock().unwrap();
        terminal_name(&db, dir, &server.owner, id)
    };
    assert_eq!(name(id), "Portal");
    save_session_metadata(dir, &session).unwrap();
    assert_eq!(name(id), "10.0.0.12");
    let host = |name: &str, user: &str| json!({"name": name, "hostname": "10.0.0.12", "port": 22, "username": user});
    let hosts = json!({"hosts": [host("other", "root"), host("build", "john")], "groups": []});
    let put = SyncV2ServicePut {
        expected_revision: "0".into(),
        payload: hosts,
        tombstones: json!([]),
    };
    let services = HashMap::from([("hosts".to_string(), put)]);
    save_sync_v2(&server.state, &server.owner, SyncV2PutRequest { services }).unwrap();
    assert_eq!(name(id), "build");
    session.display_name = Some("Nightly deploy".into());
    save_session_metadata(dir, &session).unwrap();
    assert_eq!(name(id), "Nightly deploy");
    fs::remove_dir_all(dir).unwrap();
}
