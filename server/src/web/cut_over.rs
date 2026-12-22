//! Moves the data of Portal Hub to Portal, once.
//!
//! Portal Hub also served a desktop and an Android app. What only they used goes: their
//! logins, their settings, remote desktops, and what hosts and the vault kept for them.
//! After that nothing else in Portal has to know about it.
use super::*;

/// `PRAGMA user_version` of a database that is done.
const DONE: i64 = 1;

const HOST_FIELDS: [&str; 11] = [
    "id",
    "name",
    "hostname",
    "port",
    "username",
    "auth",
    "group_id",
    "notes",
    "tags",
    "created_at",
    "updated_at",
];
const GROUP_FIELDS: [&str; 4] = ["id", "name", "parent_id", "created_at"];

pub(super) fn from_portal_hub(db: &Connection) -> Result<()> {
    if db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? >= DONE {
        return Ok(());
    }
    db.execute_batch(
        "DROP TABLE IF EXISTS auth_codes;
         DROP TABLE IF EXISTS access_tokens;
         DROP TABLE IF EXISTS refresh_tokens;
         DROP TABLE IF EXISTS vault_enrollments;
         DROP TABLE IF EXISTS android_pairing_sessions;",
    )?;
    split_profiles(db)?;
    db.execute("DELETE FROM sync_services WHERE service = 'settings'", [])?;
    let users = db
        .prepare("SELECT DISTINCT user_id FROM sync_services")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for user_id in users {
        // The other name of a key that was in the vault twice.
        let mut renamed = HashMap::new();
        update(db, &user_id, "vault", |vault| renamed = clean_vault(vault))?;
        update(db, &user_id, "hosts", |hosts| clean_hosts(hosts, &renamed))?;
    }
    db.pragma_update(None, "user_version", DONE)?;
    Ok(())
}

/// Everything was in one row too, and in very old versions only there. Move what has no
/// row of its own yet, with its revision.
fn split_profiles(db: &Connection) -> Result<()> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(());
    }
    let profiles = db
        .prepare("SELECT user_id, revision, profile, vault, updated_at FROM profiles")?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (user_id, revision, profile, vault, updated_at) in profiles {
        let mut payloads: HashMap<String, Value> = serde_json::from_str(&profile)?;
        payloads.insert("vault".to_string(), serde_json::from_str(&vault)?);
        for service in SYNC_SERVICES {
            let Some(payload) = payloads.get(service) else {
                continue;
            };
            db.execute(
                "INSERT OR IGNORE INTO sync_services (user_id, service, revision, payload, tombstones, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    user_id,
                    service,
                    revision,
                    serde_json::to_string(payload)?,
                    serde_json::to_string(&default_tombstones())?,
                    updated_at
                ],
            )?;
        }
    }
    db.execute("DROP TABLE profiles", [])?;
    Ok(())
}

/// Change what a service holds. It gets a new revision, so open browsers read it again.
fn update(
    db: &Connection,
    user_id: &str,
    service: &str,
    change: impl FnOnce(&mut Value),
) -> Result<()> {
    let row: Option<String> = db
        .query_row(
            "SELECT payload FROM sync_services WHERE user_id = ?1 AND service = ?2",
            [user_id, service],
            |row| row.get(0),
        )
        .optional()?;
    let Some(row) = row else { return Ok(()) };
    let before: Value = serde_json::from_str(&row)?;
    let mut payload = before.clone();
    change(&mut payload);
    if payload != before {
        db.execute(
            "UPDATE sync_services SET payload = ?1, revision = ?2 WHERE user_id = ?3 AND service = ?4",
            params![
                serde_json::to_string(&payload)?,
                Uuid::new_v4().to_string(),
                user_id,
                service
            ],
        )?;
    }
    Ok(())
}

fn text<'a>(item: &'a Value, field: &str) -> Option<&'a str> {
    item.get(field)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// Remote desktops go, and so do the fields of hosts and groups that only the apps knew.
fn clean_hosts(payload: &mut Value, renamed: &HashMap<String, String>) {
    if let Some(hosts) = payload.get_mut("hosts").and_then(Value::as_array_mut) {
        hosts.retain(|host| text(host, "protocol") != Some("vnc"));
        for host in hosts.iter_mut().filter_map(Value::as_object_mut) {
            host.retain(|field, value| HOST_FIELDS.contains(&field.as_str()) && !value.is_null());
            let auth = clean_auth(host.get("auth").unwrap_or(&Value::Null), renamed);
            host.insert("auth".into(), auth);
        }
    }
    if let Some(groups) = payload.get_mut("groups").and_then(Value::as_array_mut) {
        for group in groups.iter_mut().filter_map(Value::as_object_mut) {
            group.retain(|field, value| GROUP_FIELDS.contains(&field.as_str()) && !value.is_null());
        }
    }
}

/// A browser has no key files and no SSH agent: those hosts use the default key. The
/// server's questions come in the terminal, like a password.
fn clean_auth(auth: &Value, renamed: &HashMap<String, String>) -> Value {
    match (text(auth, "type"), text(auth, "vault_key_id")) {
        (Some("public_key"), Some(id)) => {
            json!({"type": "public_key", "vault_key_id": renamed.get(id).map_or(id, String::as_str)})
        }
        (Some("password" | "keyboard_interactive"), _) => json!({"type": "password"}),
        _ => json!({"type": "agent"}),
    }
}

/// The passwords of remote desktops go. A key that the desktop app encrypted and that the
/// web client encrypted again was there twice, because each opened its own entry. One
/// stays: under the ID that hosts name, as the passkey opens it. Returns the IDs that are
/// gone, each with the one that stands for it now.
fn clean_vault(payload: &mut Value) -> HashMap<String, String> {
    let mut renamed = HashMap::new();
    if let Some(payload) = payload.as_object_mut() {
        payload.remove("secrets");
    }
    let Some(keys) = payload.get_mut("keys").and_then(Value::as_array_mut) else {
        return renamed;
    };
    for entry in std::mem::take(keys) {
        let first = text(&entry, "fingerprint").and_then(|fingerprint| {
            keys.iter()
                .position(|key| text(key, "fingerprint") == Some(fingerprint))
        });
        // Only the web client gave such names, so nothing else is taken for a second entry.
        let again = text(&entry, "name").is_some_and(|name| name.ends_with(" (browser)"));
        let (Some(first), true) = (first, again) else {
            keys.push(entry);
            continue;
        };
        if let (Some(gone), Some(kept)) = (text(&entry, "id"), text(&keys[first], "id")) {
            renamed.insert(gone.to_string(), kept.to_string());
        }
        for field in ["encryption", "updated_at"] {
            keys[first][field] = entry[field].clone();
        }
    }
    renamed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn old_database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        init_db(&db).unwrap();
        db.pragma_update(None, "user_version", 0).unwrap();
        db
    }

    fn put(db: &Connection, service: &str, payload: Value) {
        db.execute(
            "INSERT INTO sync_services VALUES ('owner', ?1, 'old', ?2, '[]', '')",
            [service, &payload.to_string()],
        )
        .unwrap();
    }

    fn get(db: &Connection, service: &str) -> Option<(String, Value)> {
        db.query_row(
            "SELECT revision, payload FROM sync_services WHERE service = ?1",
            [service],
            |row| Ok((row.get(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .unwrap()
        .map(|(revision, payload)| (revision, serde_json::from_str(&payload).unwrap()))
    }

    #[test]
    fn hosts_keep_what_a_browser_uses_and_remote_desktops_go() {
        let db = old_database();
        let host = |id: &str, auth: Value| {
            json!({"id": id, "name": id, "hostname": "a.example", "port": 22, "username": "john",
                "protocol": "ssh", "auth": auth, "agent_forwarding": true, "port_forwards": [{"id": "f"}],
                "jump_host_id": "bastion", "hub_routing": "hub", "detected_os": "debian", "notes": null,
                "tags": ["web"], "group_id": "g", "created_at": "c", "updated_at": "u"})
        };
        let mut tv = host("tv", json!({"type": "agent"}));
        tv["protocol"] = "vnc".into();
        put(
            &db,
            "hosts",
            json!({
                "hosts": [
                    host("key", json!({"type": "public_key", "key_path": null, "vault_key_id": "k"})),
                    host("file", json!({"type": "public_key", "key_path": "~/.ssh/id"})),
                    tv,
                    host("questions", json!({"type": "keyboard_interactive"})),
                    host("agent", json!({"type": "agent"})),
                ],
                "groups": [{"id": "g", "name": "Web", "parent_id": null, "collapsed": true, "created_at": "c"}],
            }),
        );
        from_portal_hub(&db).unwrap();
        let (revision, payload) = get(&db, "hosts").unwrap();
        assert_ne!(revision, "old");
        let clean = |id: &str, auth: Value| {
            json!({"id": id, "name": id, "hostname": "a.example", "port": 22, "username": "john", "auth": auth,
                "tags": ["web"], "group_id": "g", "created_at": "c", "updated_at": "u"})
        };
        assert_eq!(
            payload,
            json!({
                "hosts": [
                    clean("key", json!({"type": "public_key", "vault_key_id": "k"})),
                    clean("file", json!({"type": "agent"})),
                    clean("questions", json!({"type": "password"})),
                    clean("agent", json!({"type": "agent"})),
                ],
                "groups": [{"id": "g", "name": "Web", "created_at": "c"}],
            })
        );
    }

    #[test]
    fn a_key_that_was_there_twice_is_there_once_and_opens_with_the_passkey() {
        let db = old_database();
        let key = |id: &str, name: &str, print: &str, encryption: &str| json!({"id": id, "name": name, "fingerprint": print, "encryption": encryption, "updated_at": encryption});
        put(
            &db,
            "vault",
            json!({
                "keys": [
                    key("1", "laptop", "SHA256:a", "desktop"),
                    key("2", "only desktop", "SHA256:b", "desktop"),
                    key("3", "laptop (browser)", "SHA256:a", "before a reset"),
                    key("4", "laptop (browser)", "SHA256:a", "passkey"),
                    // Two keys that somebody added are not ours to merge, whatever they are.
                    key("5", "copy", "SHA256:b", "passkey"),
                    key("6", "new (browser)", "SHA256:c", "passkey"),
                ],
                "secrets": [{"id": "tv"}],
            }),
        );
        let named =
            |id: &str| json!({"id": id, "auth": {"type": "public_key", "vault_key_id": id}});
        put(
            &db,
            "hosts",
            json!({"hosts": [named("1"), named("4"), named("5")]}),
        );
        from_portal_hub(&db).unwrap();
        assert_eq!(
            get(&db, "vault").unwrap().1,
            json!({"keys": [
                key("1", "laptop", "SHA256:a", "passkey"),
                key("2", "only desktop", "SHA256:b", "desktop"),
                key("5", "copy", "SHA256:b", "passkey"),
                key("6", "new (browser)", "SHA256:c", "passkey"),
            ]})
        );
        let hosts = get(&db, "hosts").unwrap().1;
        let used: Vec<_> = (0..3)
            .map(|at| &hosts["hosts"][at]["auth"]["vault_key_id"])
            .collect();
        assert_eq!(used, ["1", "1", "5"]);
    }

    #[test]
    fn it_happens_once_and_leaves_what_is_fine_or_damaged() {
        let db = old_database();
        put(&db, "settings", json!({"theme": "nord"}));
        put(
            &db,
            "snippets",
            json!({"snippets": [{"id": "s", "description": null}]}),
        );
        put(&db, "vault", json!({"keys": "damaged"}));
        from_portal_hub(&db).unwrap();
        assert_eq!(get(&db, "settings"), None);
        let snippets = json!({"snippets": [{"id": "s", "description": null}]});
        assert_eq!(get(&db, "snippets"), Some(("old".into(), snippets)));
        let vault = json!({"keys": "damaged"});
        assert_eq!(get(&db, "vault"), Some(("old".into(), vault)));
        // From now on a field with such a name is somebody's own.
        put(
            &db,
            "hosts",
            json!({"hosts": [{"id": "1", "protocol": "vnc"}]}),
        );
        init_db(&db).unwrap();
        assert_eq!(get(&db, "hosts").unwrap().0, "old");
    }
}
