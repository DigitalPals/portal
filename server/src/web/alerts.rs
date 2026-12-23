//! Messages to the owner's devices when a terminal needs them (Web Push).
//!
//! A browser asks its maker's push service for an address and gives that to Portal. What
//! Portal sends there only that browser can read. An address belongs to the login that
//! brought it: when the login ends, in whatever way, the database drops both together.
use super::*;
use activity::What;
use axum::extract::rejection::JsonRejection;
use push::{Address, ServerKey, Subscriber};

mod outbox;
mod post;
mod push;
pub(super) use outbox::{Alert, start};

pub(super) const TABLES: &str = "
    CREATE TABLE IF NOT EXISTS alert_devices (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        events TEXT NOT NULL,
        created_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS alert_devices_end_with_their_login
    AFTER DELETE ON web_sessions BEGIN
        DELETE FROM alert_devices WHERE token_hash = OLD.token_hash;
    END;
    CREATE TABLE IF NOT EXISTS alert_key (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        private_key TEXT NOT NULL
    );";

const NO_OUTPUT: &str = "This server keeps no output of terminals, so it can't see when a program needs you. \
     The PORTAL_LOGGING_MODE setting on the server decides that.";
const MAX_WAITING: usize = 30;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/alerts", get(overview))
        .route("/api/alerts/device", put(save))
        .route("/api/alerts/device/:id", delete(remove))
        .route("/api/alerts/test", post(test))
}

/// What a device wants to hear about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Events {
    /// A program needs the owner, is done or has failed, or asks for a notification itself.
    #[serde(default = "yes")]
    attention: bool,
    /// A command that ran for a while has ended.
    #[serde(default = "yes")]
    commands: bool,
    #[serde(default)]
    bell: bool,
}

fn yes() -> bool {
    true
}

impl Default for Events {
    fn default() -> Self {
        Self {
            attention: true,
            commands: true,
            bell: false,
        }
    }
}

impl Events {
    fn include(self, what: What) -> bool {
        match what {
            What::Bell => self.bell,
            What::CommandEnded => self.commands,
            What::Notice | What::Done | What::Failed | What::Blocked => self.attention,
        }
    }
}

#[derive(Debug, Deserialize)]
struct SaveRequest {
    /// As the browser writes it: `PushSubscription.toJSON()`.
    subscription: Subscription,
    #[serde(default)]
    events: Events,
}

#[derive(Debug, Deserialize)]
struct Subscription {
    endpoint: String,
    keys: SubscriptionKeys,
}

#[derive(Debug, Deserialize)]
struct SubscriptionKeys {
    p256dh: String,
    auth: String,
}

#[derive(Debug, Serialize)]
struct ListedDevice {
    id: String,
    name: String,
    created_at: String,
    this: bool,
    events: Events,
}

fn unavailable() -> Option<&'static str> {
    (crate::configured_logging_mode() == crate::LoggingMode::Disabled).then_some(NO_OUTPUT)
}

/// Run `work` on the database for whoever sent the request.
#[allow(clippy::result_large_err)]
fn for_login<T>(
    state: &AppState,
    headers: &HeaderMap,
    work: impl FnOnce(&Connection, &Login) -> Result<T>,
) -> std::result::Result<T, Response> {
    let login = authenticated_login(state, headers)?;
    state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| work(&db, &login))
        .map_err(|error| json_error(StatusCode::INTERNAL_SERVER_ERROR, error))
}

async fn overview(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let found = for_login(&state, &headers, |db, login| {
        Ok((
            server_key(db)?.public_text()?,
            devices(db, login, Utc::now())?,
            signed_in_at(db, login)?,
        ))
    });
    let (public_key, devices, signed_in_at) = match found {
        Ok(found) => found,
        Err(response) => return response,
    };
    let mut answer = json!({
        "available": unavailable().is_none(),
        "public_key": public_key,
        "signed_in_at": signed_in_at,
        "devices": devices,
    });
    if let Some(reason) = unavailable() {
        answer["reason"] = reason.into();
    }
    browser::private(Json(answer))
}

async fn save(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: std::result::Result<Json<SaveRequest>, JsonRejection>,
) -> Response {
    if let Err(response) = authenticated_login(&state, &headers) {
        return response;
    }
    let request = match request {
        Ok(Json(request)) => request,
        Err(rejection) => return json_error(rejection.status(), anyhow!(rejection.body_text())),
    };
    if let Some(reason) = unavailable() {
        return json_error(StatusCode::CONFLICT, anyhow!(reason));
    }
    // An address or a key that does not work would only fail later, when nobody looks.
    let Subscription { endpoint, keys } = &request.subscription;
    let checked =
        Address::parse(endpoint).and_then(|_| Subscriber::parse(&keys.p256dh, &keys.auth));
    if let Err(error) = checked {
        return json_error(StatusCode::BAD_REQUEST, error);
    }
    let saved = for_login(&state, &headers, |db, login| {
        save_device(db, login, &request, Utc::now())?;
        let all = devices(db, login, Utc::now())?;
        Ok(all.into_iter().find(|device| device.this))
    });
    match saved {
        Ok(Some(device)) => browser::private(Json(json!({ "device": device }))),
        // The login ended in the meantime.
        Ok(None) => browser::signed_out(),
        Err(response) => response,
    }
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let removed = for_login(&state, &headers, |db, login| {
        let removed = db.execute(
            "DELETE FROM alert_devices WHERE id = ?1 AND user_id = ?2",
            [&id, &login.user_id],
        )?;
        if removed > 0 {
            let detail = json!({ "device_id": id });
            audit_db(db, "alert_device_remove", Some(&login.user_id), detail)?;
        }
        Ok(removed > 0)
    });
    match removed {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, anyhow!("this device gets no alerts")),
        Err(response) => response,
    }
}

/// Send one alert to the browser that asks, and tell it how that went.
async fn test(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let device = for_login(&state, &headers, |db, login| {
        device_of(db, "token_hash", &login.token_hash)
    });
    let device = match device {
        Ok(Some(device)) => device,
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                anyhow!("alerts are off on this device"),
            );
        }
        Err(response) => return response,
    };
    let message = json!({"title": "Portal", "body": "Alerts work on this device."});
    let sent = tokio::task::spawn_blocking(move || {
        let post = post::Post::new()?;
        outbox::send(&state, &post, &device, &message, Uuid::nil(), true)
    });
    match sent.await.map_err(Into::into).and_then(|sent| sent) {
        Ok(outbox::Outcome::Sent) => StatusCode::NO_CONTENT.into_response(),
        Ok(outbox::Outcome::Gone) => json_error(
            StatusCode::GONE,
            anyhow!("this browser no longer takes alerts from Portal. Turn them on again"),
        ),
        Ok(outbox::Outcome::Failed { why, .. }) => {
            json_error(StatusCode::BAD_GATEWAY, anyhow!(why))
        }
        Err(error) => json_error(StatusCode::BAD_GATEWAY, error),
    }
}

/// Made once. Browsers tie their address to it, so another one would end all alerts.
fn server_key(db: &Connection) -> Result<ServerKey> {
    let saved = || {
        db.query_row("SELECT private_key FROM alert_key", [], |row| {
            row.get::<_, String>(0)
        })
        .optional()
    };
    if let Some(key) = saved()? {
        return ServerKey::from_text(&key);
    }
    db.execute(
        "INSERT OR IGNORE INTO alert_key (id, private_key) VALUES (1, ?1)",
        [ServerKey::generate()?.to_text()?],
    )?;
    ServerKey::from_text(&saved()?.context("the key for alerts was not saved")?)
}

fn devices(db: &Connection, login: &Login, now: DateTime<Utc>) -> Result<Vec<ListedDevice>> {
    let devices = db
        .prepare(
            "SELECT alert_devices.id, alert_devices.token_hash, alert_devices.created_at, events,
                 user_agent, installed, touch
             FROM alert_devices JOIN web_sessions USING (token_hash)
             WHERE alert_devices.user_id = ?1 AND expires_at > ?2
             ORDER BY alert_devices.created_at",
        )?
        .query_map([&login.user_id, &now.to_rfc3339()], |row| {
            let device = names::Device {
                installed: row.get(5)?,
                touch: row.get(6)?,
            };
            Ok(ListedDevice {
                id: row.get(0)?,
                this: row.get::<_, String>(1)? == login.token_hash,
                created_at: row.get(2)?,
                events: serde_json::from_str(&row.get::<_, String>(3)?).unwrap_or_default(),
                name: names::browser(&row.get::<_, String>(4)?, device),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(devices)
}

/// A browser that signed in again after its alerts were turned on lost them with its old
/// login. One that did not had them turned off by the owner.
fn signed_in_at(db: &Connection, login: &Login) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT created_at FROM web_sessions WHERE token_hash = ?1",
            [&login.token_hash],
            |row| row.get(0),
        )
        .optional()?)
}

fn save_device(
    db: &Connection,
    login: &Login,
    request: &SaveRequest,
    now: DateTime<Utc>,
) -> Result<()> {
    let Subscription { endpoint, keys } = &request.subscription;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    // The same browser under a login that it no longer uses. It would hear everything twice.
    tx.execute(
        "DELETE FROM alert_devices WHERE endpoint = ?1 AND token_hash <> ?2",
        [endpoint, &login.token_hash],
    )?;
    let is_new: bool = tx.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM alert_devices WHERE token_hash = ?1)",
        [&login.token_hash],
        |row| row.get(0),
    )?;
    // Only while the login is there, or nothing would ever take the device away.
    let saved = tx.execute(
        "INSERT INTO alert_devices (id, token_hash, user_id, endpoint, p256dh, auth, events, created_at)
         SELECT ?1, token_hash, user_id, ?3, ?4, ?5, ?6, ?7 FROM web_sessions WHERE token_hash = ?2
         ON CONFLICT (token_hash) DO UPDATE SET endpoint = excluded.endpoint,
             p256dh = excluded.p256dh, auth = excluded.auth, events = excluded.events",
        params![
            Uuid::new_v4().to_string(),
            login.token_hash,
            endpoint,
            keys.p256dh,
            keys.auth,
            serde_json::to_string(&request.events)?,
            now.to_rfc3339(),
        ],
    )?;
    if is_new && saved > 0 {
        let service = Address::parse(endpoint)?.host;
        let detail = json!({ "push_service": service });
        audit_db(&tx, "alert_device_add", Some(&login.user_id), detail)?;
    }
    tx.commit()?;
    Ok(())
}

/// A browser that gets alerts, with what is needed to send it one.
struct Device {
    id: String,
    user_id: String,
    token_hash: String,
    endpoint: String,
    p256dh: String,
    auth: String,
}

/// `None` as well when its login has expired. `column` is one of the unique ones.
fn device_of(db: &Connection, column: &'static str, value: &str) -> Result<Option<Device>> {
    let device = db
        .query_row(
            &format!(
                "SELECT id, user_id, token_hash, endpoint, p256dh, auth
                 FROM alert_devices WHERE {column} = ?1"
            ),
            [value],
            |row| {
                Ok(Device {
                    id: row.get(0)?,
                    user_id: row.get(1)?,
                    token_hash: row.get(2)?,
                    endpoint: row.get(3)?,
                    p256dh: row.get(4)?,
                    auth: row.get(5)?,
                })
            },
        )
        .optional()?;
    match device {
        Some(device) if lock::is_signed_in(db, &device.token_hash)? => Ok(Some(device)),
        _ => Ok(None),
    }
}

/// Whether this browser has to show the passkey again before it sees anything. When that is
/// not clear it does.
fn is_locked(db: &Connection, device: &Device) -> bool {
    lock::is_locked(db, &device.token_hash).unwrap_or(true)
}

/// The title of an alert is the name of the terminal, always. So a program can say what it
/// likes, but not that it is another one.
fn terminal_name(db: &Connection, state_dir: &Path, user_id: &str, session_id: Uuid) -> String {
    let Ok(Some(session)) = load_session_metadata(state_dir, session_id) else {
        return "Portal".into();
    };
    if let Some(name) = session.display_name {
        return name;
    }
    let services = load_sync_v2_db(db, user_id).unwrap_or_default();
    let hosts = services.get("hosts").map(|hosts| &hosts.payload["hosts"]);
    let is_target = |host: &&Value| {
        host["hostname"] == session.target_host.as_str()
            && host["port"] == session.target_port
            && host["username"] == session.target_user.as_str()
    };
    hosts
        .and_then(Value::as_array)
        .and_then(|hosts| hosts.iter().find(is_target)?["name"].as_str())
        .map_or(session.target_host.clone(), str::to_string)
}

#[cfg(test)]
mod tests;
