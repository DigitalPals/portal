//! Files on a host, over the SSH connection of a running session: a real server, a real
//! `sshd` with its SFTP server, and requests like those of a browser.
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

mod common;

const TOOLS: [&str; 6] = [
    "sshd",
    "ssh",
    "ssh-keyscan",
    "ssh-keygen",
    "dtach",
    "script",
];

/// The cookie and the key of a browser.
type Browser = (&'static str, &'static str);
const BROWSER: Browser = ("test-browser-session", "test-browser-key");
const OTHER: Browser = ("test-other-session", "test-other-key");

#[test]
fn a_folder_shows_what_is_in_it() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let odd = [
        "with space",
        "it's \"quoted\"",
        "größe ü.txt",
        "-rf",
        "new\nline",
        ".hidden",
    ];
    for name in odd {
        fs::write(files.join(name), name).unwrap();
    }
    fs::create_dir(files.join("folder")).unwrap();
    symlink("folder", files.join("to-folder")).unwrap();
    symlink("-rf", files.join("to-file")).unwrap();
    symlink("nowhere", files.join("to-nowhere")).unwrap();
    let _socket = std::os::unix::net::UnixListener::bind(files.join("socket")).unwrap();
    let old = Command::new("touch")
        .args(["-d", "2001-02-03T04:05:06Z", "--", "-rf"])
        .current_dir(&files)
        .status();
    assert!(old.unwrap().success());

    let path = files.to_str().unwrap();
    let reply = host.look(path);
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(reply.headers["cache-control"], "no-store");
    let look = reply.json();
    assert_eq!(look["path"], path);
    assert_eq!(look["parent"], host.root.to_str().unwrap());
    assert_eq!(look["home"], home());
    assert_eq!(look["truncated"], false);
    let entries: HashMap<&str, &Value> = look["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| (entry["name"].as_str().unwrap(), entry))
        .collect();
    assert_eq!(entries.len(), odd.len() + 5);
    for name in odd {
        assert_eq!(entries[name]["kind"], "file", "{name}");
        assert_eq!(entries[name]["size"], name.len(), "{name}");
    }
    let date = "2001-02-03T04:05:06Z";
    assert_eq!(entries["-rf"]["modified"], date);
    assert_eq!(entries["folder"]["kind"], "folder");
    assert!(entries["folder"].get("size").is_none());
    assert_eq!(entries["socket"]["kind"], "other");
    // Of a link it says what it leads to.
    assert_eq!(
        entries["to-file"],
        &json!({"name": "to-file", "kind": "link", "size": 3, "modified": date})
    );
    assert_eq!(entries["to-folder"]["kind"], "link");
    assert_eq!(entries["to-folder"]["folder"], true);
    assert_eq!(
        entries["to-nowhere"],
        &json!({"name": "to-nowhere", "kind": "link"})
    );

    // Each of these can be asked for by the name that the list gave.
    for name in odd {
        let look = host.look(&format!("{path}/{name}")).json();
        assert_eq!(look["file"]["name"], name);
        assert_eq!(look["file"]["kind"], "file");
        assert_eq!(look["parent"], path);
    }
    // Up from a link is the way back, not the folder around what it leads to.
    let look = host.look(&format!("{path}//to-folder/./")).json();
    assert_eq!(look["path"], format!("{path}/to-folder"));
    assert_eq!(look["parent"], path);
    assert_eq!(host.look(&format!("{path}/folder/..")).json()["path"], path);

    let root = host.look("/").json();
    assert_eq!((&root["path"], root.get("parent")), (&json!("/"), None));
    for path in ["", "~", "~/"] {
        assert_eq!(host.look(path).json()["path"], home(), "{path}");
    }
    assert_eq!(host.look("~/no such").problem(), (404, "missing"));
    assert_eq!(
        host.look(&format!("{path}/-rf/x")).problem(),
        (404, "missing")
    );
    assert_eq!(host.look("/a\0b").problem(), (400, "path"));
    assert_eq!(host.look(&"/a".repeat(2049)).problem(), (400, "path"));
    // The shell of this session does not tell where it is, but its title may.
    assert_eq!(host.look("-rf").problem(), (409, "folder"));
    let guess = |path: &str, shell: &str| {
        let query = format!("?path={}&shell={}", encode(path), encode(shell));
        let url = files_url(&host.session, &query);
        host.request("GET", &url, Some(BROWSER), b"").json()
    };
    assert_eq!(guess("-rf", path)["file"]["size"], 3);
    assert_eq!(guess("", path)["path"], path);
    assert_eq!(guess("/", path)["path"], "/");
    // It can be gone, or be the one of another host that the shell went on to.
    assert_eq!(guess("", "/no/such/folder")["path"], home());
    if !is_root() {
        fs::set_permissions(files.join("folder"), fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(
            host.look(&format!("{path}/folder")).problem(),
            (403, "denied")
        );
    }

    // Everybody else hears nothing.
    let url = files_url(&host.session, "?path=/");
    for browser in [None, Some((BROWSER.0, "wrong")), Some(("wrong", BROWSER.1))] {
        assert_eq!(host.request("GET", &url, browser, b"").status, 401);
    }
    let gone = files_url(&uuid::Uuid::new_v4().to_string(), "?path=/");
    let reply = host.request("GET", &gone, Some(BROWSER), b"");
    assert_eq!(reply.problem(), (404, "session"));
}

#[test]
fn a_huge_folder_stops_somewhere() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    for at in 0..10_000 {
        fs::write(files.join(format!("{at}")), "").unwrap();
    }
    let count = |look: &Value| look["entries"].as_array().unwrap().len();
    let look = host.look(files.to_str().unwrap()).json();
    assert_eq!((count(&look), &look["truncated"]), (10_000, &json!(false)));
    fs::write(files.join("one more"), "").unwrap();
    let look = host.look(files.to_str().unwrap()).json();
    assert_eq!((count(&look), &look["truncated"]), (10_000, &json!(true)));
}

#[test]
fn an_upload_arrives_whole_and_only_replaces_when_asked() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let data = noise(20_000_011);
    let path = files.join("big file");
    let reply = host.upload(&path, false, &data);
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(
        reply.json(),
        json!({"path": path.to_str().unwrap(), "size": data.len()})
    );
    assert!(fs::read(&path).unwrap() == data);
    // As for every new file of that user: sshd takes the umask of who starts it.
    fs::write(files.join("plain"), "").unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o7777;
    assert_eq!(mode(&path), mode(&files.join("plain")) & 0o644);

    for name in ["it's \"quoted\"", "größe ü.txt", "-rf", "new\nline", ".x"] {
        let path = files.join(name);
        assert_eq!(host.upload(&path, false, name.as_bytes()).status, 200);
        assert_eq!(fs::read_to_string(&path).unwrap(), name);
    }
    let empty = files.join("empty");
    assert_eq!(host.upload(&empty, false, b"").json()["size"], 0);
    assert_eq!(fs::read(&empty).unwrap(), b"");

    // What is there stays, unless the owner says otherwise. Then only the contents change.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o4751)).unwrap();
    let reply = host.upload(&path, false, b"other");
    assert_eq!(reply.problem(), (409, "exists"));
    assert!(fs::read(&path).unwrap() == data);
    assert_eq!(host.upload(&path, true, b"other").status, 200);
    assert_eq!(fs::read(&path).unwrap(), b"other");
    // Except for the bit that lends the rights of the owner to everybody.
    assert_eq!(mode(&path), 0o751);

    // A link stays, and so does what it leads to.
    symlink("../files/big file", files.join("link")).unwrap();
    symlink("nowhere", files.join("broken")).unwrap();
    for link in ["link", "broken"] {
        let link = files.join(link);
        assert_eq!(host.upload(&link, false, b"").problem(), (409, "exists"));
        assert_eq!(host.upload(&link, true, b"x").problem(), (409, "link"));
        assert!(link.is_symlink());
    }
    assert_eq!(fs::read(&path).unwrap(), b"other");
    assert!(!files.join("nowhere").exists());

    // Places where nothing can go.
    let folder = files.join("folder");
    fs::create_dir(&folder).unwrap();
    assert_eq!(host.upload(&folder, false, b"").problem(), (409, "exists"));
    assert_eq!(
        host.upload(&folder, true, b"").problem(),
        (409, "not-a-file")
    );
    assert_eq!(
        host.upload(&files.join("no/such"), false, b"").problem(),
        (404, "missing")
    );
    let long = files.join("n".repeat(256));
    assert_eq!(host.upload(&long, false, b"").problem(), (400, "path"));
    assert_eq!(
        host.upload(Path::new("/"), false, b"").problem(),
        (400, "path")
    );
    if !is_root() {
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
        // The answer also comes through when the browser is not done sending.
        let reply = host.upload(&folder.join("x"), false, &data);
        assert_eq!(reply.problem(), (403, "denied"));
    }
    assert_eq!(leftovers(&files), Vec::<String>::new());

    // Without a length nobody knows whether everything arrived.
    let nowhere = files.join("nowhere");
    let url = encode(nowhere.to_str().unwrap());
    let url = files_url(&host.session, &format!("?path={url}"));
    let mut stream = host.connect("PUT", &url, Some(BROWSER), "Transfer-Encoding: chunked\r\n");
    stream.write_all(b"1\r\nx\r\n0\r\n\r\n").unwrap();
    assert_eq!(Reply::read(stream).problem(), (411, "length"));
    // Another site can't upload anything, and neither can a page without the key.
    assert_eq!(
        host.request("PUT", &url, Some((BROWSER.0, "")), b"x")
            .status,
        401
    );
    assert!(!nowhere.exists());
}

#[test]
fn an_upload_that_stops_leaves_nothing_behind() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let old = files.join("old");
    fs::write(&old, "old contents").unwrap();
    let half = |browser: Browser| {
        let url = files_url(
            &host.session,
            &format!("?replace=true&path={}", encode(old.to_str().unwrap())),
        );
        let mut stream = host.connect("PUT", &url, Some(browser), "Content-Length: 9000000\r\n");
        stream.write_all(&noise(4_000_000)).unwrap();
        // Until then it could have failed for another reason.
        wait_until("the unfinished file", || {
            let found = leftovers(&files);
            !found.is_empty() && size_of(&files.join(&found[0])) > 1_000_000
        });
        assert_eq!(fs::read(&old).unwrap(), b"old contents");
        stream
    };
    let nothing_left = || {
        wait_until("the end of the unfinished file", || {
            leftovers(&files).is_empty()
        });
        assert_eq!(fs::read(&old).unwrap(), b"old contents");
        wait_until("the end of ssh", || host.side_commands() == 0);
    };

    // The browser goes away.
    drop(half(BROWSER));
    nothing_left();
    // It says that it is done, but it isn't.
    let stream = half(BROWSER);
    stream.shutdown(std::net::Shutdown::Write).unwrap();
    nothing_left();
    // Its login ends. The session goes on, for another browser as well.
    let stream = half(OTHER);
    assert_eq!(
        host.request("DELETE", "/api/web/session", Some(OTHER), b"")
            .status,
        204
    );
    nothing_left();
    drop(stream);
    assert_eq!(host.look(files.to_str().unwrap()).status, 200);

    // A browser that only locks lets it go on: nobody touches a phone during a long upload.
    // It can't begin another one.
    let slow = files.join("slow");
    let url = files_url(
        &host.session,
        &format!("?path={}", encode(slow.to_str().unwrap())),
    );
    let data = noise(3_000_000);
    let head = format!("Content-Length: {}\r\n", data.len());
    let mut stream = host.connect("PUT", &url, Some(BROWSER), &head);
    stream.write_all(&data[..2_000_000]).unwrap();
    wait_until("the unfinished file", || !leftovers(&files).is_empty());
    host.set_lock(BROWSER, Some(15));
    assert_eq!(host.look(files.to_str().unwrap()).status, 423);
    std::thread::sleep(Duration::from_millis(300));
    stream.write_all(&data[2_000_000..]).unwrap();
    assert_eq!(Reply::read(stream).status, 200);
    assert!(fs::read(&slow).unwrap() == data);
    host.set_lock(BROWSER, None);

    // Portal stops, and has a moment to clean up.
    let stream = half(BROWSER);
    unsafe { libc::kill(host.server.id() as i32, libc::SIGTERM) };
    wait_until("the end of the unfinished file", || {
        leftovers(&files).is_empty()
    });
    assert_eq!(Reply::read(stream).problem(), (503, "stopped"));
}

#[test]
fn a_full_disk_is_no_half_file() {
    let Some(server) = sftp_server() else { return };
    // Larger files than 1 MiB can't be written, which looks the same from here.
    let limited = format!("sh -c 'trap \"\" XFSZ; ulimit -f 1024; exec {server}'");
    let Some(host) = Host::start_with(&limited, "") else {
        return;
    };
    let files = host.folder("files");
    let small = files.join("small");
    assert_eq!(host.upload(&small, false, &noise(500_000)).status, 200);
    let reply = host.upload(&files.join("large"), false, &noise(9_000_000));
    assert_eq!(reply.problem(), (507, "failed"));
    assert!(reply.json()["error"].as_str().unwrap().contains("full"));
    let names = fs::read_dir(&files).unwrap();
    assert_eq!(names.count(), 1);
}

#[test]
fn a_download_is_the_same_file_and_nothing_a_browser_would_run() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let data = noise(100_000_003);
    let path = files.join("größe \"100%\".html");
    fs::write(&path, &data).unwrap();
    let asked = host.ask_download(&path).json();
    assert_eq!(asked["name"], "größe \"100%\".html");
    assert_eq!(asked["size"], data.len());
    let reply = host.fetch(asked["url"].as_str().unwrap(), BROWSER);
    assert_eq!(reply.status, 200);
    assert!(reply.body == data, "{} bytes", reply.body.len());
    let header = |name: &str| reply.headers[name].as_str();
    assert_eq!(header("content-length"), data.len().to_string());
    assert_eq!(
        header("content-disposition"),
        "attachment; filename=\"gr__e _100__.html\"; \
         filename*=UTF-8''gr%C3%B6%C3%9Fe%20%22100%25%22.html"
    );
    assert_eq!(header("content-type"), "application/octet-stream");
    assert_eq!(header("x-content-type-options"), "nosniff");
    assert_eq!(
        header("content-security-policy"),
        "default-src 'none'; frame-ancestors 'none'; sandbox"
    );
    assert_eq!(header("cache-control"), "private, no-store");

    // Files that say that they are empty, but are not. And one that is.
    let version = host.ask_download(Path::new("/proc/version")).json();
    let reply = host.fetch(version["url"].as_str().unwrap(), BROWSER);
    assert_eq!(reply.body, fs::read("/proc/version").unwrap());
    fs::write(files.join("empty"), "").unwrap();
    let empty = host.ask_download(&files.join("empty")).json();
    assert_eq!(
        host.fetch(empty["url"].as_str().unwrap(), BROWSER).body,
        b""
    );

    for (path, problem) in [
        (files.clone(), (409, "not-a-file")),
        (PathBuf::from("/dev/zero"), (409, "not-a-file")),
        (files.join("nothing"), (404, "missing")),
    ] {
        assert_eq!(host.ask_download(&path).problem(), problem);
    }
    if !is_root() {
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        // Everybody may ask how large it is, but not what is in it.
        let secret = host.ask_download(&path).json();
        let reply = host.fetch(secret["url"].as_str().unwrap(), BROWSER);
        assert_eq!(reply.problem(), (403, "denied"));
        assert!(!reply.headers.contains_key("content-disposition"));
    }
}

#[test]
fn a_download_link_is_worth_nothing_to_anybody_else() {
    let Some(host) = Host::start() else { return };
    let secret = host.folder("files").join("secret");
    fs::write(&secret, "secret").unwrap();
    let ticket = || {
        let asked = host.ask_download(&secret).json();
        asked["url"].as_str().unwrap().to_string()
    };
    let used = ticket();
    assert_eq!(host.fetch(&used, BROWSER).body, b"secret");
    assert_eq!(host.fetch(&used, BROWSER).problem(), (404, "ticket"));
    assert_eq!(
        host.fetch("/api/files/guess", BROWSER).problem(),
        (404, "ticket")
    );

    // Another browser of the same owner has another login. After that it is no secret any more.
    let seen = ticket();
    assert_eq!(host.fetch(&seen, OTHER).problem(), (404, "ticket"));
    assert_eq!(host.fetch(&seen, BROWSER).problem(), (404, "ticket"));

    // A link on another site brings the cookie along at most, and that is not enough.
    let link = ticket();
    let from = |site: &str, cookie: &str| {
        let headers = format!("Cookie: portal_web={cookie}\r\nSec-Fetch-Site: {site}\r\n");
        Reply::read(host.connect("GET", &link, None, &headers)).status
    };
    assert_eq!(from("cross-site", BROWSER.0), 403);
    assert_eq!(from("same-site", BROWSER.0), 403);
    assert_eq!(from("none", BROWSER.0), 403);
    let headers = "Sec-Fetch-Site: same-origin\r\n";
    let reply = Reply::read(host.connect("GET", &link, None, headers));
    assert_eq!(reply.status, 401);
    // The owner's own click. It has no key, because a link can't send one.
    assert_eq!(from("same-origin", BROWSER.0), 200);

    // Behind the lock it is worth nothing either.
    let locked = ticket();
    host.set_lock(BROWSER, Some(15));
    assert_eq!(host.fetch(&locked, BROWSER).status, 401);
    host.set_lock(BROWSER, None);

    // When the login ends, so do the links that it made.
    let late = ticket();
    host.request("DELETE", "/api/web/session", Some(BROWSER), b"");
    assert_eq!(host.fetch(&late, BROWSER).status, 401);
}

#[test]
fn downloads_that_nobody_reads_take_no_more_than_their_places() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let large = files.join("large");
    fs::write(&large, noise(30_000_000)).unwrap();
    // Nobody reads this one. The kernel takes some of it all the same, on new versions 32 MB, so
    // it has to be far larger to be still under way at the end. It is empty and needs no disk.
    const ENDLESS: usize = 1_000_000_000;
    let endless = files.join("endless");
    let file = fs::File::create(&endless).unwrap();
    file.set_len(ENDLESS as u64).unwrap();
    let start = |path: &Path| {
        let asked = host.ask_download(path).json();
        host.connect("GET", asked["url"].as_str().unwrap(), Some(BROWSER), "")
    };
    let mut open: Vec<_> = (0..5).map(|_| start(&endless)).collect();
    for stream in &mut open {
        stream.read_exact(&mut [0; 1000]).unwrap();
    }
    // sshd allows ten sessions over a connection. The sixth download waits for its turn,
    // and looking around goes on.
    let waiting = start(&large);
    waiting
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let nothing = (&waiting).read(&mut [0; 1]).unwrap_err();
    assert!(matches!(
        nothing.kind(),
        ErrorKind::WouldBlock | ErrorKind::TimedOut
    ));
    assert_eq!(host.look(files.to_str().unwrap()).status, 200);
    wait_until("just the five", || host.side_commands() == 5);
    // It keeps waiting when the browser locks meanwhile.
    host.set_lock(BROWSER, Some(15));
    assert_eq!(host.look(files.to_str().unwrap()).status, 423);
    std::thread::sleep(Duration::from_millis(1200));
    // Whoever stops reading makes room at once.
    open.truncate(2);
    waiting
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    assert_eq!(Reply::read(waiting).body.len(), 30_000_000);
    host.set_lock(BROWSER, None);
    // When the session ends, less arrives than the browser was told, so it can tell.
    let end = format!("/api/sessions/{}", host.session);
    assert_eq!(host.request("DELETE", &end, Some(BROWSER), b"").status, 200);
    let mut rest = Vec::new();
    let _ = open[0].read_to_end(&mut rest);
    assert!(rest.len() < ENDLESS - 1000, "{} bytes", rest.len());
    drop(open);
    wait_until("the end of ssh", || host.side_commands() == 0);
}

#[test]
fn a_new_folder_and_everything_else_is_in_the_audit_log() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let make = |path: &Path| {
        let body = json!({"path": path.to_str().unwrap()}).to_string();
        let url = files_url(&host.session, "/folder");
        host.request("POST", &url, Some(BROWSER), body.as_bytes())
    };
    let folder = files.join("new folder");
    let made = make(&folder);
    assert_eq!(made.status, 200, "{}", made.text());
    assert_eq!(made.json()["path"], folder.to_str().unwrap());
    assert!(folder.is_dir());
    assert_eq!(make(&folder).problem(), (409, "exists"));
    assert_eq!(make(&files.join("a/b")).problem(), (404, "missing"));
    if !is_root() {
        assert_eq!(make(Path::new("/new folder")).problem(), (403, "denied"));
    }
    let file = folder.join("notes");
    host.upload(&file, false, b"TOP SECRET");
    host.upload(&file, true, b"TOP SECRET 2");
    let asked = host.ask_download(&file).json();
    host.fetch(asked["url"].as_str().unwrap(), BROWSER);

    let db = rusqlite::Connection::open(host.root.join("data/portal.db")).unwrap();
    let mut rows = db
        .prepare(
            "SELECT event, user_id, detail FROM audit_events WHERE event LIKE 'f%' ORDER BY id",
        )
        .unwrap();
    let events: Vec<(String, String, Value)> = rows
        .query_map([], |row| {
            let detail: String = row.get(2)?;
            Ok((row.get(0)?, row.get(1)?, detail.parse().unwrap()))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let detail = |path: &Path, more: Value| {
        let mut detail = json!({
            "session_id": host.session,
            "target": format!("{}@127.0.0.1:{}", user(), host.ssh_port),
            "path": path.to_str().unwrap(),
        });
        for (name, value) in more.as_object().unwrap() {
            detail[name] = value.clone();
        }
        detail
    };
    let event = |event: &str, detail| (event.to_string(), "owner-id".to_string(), detail);
    let expected = [
        event("folder_create", detail(&folder, json!({}))),
        event(
            "file_upload",
            detail(&file, json!({"size": 10, "replaced": false})),
        ),
        event(
            "file_upload",
            detail(&file, json!({"size": 12, "replaced": true})),
        ),
        event("file_download", detail(&file, json!({"size": 12}))),
    ];
    assert_eq!(events, expected);
}

#[test]
fn files_only_go_over_the_connection_that_the_owner_opened() {
    let Some(host) = Host::start() else { return };
    let files = host.folder("files");
    let path = files.to_str().unwrap();
    let connections = || {
        let log = fs::read_to_string(host.root.join("sshd.log")).unwrap();
        log.matches("Connection from").count()
    };
    let before = connections();
    assert!(before > 0, "sshd logs connections");
    assert_eq!(host.look(path).status, 200);
    assert_eq!(host.upload(&files.join("x"), false, b"x").status, 200);
    assert_eq!(connections(), before);
    wait_until("the end of ssh", || host.side_commands() == 0);

    // The connection goes away, but the server has not noticed yet.
    let control = host.root.join("run/ctl").join(&host.session);
    fs::remove_file(&control).unwrap();
    drop(std::os::unix::net::UnixListener::bind(&control).unwrap());
    let asked = Instant::now();
    assert_eq!(host.look(path).problem(), (502, "lost"));
    assert_eq!(
        host.upload(&files.join("y"), false, b"y").problem(),
        (502, "lost")
    );
    assert!(
        asked.elapsed() < Duration::from_secs(5),
        "{:?}",
        asked.elapsed()
    );
    // Nobody knocked on the door of the host in the meantime.
    thread::sleep(Duration::from_millis(100));
    assert_eq!(connections(), before);
}

#[test]
fn a_host_that_waits_for_a_password_is_left_alone() {
    let more = "LogLevel VERBOSE\nPasswordAuthentication yes\nAuthorizedKeysFile none\n";
    let Some(mut host) = Host::open("internal-sftp", more) else {
        return;
    };
    let mut output = String::new();
    while !output.contains("password:") {
        if let tungstenite::Message::Binary(bytes) = host.terminal.read().unwrap() {
            output += &String::from_utf8_lossy(&bytes);
        }
    }
    let attempts = || {
        let log = fs::read_to_string(host.root.join("sshd.log")).unwrap();
        log.matches("Connection from").count()
    };
    let before = attempts();
    assert_eq!(host.look("/").problem(), (409, "sign-in"));
    let file = host.root.join("x");
    assert_eq!(host.upload(&file, false, b"x").problem(), (409, "sign-in"));
    assert_eq!(host.ask_download(&file).problem(), (409, "sign-in"));
    assert_eq!(attempts(), before);
}

#[test]
fn a_host_that_cannot_do_it_says_so() {
    let thread = |sftp: &'static str, more: &'static str, problem: (u16, &'static str)| {
        thread::spawn(move || {
            let Some(host) = Host::start_with(sftp, more) else {
                return;
            };
            let reply = host.look("/");
            assert_eq!(reply.problem(), problem, "{sftp}{more}: {}", reply.text());
        })
    };
    for thread in [
        thread("", "", (502, "no-sftp")),
        thread("/usr/lib/nowhere/sftp-server", "", (502, "no-sftp")),
        thread("internal-sftp", "MaxSessions 1\n", (502, "crowded")),
    ] {
        thread.join().unwrap();
    }
    // Words of the shell in front of the server get in the way of most programs, and so do
    // many complaints next to it.
    let Some(server) = sftp_server() else { return };
    let chatty = format!("echo 'Welcome!'; (yes noise | head -c 9000000 >&2) & exec {server}");
    let Some(host) = Host::start_with(&chatty, "") else {
        return;
    };
    let file = host.folder("files").join("file");
    let data = noise(5_000_000);
    assert_eq!(host.upload(&file, false, &data).status, 200);
    assert!(fs::read(&file).unwrap() == data);
}

/// A server with two browsers that are signed in, and a session of the first one on a
/// host that is this computer.
struct Host {
    root: PathBuf,
    sshd: Child,
    ssh_port: u16,
    server: Child,
    port: u16,
    session: String,
    terminal: tungstenite::WebSocket<TcpStream>,
}

impl Host {
    /// `None` when this computer lacks what it takes.
    fn start() -> Option<Self> {
        Self::start_with("internal-sftp", "LogLevel VERBOSE\n")
    }

    fn start_with(sftp: &str, more: &str) -> Option<Self> {
        let host = Self::open(sftp, more)?;
        let control = host.root.join("run/ctl").join(&host.session);
        wait_until("the sign-in to the host", || control.exists());
        Some(host)
    }

    /// The same, but the host may not have let anybody in yet. `more` goes before the other
    /// settings of `sshd`, where it counts.
    fn open(sftp: &str, more: &str) -> Option<Self> {
        if TOOLS.iter().any(|tool| which(tool).is_none()) {
            eprintln!("skipping a test with files; required system dependencies are missing");
            return None;
        }
        let root = PathBuf::from("/tmp").join(format!("pf-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        for name in ["host", "client"] {
            let mut keygen = Command::new("ssh-keygen");
            keygen.args(["-q", "-N", "", "-t", "ed25519", "-f"]);
            assert!(keygen.arg(root.join(name)).status().unwrap().success());
        }
        let ssh_port = common::free_port();
        let sftp = match sftp {
            "" => String::new(),
            sftp => format!("Subsystem sftp {sftp}\n"),
        };
        let config = format!(
            "{more}Port {ssh_port}\nListenAddress 127.0.0.1\nPidFile none\nHostKey {0}/host\n\
             AuthorizedKeysFile {0}/client.pub\nPasswordAuthentication no\n\
             KbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\n{sftp}",
            root.display(),
        );
        fs::write(root.join("sshd_config"), config).unwrap();
        let sshd = Command::new(which("sshd").unwrap())
            .args(["-D", "-e", "-f"])
            .arg(root.join("sshd_config"))
            .stdin(Stdio::null())
            .stderr(fs::File::create(root.join("sshd.log")).unwrap())
            .spawn()
            .unwrap();
        wait_until("sshd", || {
            TcpStream::connect(("127.0.0.1", ssh_port)).is_ok()
        });

        // The owner has seen the key of this host before.
        let key = fs::read_to_string(root.join("host.pub")).unwrap();
        fs::create_dir_all(root.join("data/ssh")).unwrap();
        fs::write(
            root.join("data/ssh/known_hosts"),
            format!("[127.0.0.1]:{ssh_port} {key}"),
        )
        .unwrap();
        let (server, port) = common::start_web(|| {
            let mut command = Command::new(env!("CARGO_BIN_EXE_portal"));
            command
                .arg("--state-dir")
                .arg(root.join("data"))
                .env("PORTAL_RUN_DIR", root.join("run"))
                .stdin(Stdio::null())
                .stdout(Stdio::null());
            command
        });
        sign_in(&root);
        let session = uuid::Uuid::new_v4().to_string();
        let terminal = open_terminal(&root, port, ssh_port, &session);
        Some(Self {
            root,
            sshd,
            ssh_port,
            server,
            port,
            session,
            terminal,
        })
    }

    fn folder(&self, name: &str) -> PathBuf {
        let folder = self.root.join(name);
        fs::create_dir(&folder).unwrap();
        folder
    }

    /// Send the start of a request. `more` is added to its headers.
    fn connect(&self, method: &str, url: &str, browser: Option<Browser>, more: &str) -> TcpStream {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let mut head =
            format!("{method} {url} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
        if let Some((cookie, key)) = browser {
            let origin = format!("http://portal.localhost:{}", self.port);
            head += &format!("Cookie: portal_web={cookie}\r\nOrigin: {origin}\r\n");
            if !key.is_empty() {
                head += &format!("X-Portal-Key: {key}\r\n");
            }
        }
        head += &format!("{more}\r\n");
        stream.write_all(head.as_bytes()).unwrap();
        stream
    }

    fn request(&self, method: &str, url: &str, browser: Option<Browser>, body: &[u8]) -> Reply {
        let more = format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        let mut stream = self.connect(method, url, browser, &more);
        // The server may have its answer ready before it has read everything.
        let _ = stream.write_all(body);
        Reply::read(stream)
    }

    fn look(&self, path: &str) -> Reply {
        let url = files_url(&self.session, &format!("?path={}", encode(path)));
        self.request("GET", &url, Some(BROWSER), b"")
    }

    /// Nobody has touched this browser for a while, or the passkey opened it again.
    fn set_lock(&self, browser: (&str, &str), after_minutes: Option<i64>) {
        let db = rusqlite::Connection::open(self.root.join("data/portal.db")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        let lock = "UPDATE web_sessions SET lock_after_minutes = ?1, active_at = NULL WHERE token_hash = ?2";
        let changed = db.execute(lock, rusqlite::params![after_minutes, hash(browser.0)]);
        assert_eq!(changed.unwrap(), 1);
    }

    fn upload(&self, path: &Path, replace: bool, data: &[u8]) -> Reply {
        let path = encode(path.to_str().unwrap());
        let url = files_url(&self.session, &format!("?path={path}&replace={replace}"));
        self.request("PUT", &url, Some(BROWSER), data)
    }

    fn ask_download(&self, path: &Path) -> Reply {
        let body = json!({"path": path.to_str().unwrap()}).to_string();
        let url = files_url(&self.session, "/download");
        self.request("POST", &url, Some(BROWSER), body.as_bytes())
    }

    /// Follow a link as a browser does: with the cookie and without the key.
    fn fetch(&self, url: &str, (cookie, _): Browser) -> Reply {
        let headers = format!("Cookie: portal_web={cookie}\r\nSec-Fetch-Site: same-origin\r\n");
        Reply::read(self.connect("GET", url, None, &headers))
    }

    /// How many `ssh` processes the server has next to its terminals, also ones that ended
    /// and that nobody asked how.
    fn side_commands(&self) -> usize {
        let tasks = fs::read_dir(format!("/proc/{}/task", self.server.id())).unwrap();
        tasks
            .filter_map(|task| fs::read_to_string(task.ok()?.path().join("children")).ok())
            .flat_map(|children| {
                let children = children.split_whitespace().map(String::from);
                children.collect::<Vec<_>>()
            })
            .filter_map(|child| fs::read_to_string(format!("/proc/{child}/comm")).ok())
            .filter(|name| name == "ssh\n")
            .count()
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        // SIGTERM, so that the server also ends its detached sessions.
        unsafe { libc::kill(self.server.id() as i32, libc::SIGTERM) };
        let start = Instant::now();
        while self.server.try_wait().is_ok_and(|status| status.is_none()) {
            if start.elapsed() > Duration::from_secs(10) {
                let _ = self.server.kill();
                let _ = self.server.wait();
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = self.sshd.kill();
        let _ = self.sshd.wait();
        // Folders that a test closed.
        let _ = Command::new("chmod")
            .args(["-R", "u+rwX"])
            .arg(&self.root)
            .status();
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn hash(secret: &str) -> String {
    use sha2::Digest;
    let hash = sha2::Sha256::digest(secret);
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sign_in(root: &Path) {
    let db = rusqlite::Connection::open(root.join("data/portal.db")).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let owner = "INSERT INTO users (id, username, created_at) VALUES ('owner-id', 'owner', '')";
    db.execute(owner, []).unwrap();
    for (token, key) in [BROWSER, OTHER] {
        db.execute(
            "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
             VALUES (?1, ?2, 'owner-id', '', '', '2999-01-01T00:00:00Z', '')",
            [hash(token), hash(key)],
        )
        .unwrap();
    }
}

/// Start a session, as a browser does.
fn open_terminal(
    root: &Path,
    port: u16,
    ssh_port: u16,
    session: &str,
) -> tungstenite::WebSocket<TcpStream> {
    use tungstenite::client::IntoClientRequest;
    let mut request = format!("ws://127.0.0.1:{port}/api/sessions/terminal")
        .into_client_request()
        .unwrap();
    for (name, value) in [
        ("cookie", format!("portal_web={}", BROWSER.0)),
        ("origin", format!("http://portal.localhost:{port}")),
        ("sec-websocket-protocol", format!("portal, {}", BROWSER.1)),
    ] {
        request.headers_mut().insert(name, value.parse().unwrap());
    }
    let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let (mut socket, _) = tungstenite::client(request, stream).unwrap();
    let start = json!({
        "session_id": session, "target_host": "127.0.0.1", "target_port": ssh_port,
        "target_user": user(), "cols": 80, "rows": 24,
        "private_key": fs::read_to_string(root.join("client")).unwrap(),
    });
    socket
        .send(tungstenite::Message::Text(start.to_string()))
        .unwrap();
    let reply = socket.read().unwrap().into_text().unwrap();
    assert!(reply.contains("started"), "{reply}");
    socket
}

struct Reply {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Reply {
    fn read(mut stream: TcpStream) -> Self {
        let mut all = Vec::new();
        if let Err(error) = stream.read_to_end(&mut all) {
            // The server may close a connection of which it did not read everything.
            assert_eq!(error.kind(), ErrorKind::ConnectionReset, "{error}");
        }
        let end = all.windows(4).position(|part| part == b"\r\n\r\n");
        let end = end.unwrap_or_else(|| panic!("no answer: {}", String::from_utf8_lossy(&all)));
        let mut body = all.split_off(end + 4);
        let head = String::from_utf8(all).unwrap();
        let mut lines = head.lines();
        let status = lines.next().unwrap()[9..12].parse().unwrap();
        let headers: HashMap<_, _> = lines
            .filter_map(|line| line.split_once(": "))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        if headers
            .get("transfer-encoding")
            .is_some_and(|kind| kind == "chunked")
        {
            body = unchunk(&body);
        }
        Self {
            status,
            headers,
            body,
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("{}", self.text()))
    }

    /// What went wrong, in the form that the web client works with.
    fn problem(&self) -> (u16, &'static str) {
        let answer = self.json();
        assert!(answer["error"].is_string(), "{answer}");
        let code = answer["code"].as_str().unwrap_or_default().to_string();
        (self.status, code.leak())
    }
}

fn unchunk(mut body: &[u8]) -> Vec<u8> {
    let mut whole = Vec::new();
    loop {
        let line = body.iter().position(|byte| *byte == b'\r').unwrap();
        let size = std::str::from_utf8(&body[..line]).unwrap();
        let size = usize::from_str_radix(size, 16).unwrap();
        if size == 0 {
            return whole;
        }
        whole.extend_from_slice(&body[line + 2..line + 2 + size]);
        body = &body[line + 2 + size + 2..];
    }
}

fn files_url(session: &str, rest: &str) -> String {
    format!("/api/sessions/{session}/files{rest}")
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'/' | b'.' | b'-' => char::from(byte).to_string(),
            byte if byte.is_ascii_alphanumeric() => char::from(byte).to_string(),
            byte => format!("%{byte:02X}"),
        })
        .collect()
}

/// Bytes that no compression and no mix-up survives.
fn noise(length: usize) -> Vec<u8> {
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut noise = Vec::with_capacity(length + 8);
    while noise.len() < length {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        noise.extend_from_slice(&state.to_le_bytes());
    }
    noise.truncate(length);
    noise
}

/// What an upload leaves behind when nobody cleans up.
fn leftovers(folder: &Path) -> Vec<String> {
    fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".portal"))
        .collect()
}

fn size_of(path: &Path) -> u64 {
    fs::metadata(path).map_or(0, |file| file.size())
}

fn wait_until(what: &str, is_so: impl Fn() -> bool) {
    let start = Instant::now();
    while !is_so() {
        assert!(start.elapsed() < Duration::from_secs(10), "no {what}");
        thread::sleep(Duration::from_millis(10));
    }
}

fn which(tool: &str) -> Option<PathBuf> {
    let output = Command::new("sh")
        .args(["-c", &format!("command -v {tool}")])
        .output()
        .unwrap();
    let path = String::from_utf8(output.stdout).unwrap();
    (!path.trim().is_empty()).then(|| path.trim().into())
}

/// OpenSSH's SFTP server as a program of its own, which can get something in front of it.
fn sftp_server() -> Option<String> {
    let beside = fs::canonicalize(which("sshd")?).ok()?;
    let beside = beside.parent()?.parent()?.join("libexec/sftp-server");
    let found = [
        beside.to_str()?,
        "/usr/lib/openssh/sftp-server",
        "/usr/libexec/openssh/sftp-server",
        "/usr/lib/ssh/sftp-server",
    ]
    .into_iter()
    .find(|path| Path::new(path).exists())
    .map(String::from);
    if found.is_none() {
        eprintln!("skipping a part; there is no sftp-server");
    }
    found
}

fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

fn user() -> String {
    std::env::var("USER").unwrap_or_else(|_| "runner".to_string())
}

/// The home folder that sshd knows, which HOME need not be.
fn home() -> String {
    let output = Command::new("sh")
        .args(["-c", &format!("getent passwd {} | cut -d: -f6", user())])
        .output()
        .unwrap();
    let home = String::from_utf8(output.stdout).unwrap();
    let home = fs::canonicalize(home.trim()).unwrap();
    home.to_str().unwrap().to_string()
}
