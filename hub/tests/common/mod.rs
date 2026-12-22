use std::io::{self, BufRead, BufReader};
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::thread;

pub fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

/// Start `portal-hub web` on a free port. `command` holds the arguments that come
/// before `web`.
///
/// The Hub itself says when it listens. Connecting to the port proves nothing:
/// another test, or a process it is just starting, may be holding it.
pub fn start_web(command: impl Fn() -> Command) -> (Child, u16) {
    let mut log = String::new();
    for _ in 0..5 {
        let port = free_port();
        let mut server = command()
            .args(["web", "--bind", &format!("127.0.0.1:{port}")])
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stderr = BufReader::new(server.stderr.take().unwrap());
        log.clear();
        while stderr.read_line(&mut log).unwrap() > 0 {
            if log.contains("Portal Hub web listening on") {
                // Read on, or the Hub blocks once the pipe is full.
                thread::spawn(move || io::copy(&mut stderr, &mut io::stderr()));
                return (server, port);
            }
        }
        server.wait().unwrap();
        // Somebody else took the port in the meantime.
        if !log.contains("failed to bind") {
            break;
        }
    }
    panic!("web server exited at startup: {log}");
}
