//! What the server learned about hosts by connecting to them: their system and when
//! somebody last connected. It belongs to an address, not to an entry in the owner's
//! list, so every browser has it, also for a host that was added a moment ago.
use super::*;

/// The lines of `/etc/os-release` that tell which system it is.
const RELEASE_KEYS: [&str; 3] = ["ID=", "ID_LIKE=", "PRETTY_NAME="];
const MAX_RELEASE_LINE_BYTES: usize = 200;

pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/hosts/facts", get(list))
}

pub(super) const TABLE: &str = "
    CREATE TABLE IF NOT EXISTS host_facts (
        user_id TEXT NOT NULL,
        target_user TEXT NOT NULL,
        target_host TEXT NOT NULL,
        target_port INTEGER NOT NULL,
        uname TEXT,
        node TEXT,
        os_release TEXT,
        connected_at TEXT,
        PRIMARY KEY (user_id, target_user, target_host, target_port)
    );";

#[derive(Debug, Serialize, PartialEq, Eq)]
struct Fact {
    target_user: String,
    target_host: String,
    target_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    uname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    os_release: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    connected_at: Option<String>,
}

/// Whose facts, and about which address.
#[derive(Clone)]
pub(super) struct About {
    user_id: String,
    user: String,
    host: String,
    port: u16,
}

impl About {
    pub(super) fn new(user_id: &str, start: &WebTerminalStart) -> Self {
        Self {
            user_id: user_id.to_string(),
            user: start.target_user.clone(),
            // The same machine in another spelling is the same machine.
            host: start.target_host.to_ascii_lowercase(),
            port: start.target_port,
        }
    }
}

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    let facts = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| load(&db, &user_id));
    match facts {
        Ok(facts) => Json(json!({"api_version": 2, "facts": facts})).into_response(),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

fn load(db: &Connection, user_id: &str) -> Result<Vec<Fact>> {
    let facts = db
        .prepare(
            "SELECT target_user, target_host, target_port, uname, node, os_release, connected_at
             FROM host_facts WHERE user_id = ?1 ORDER BY target_host, target_port, target_user",
        )?
        .query_map([user_id], |row| {
            Ok(Fact {
                target_user: row.get(0)?,
                target_host: row.get(1)?,
                target_port: row.get(2)?,
                uname: row.get(3)?,
                node: row.get(4)?,
                os_release: row.get(5)?,
                connected_at: row.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(facts)
}

/// Somebody started a new session on this address.
pub(super) fn connected(state: &AppState, about: &About) {
    note(state, about, "connected_at", &[&Utc::now().to_rfc3339()]);
}

/// The host said what system it runs, and what it calls itself.
pub(super) fn system(state: &AppState, about: &About, found: &TargetOsDetection) {
    let release = found.os_release.as_deref().map(short_release);
    note(
        state,
        about,
        "uname, node, os_release",
        &[
            &found.uname,
            &found.node.clone().unwrap_or_default(),
            &release.unwrap_or_default(),
        ],
    );
}

fn short_release(text: &str) -> String {
    text.lines()
        .filter(|line| RELEASE_KEYS.iter().any(|key| line.starts_with(key)))
        .filter(|line| line.len() <= MAX_RELEASE_LINE_BYTES)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Nothing depends on this, so a failure only goes to the log of the service.
fn note(state: &AppState, about: &About, columns: &'static str, values: &[&String]) {
    let saved = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| save(&db, about, columns, values));
    match saved {
        Ok(()) => drop(state.live.send(LiveEvent::Facts)),
        Err(error) => eprintln!("Portal could not remember a host: {error:#}"),
    }
}

fn save(db: &Connection, about: &About, columns: &'static str, values: &[&String]) -> Result<()> {
    let names: Vec<&str> = columns.split(", ").collect();
    let places = (5..5 + names.len())
        .map(|at| format!("?{at}"))
        .collect::<Vec<_>>()
        .join(", ");
    let updates = names
        .iter()
        .map(|name| format!("{name} = excluded.{name}"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut all: Vec<&dyn rusqlite::ToSql> =
        vec![&about.user_id, &about.user, &about.host, &about.port];
    all.extend(values.iter().map(|value| *value as &dyn rusqlite::ToSql));
    db.execute(
        &format!(
            "INSERT INTO host_facts (user_id, target_user, target_host, target_port, {columns})
             VALUES (?1, ?2, ?3, ?4, {places})
             ON CONFLICT (user_id, target_user, target_host, target_port) DO UPDATE SET {updates}"
        ),
        all.as_slice(),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    fn start(host: &str, port: u16) -> WebTerminalStart {
        serde_json::from_value(json!({
            "session_id": Uuid::new_v4(), "target_host": host, "target_port": port,
            "target_user": "john", "cols": 80, "rows": 24,
        }))
        .unwrap()
    }

    #[test]
    fn a_host_keeps_what_was_learned_before() {
        let state = test_state();
        let mut live = state.live.subscribe();
        let about = About::new("owner", &start("Web.Example.Net", 22));
        let release = "NAME=\"Debian GNU/Linux\"\nID=debian\nHOME_URL=\"https://www.debian.org/\"\nPRETTY_NAME=\"Debian GNU/Linux 13 (trixie)\"\n";
        system(
            &state,
            &about,
            &TargetOsDetection {
                uname: "Linux".into(),
                node: Some("srv-17".into()),
                os_release: Some(release.into()),
            },
        );
        connected(&state, &about);
        assert!(matches!(live.try_recv(), Ok(LiveEvent::Facts)));

        let facts = load(&state.db.lock().unwrap(), "owner").unwrap();
        let [fact] = facts.as_slice() else {
            panic!("{facts:?}")
        };
        assert_eq!(fact.target_host, "web.example.net");
        assert_eq!(fact.uname.as_deref(), Some("Linux"));
        assert_eq!(fact.node.as_deref(), Some("srv-17"));
        assert_eq!(
            fact.os_release.as_deref(),
            Some("ID=debian\nPRETTY_NAME=\"Debian GNU/Linux 13 (trixie)\"")
        );
        assert!(fact.connected_at.is_some());
        assert!(
            load(&state.db.lock().unwrap(), "somebody else")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn ports_are_different_hosts_and_a_new_answer_replaces_the_old_one() {
        let state = test_state();
        for (port, uname) in [(22, "Linux"), (2222, "FreeBSD"), (22, "Darwin")] {
            let found = TargetOsDetection {
                uname: uname.into(),
                node: None,
                os_release: None,
            };
            system(
                &state,
                &About::new("owner", &start("10.0.0.12", port)),
                &found,
            );
        }
        let facts = load(&state.db.lock().unwrap(), "owner").unwrap();
        let systems: Vec<_> = facts
            .iter()
            .map(|fact| (fact.target_port, fact.uname.as_deref().unwrap()))
            .collect();
        assert_eq!(systems, [(22, "Darwin"), (2222, "FreeBSD")]);
    }

    #[test]
    fn a_strange_release_file_stays_small() {
        let long = format!("ID={}\nID_LIKE=debian\n", "x".repeat(5000));
        assert_eq!(short_release(&long), "ID_LIKE=debian");
        assert_eq!(short_release("nothing here"), "");
    }
}
