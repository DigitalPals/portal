//! The owner's passkeys and signed-in browsers, for the settings page.
//!
//! A login that was stolen can use Portal for as long as it lasts, but it must not be
//! able to stay: adding a passkey, removing one and weakening the lock need a passkey
//! that confirms them (see [`lock`]). Every change checks that inside its own
//! transaction, so two browsers at the same moment can't get around a rule together.
use super::*;
use login::{Refusal, change};
use names::Device;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/account", get(overview))
        .route("/api/account/passkeys/start", post(add_start))
        .route("/api/account/passkeys/finish", post(add_finish))
        .route(
            "/api/account/passkeys/:id",
            delete(remove_passkey).patch(rename_passkey),
        )
        .route("/api/account/browsers/:id", delete(sign_browser_out))
        .route("/api/account/lock", put(set_lock))
}

/// What the owner sees about a passkey that was there before passkeys had names.
const UNNAMED: &str = "Passkey";

#[derive(Debug, Serialize)]
struct Overview {
    passkeys: Vec<ListedPasskey>,
    browsers: Vec<ListedBrowser>,
    lock: LockSetting,
}

#[derive(Debug, Serialize)]
struct ListedPasskey {
    id: String,
    name: String,
    created_at: String,
    last_used_at: Option<String>,
    /// It has a copy of the vault's secret.
    opens_vault: bool,
    /// How browsers know it. Whoever can open the sign-in page gets this too.
    credential_id: String,
    /// It signed in here.
    this: bool,
}

#[derive(Debug, Serialize)]
struct ListedBrowser {
    id: String,
    name: String,
    created_at: String,
    last_seen_at: String,
    /// It needs a passkey before it shows anything.
    locked: bool,
    this: bool,
}

#[derive(Debug, Serialize)]
struct LockSetting {
    /// `None` when this browser never locks.
    after_minutes: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct RenameRequest {
    name: String,
}

#[derive(Debug, Deserialize)]
struct LockRequest {
    /// A number or `null`. Not an `Option`: then a missing value would mean never.
    after_minutes: Value,
}

async fn overview(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    Ok(browser::private(Json(load(&db, &login)?)))
}

fn load(db: &Connection, login: &Login) -> Result<Overview> {
    let (made_by, after_minutes): (Option<String>, Option<i64>) = db.query_row(
        "SELECT passkey_id, lock_after_minutes FROM web_sessions WHERE token_hash = ?1",
        [&login.token_hash],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let opens = vault_openers(db, &login.user_id)?;
    let mut passkeys = Vec::new();
    for (id, passkey) in owner::load_passkeys(db, &login.user_id)? {
        let (name, created_at, last_used_at): (String, String, Option<String>) = db.query_row(
            "SELECT name, created_at, last_used_at FROM passkeys WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let credential_id = vault_passkeys::credential_id(&passkey);
        passkeys.push(ListedPasskey {
            this: made_by.as_ref() == Some(&id),
            opens_vault: opens.contains(&credential_id),
            name: Some(name)
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| UNNAMED.to_string()),
            id,
            created_at,
            last_used_at,
            credential_id,
        });
    }
    passkeys.sort_by(|a, b| a.created_at.cmp(&b.created_at));

    let rows = db
        .prepare(
            "SELECT token_hash, id, user_agent, installed, touch, created_at, last_seen_at
             FROM web_sessions WHERE user_id = ?1 AND expires_at > ?2",
        )?
        .query_map([&login.user_id, &Utc::now().to_rfc3339()], |row| {
            let device = Device {
                installed: row.get(3)?,
                touch: row.get(4)?,
            };
            let user_agent: String = row.get(2)?;
            Ok((
                row.get::<_, String>(0)?,
                ListedBrowser {
                    id: row.get(1)?,
                    name: names::browser(&user_agent, device),
                    created_at: row.get(5)?,
                    last_seen_at: row.get(6)?,
                    locked: false,
                    this: false,
                },
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut browsers = Vec::new();
    for (token_hash, listed) in rows {
        browsers.push(ListedBrowser {
            locked: lock::is_locked(db, &token_hash)?,
            this: token_hash == login.token_hash,
            ..listed
        });
    }
    // This one first, then the one that was used last.
    browsers.sort_by(|a, b| (b.this, &b.last_seen_at).cmp(&(a.this, &a.last_seen_at)));
    Ok(Overview {
        passkeys,
        browsers,
        lock: LockSetting { after_minutes },
    })
}

/// The passkeys that have a copy of the vault's secret, by the ID that browsers use.
fn vault_openers(db: &Connection, user_id: &str) -> Result<Vec<String>> {
    Ok(db
        .prepare("SELECT credential_id FROM vault_passkeys WHERE user_id = ?1")?
        .query_map([user_id], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?)
}

fn require(confirmed: bool) -> Result<(), Refusal> {
    confirmed.then_some(()).ok_or(Refusal::Unconfirmed)
}

async fn add_start(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    change(&state, &login, |_, confirmed| require(confirmed))?;
    Ok(browser::private(Json(owner::add_start(&state, &login)?)))
}

async fn add_finish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<owner::AddFinishRequest>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    let user_agent = browser::user_agent(&headers);
    let added = change(&state, &login, |db, confirmed| {
        // Before the ceremony is used up: after confirming again, the passkey that the
        // browser has just made is still good.
        require(confirmed)?;
        owner::add_finish(&state, db, &login, request, &user_agent)
    })?;
    Ok(browser::private(Json(added)))
}

async fn rename_passkey(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(request): Json<RenameRequest>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    let name = owner::valid_passkey_name(&request.name)?;
    change(&state, &login, |db, _| {
        let renamed = db.execute(
            "UPDATE passkeys SET name = ?1 WHERE id = ?2 AND user_id = ?3",
            [&name, &id, &login.user_id],
        )?;
        if renamed == 0 {
            return Err(Refusal::NotFound(NO_PASSKEY));
        }
        audit_db(db, "passkey_renamed", Some(&login.user_id), json!({}))?;
        Ok(())
    })?;
    Ok(Json(json!({"id": id, "name": name})).into_response())
}

const NO_PASSKEY: &str = "This passkey is not there any more.";

async fn remove_passkey(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    change(&state, &login, |db, confirmed| {
        require(confirmed)?;
        remove(db, &login.user_id, &id)
    })?;
    state.logins_ended.send_replace(());
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// Take a passkey away, with everything that rested on it.
fn remove(db: &Connection, user_id: &str, id: &str) -> Result<(), Refusal> {
    let passkeys = owner::load_passkeys(db, user_id)?;
    let Some((_, passkey)) = passkeys.iter().find(|(known, _)| known == id) else {
        return Err(Refusal::NotFound(NO_PASSKEY));
    };
    if passkeys.len() < 2 {
        return Err(Refusal::Conflict(
            "This is your only passkey. Add another one first.",
        ));
    }
    let credential_id = vault_passkeys::credential_id(passkey);
    let opens = vault_openers(db, user_id)?;
    let is_last_opener = opens.contains(&credential_id)
        && !passkeys.iter().any(|(other, passkey)| {
            other != id && opens.contains(&vault_passkeys::credential_id(passkey))
        });
    let vault = &load_sync_v2_db(db, user_id)?["vault"];
    if is_last_opener && vault_passkeys::holds_entries(&vault.payload) {
        return Err(Refusal::Conflict(
            "Only this passkey opens your vault. Let another one open it first.",
        ));
    }

    db.execute("DELETE FROM passkeys WHERE id = ?1", [id])?;
    db.execute(
        "DELETE FROM vault_passkeys WHERE user_id = ?1 AND credential_id = ?2",
        [user_id, &credential_id],
    )?;
    // The logins it made. Some from version 0.7 do not say which passkey that was, so
    // they could be from this one too.
    db.execute(
        "DELETE FROM web_sessions WHERE user_id = ?1 AND (passkey_id = ?2 OR passkey_id IS NULL)",
        [user_id, id],
    )?;
    // In other logins its word no longer counts: what it opened locks again, and what it
    // confirmed is not confirmed. Else a thief could still add a passkey with it.
    db.execute(
        "UPDATE web_sessions SET active_at = NULL, confirmed_at = NULL
         WHERE user_id = ?1 AND confirmed_by = ?2",
        [user_id, id],
    )?;
    audit_db(db, "passkey_removed", Some(user_id), json!({}))?;
    Ok(())
}

async fn sign_browser_out(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    change(&state, &login, |db, _| {
        let ended = db.execute(
            "DELETE FROM web_sessions WHERE id = ?1 AND user_id = ?2",
            [&id, &login.user_id],
        )?;
        if ended == 0 {
            return Err(Refusal::NotFound("This browser is not signed in any more."));
        }
        let detail = json!({"client_id": "portal-web", "from_another_browser": true});
        audit_db(db, "logout", Some(&login.user_id), detail)?;
        Ok(())
    })?;
    state.logins_ended.send_replace(());
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn set_lock(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<LockRequest>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    let after_minutes = change(&state, &login, |db, confirmed| {
        lock::choose(db, &login, &request.after_minutes, confirmed)
    })?;
    Ok(Json(LockSetting { after_minutes }).into_response())
}

/// Columns that came with passkeys and browsers in the settings. A new database gets
/// them here as well, so there is only one way that they come about.
pub(super) fn upgrade(db: &Connection) -> Result<()> {
    let has_column = |table: &str, column: &str| -> Result<bool> {
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            [table, column],
            |row| row.get(0),
        )?)
    };
    if !has_column("passkeys", "name")? {
        db.execute(
            "ALTER TABLE passkeys ADD COLUMN name TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !has_column("web_sessions", "id")? {
        db.execute_batch(
            "-- For the owner's list. Never the token or a hash of it.
             ALTER TABLE web_sessions ADD COLUMN id TEXT NOT NULL DEFAULT '';
             -- The passkey that signed in, and the one that confirmed or opened it last.
             ALTER TABLE web_sessions ADD COLUMN passkey_id TEXT;
             ALTER TABLE web_sessions ADD COLUMN confirmed_by TEXT;
             ALTER TABLE web_sessions ADD COLUMN confirmed_at TEXT;
             -- When somebody used it last. Without it, a login with a lock is locked.
             ALTER TABLE web_sessions ADD COLUMN active_at TEXT;
             -- NULL is never.
             ALTER TABLE web_sessions ADD COLUMN lock_after_minutes INTEGER;
             ALTER TABLE web_sessions ADD COLUMN lock_chosen INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE web_sessions ADD COLUMN installed INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE web_sessions ADD COLUMN touch INTEGER NOT NULL DEFAULT 0;",
        )?;
    }

    // Logins that 0.7 made, also when somebody went back to it for a while. A single
    // passkey made all of them. With more of them nobody knows.
    db.execute(
        "UPDATE web_sessions SET passkey_id = (SELECT MIN(id) FROM passkeys)
         WHERE id = '' AND (SELECT COUNT(*) FROM passkeys) = 1",
        [],
    )?;
    let logins = db
        .prepare("SELECT token_hash, user_agent FROM web_sessions WHERE id = ''")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (token_hash, user_agent) in logins {
        // Phones and tablets lock from now on. Nobody knows when they were used last, so
        // they ask for the passkey once.
        let lock = names::is_handheld(&user_agent).then_some(lock::HANDHELD_MINUTES);
        db.execute(
            "UPDATE web_sessions SET id = ?1, lock_after_minutes = ?2 WHERE token_hash = ?3",
            params![Uuid::new_v4().to_string(), lock, token_hash],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use browser::tests::{json, leave, sign_in_with, whoami};
    use lock::tests::{computer, confirmed, lock, opened, owned};
    use owner::SetupMode;
    use owner::tests::{Authenticator, authenticator, count, mint, new_passkey, register, server};

    async fn answer(response: Result<Response, Refusal>) -> (StatusCode, Value) {
        let response = response.into_response();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 1 << 20).await;
        let body = body.unwrap();
        (status, serde_json::from_slice(&body).unwrap_or_default())
    }

    async fn account(state: &AppState, headers: &HeaderMap) -> Value {
        let (status, body) = answer(overview(State(state.clone()), headers.clone()).await).await;
        assert_eq!(status, StatusCode::OK);
        body
    }

    async fn start_adding(state: &AppState, headers: &HeaderMap) -> (StatusCode, Value) {
        answer(add_start(State(state.clone()), headers.clone()).await).await
    }

    async fn finish_adding(
        state: &AppState,
        headers: &HeaderMap,
        made: Value,
    ) -> (StatusCode, Value) {
        let body = Json(serde_json::from_value(made).unwrap());
        answer(add_finish(State(state.clone()), headers.clone(), body).await).await
    }

    async fn take_away(state: &AppState, headers: &HeaderMap, id: &Value) -> (StatusCode, Value) {
        let id = AxumPath(id.as_str().unwrap().to_string());
        answer(remove_passkey(State(state.clone()), headers.clone(), id).await).await
    }

    async fn sign_out_other(
        state: &AppState,
        headers: &HeaderMap,
        id: &Value,
    ) -> (StatusCode, Value) {
        let id = AxumPath(id.as_str().unwrap().to_string());
        answer(sign_browser_out(State(state.clone()), headers.clone(), id).await).await
    }

    /// Confirms with the first passkey and adds another one. Returns its ID as well.
    async fn add(
        state: &AppState,
        headers: &HeaderMap,
        first: &mut Authenticator,
        name: &str,
    ) -> (Authenticator, Value) {
        confirmed(state, headers, first).await;
        let (_, start) = start_adding(state, headers).await;
        let mut second = authenticator();
        let mut made = new_passkey(start, &mut second).unwrap();
        made["name"] = name.into();
        let (status, added) = finish_adding(state, headers, made).await;
        assert_eq!((status, &added["name"]), (StatusCode::OK, &json!(name)));
        (second, added["id"].clone())
    }

    fn is_signed_in(state: &AppState, headers: &HeaderMap) -> bool {
        authenticated_user(state, headers).is_ok()
    }

    fn assert_needs_passkey(answer: (StatusCode, Value)) {
        assert_eq!(answer.0, StatusCode::FORBIDDEN, "{}", answer.1);
        assert_eq!(answer.1["code"], "confirm");
    }

    fn passkeys(state: &AppState) -> i64 {
        count(state, "SELECT COUNT(*) FROM passkeys")
    }

    #[tokio::test]
    async fn the_owner_sees_passkeys_and_browsers_and_no_secret_of_them() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15";
        let phone = sign_in_with(&state, &mut device, iphone, json!({"installed": true})).await;
        lock(&state, &phone);
        let seen = account(&state, &headers).await;
        let passkeys = seen["passkeys"].as_array().unwrap();
        assert_eq!(passkeys.len(), 1);
        assert_eq!(passkeys[0]["name"], "Passkey");
        assert_eq!(passkeys[0]["this"], true);
        assert_eq!(passkeys[0]["opens_vault"], false);
        assert!(passkeys[0]["last_used_at"].is_string());
        let browsers = seen["browsers"].as_array().unwrap();
        let about = |at: usize| {
            let browser = &browsers[at];
            (
                browser["name"].as_str().unwrap(),
                &browser["this"],
                &browser["locked"],
            )
        };
        assert_eq!(about(0), ("Chrome on Linux", &json!(true), &json!(false)));
        let app = "Safari on iPhone, installed app";
        assert_eq!(about(1), (app, &json!(false), &json!(true)));
        assert_eq!(seen["lock"], json!({"after_minutes": null}));

        // Nothing in it helps to sign in: no halves of a login, no hashes of them.
        let text = seen.to_string();
        for headers in [&headers, &phone] {
            let cookie = headers["cookie"]
                .to_str()
                .unwrap()
                .split_once('=')
                .unwrap()
                .1;
            let key = headers["x-portal-key"].to_str().unwrap();
            for secret in [cookie, key, &token_hash(cookie), &token_hash(key)] {
                assert!(!text.contains(secret));
            }
        }
        let locked = overview(State(state.clone()), phone.clone()).await;
        assert_eq!(answer(locked).await.0, StatusCode::LOCKED);
    }

    #[tokio::test]
    async fn a_stolen_login_can_not_add_or_remove_a_passkey() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let (_, spare) = add(&state, &headers, &mut device, "Spare").await;
        // The thief has a login of his own, or a copy of one a while later.
        let stolen = computer(&state, &mut device).await;
        assert_needs_passkey(start_adding(&state, &stolen).await);
        assert_needs_passkey(take_away(&state, &stolen, &spare).await);
        // The owner starts to add one. Only the owner's own browser can finish that.
        let (_, start) = start_adding(&state, &headers).await;
        let made = new_passkey(start, &mut authenticator()).unwrap();
        assert_needs_passkey(finish_adding(&state, &stolen, made.clone()).await);
        confirmed(&state, &stolen, &mut device).await;
        let (status, _) = finish_adding(&state, &stolen, made.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(passkeys(&state), 2);
        // Nor without any login.
        let nobody = start_adding(&state, &HeaderMap::new()).await;
        assert_eq!(nobody.0, StatusCode::UNAUTHORIZED);
    }

    /// Else a copy of a phone's login would only have to wait until the owner unlocks the phone.
    #[tokio::test]
    async fn opening_a_locked_browser_confirms_nothing() {
        let (state, mut device) = owned();
        let phone = "Mozilla/5.0 (Linux; Android 10; K) Chrome/131.0.0.0 Mobile Safari/537.36";
        let headers = sign_in_with(&state, &mut device, phone, json!({"touch": true})).await;
        // What was confirmed before the lock is over as well.
        confirmed(&state, &headers, &mut device).await;
        lock(&state, &headers);
        assert_eq!(start_adding(&state, &headers).await.0, StatusCode::LOCKED);
        confirmed(&state, &headers, &mut device).await;
        assert!(is_signed_in(&state, &headers));
        assert_needs_passkey(start_adding(&state, &headers).await);
        let never = Json(LockRequest {
            after_minutes: Value::Null,
        });
        let weaker = set_lock(State(state.clone()), headers.clone(), never).await;
        assert_needs_passkey(answer(weaker).await);
        // Asked for while it is open, the passkey confirms.
        confirmed(&state, &headers, &mut device).await;
        assert_eq!(start_adding(&state, &headers).await.0, StatusCode::OK);
        // The page can lock by its own clock while a copy of the login keeps it open here.
        opened(&state, &headers, &mut device).await;
        assert!(is_signed_in(&state, &headers));
        assert_needs_passkey(start_adding(&state, &headers).await);
    }

    #[tokio::test]
    async fn a_new_passkey_signs_in_and_waits_for_a_late_confirmation() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        confirmed(&state, &headers, &mut device).await;
        let (_, start) = start_adding(&state, &headers).await;
        assert_eq!(
            start["public_key"]["publicKey"]["extensions"]["prf"],
            json!({})
        );
        let excluded = &start["public_key"]["publicKey"]["excludeCredentials"];
        assert_eq!(excluded.as_array().unwrap().len(), 1);
        let mut second = authenticator();
        let mut made = new_passkey(start, &mut second).unwrap();
        // Five minutes go by while the owner looks for a security key.
        let forget = "UPDATE web_sessions SET confirmed_at = NULL";
        state.db.lock().unwrap().execute(forget, []).unwrap();
        assert_needs_passkey(finish_adding(&state, &headers, made.clone()).await);
        confirmed(&state, &headers, &mut device).await;
        for name in ["x".repeat(61), "line\nbreak".to_string()] {
            made["name"] = name.into();
            let (status, _) = finish_adding(&state, &headers, made.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
        made["name"] = "  ".into();
        let (status, added) = finish_adding(&state, &headers, made.clone()).await;
        assert_eq!(status, StatusCode::OK);
        let name = added["name"].as_str().unwrap();
        assert!(name.starts_with("Chrome on Linux, "), "{name}");
        // Once. And the same passkey is not there twice.
        let (status, _) = finish_adding(&state, &headers, made).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(passkeys(&state), 2);

        let elsewhere = computer(&state, &mut second).await;
        let seen = account(&state, &elsewhere).await;
        let this = |at: usize| seen["passkeys"][at]["this"].clone();
        assert_eq!((this(0), this(1)), (json!(false), json!(true)));

        let rename = |id: &str, name: &str| {
            let request = Json(RenameRequest { name: name.into() });
            let id = AxumPath(id.to_string());
            rename_passkey(State(state.clone()), headers.clone(), id, request)
        };
        let id = added["id"].as_str().unwrap();
        let (status, body) = answer(rename(id, " YubiKey ").await).await;
        assert_eq!((status, &body["name"]), (StatusCode::OK, &json!("YubiKey")));
        assert_eq!(
            account(&state, &headers).await["passkeys"][1]["name"],
            "YubiKey"
        );
        let status = async |id, name| answer(rename(id, name).await).await.0;
        assert_eq!(status(id, " ").await, StatusCode::BAD_REQUEST);
        assert_eq!(status("nothing", "a").await, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn removing_a_passkey_ends_what_rested_on_it_and_nothing_else() {
        let (state, mut first) = owned();
        let desktop = computer(&state, &mut first).await;
        let (mut second, spare) = add(&state, &desktop, &mut first, "Spare").await;
        let laptop = computer(&state, &mut first).await;
        let theirs = computer(&state, &mut second).await;
        // The second passkey opened a locked browser of the first and confirmed another.
        let phone = computer(&state, &mut first).await;
        lock(&state, &phone);
        confirmed(&state, &phone, &mut second).await;
        confirmed(&state, &laptop, &mut second).await;
        let browser = authenticated_login(&state, &theirs).unwrap();
        let open = browser.over(&state);
        tokio::pin!(open);
        assert!(
            timeout(Duration::from_millis(100), &mut open)
                .await
                .is_err()
        );

        confirmed(&state, &desktop, &mut first).await;
        let (status, _) = take_away(&state, &desktop, &spare).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        timeout(Duration::from_secs(1), &mut open).await.unwrap();
        assert!(!is_signed_in(&state, &theirs));
        assert!(is_signed_in(&state, &desktop) && is_signed_in(&state, &laptop));
        // Its word no longer counts: locked again, and nothing is confirmed.
        assert_eq!(json(whoami(&state, &phone).await).await["locked"], true);
        assert_needs_passkey(start_adding(&state, &laptop).await);
        // It neither signs in nor confirms.
        let start = owner::login_start(&state, "").unwrap();
        assert!(owner::tests::answer(start, &mut second).is_err());
        let (status, _) = take_away(&state, &desktop, &spare).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_browser_that_removes_its_own_passkey_goes_with_it() {
        let (state, mut first) = owned();
        let headers = computer(&state, &mut first).await;
        let own = account(&state, &headers).await["passkeys"][0]["id"].clone();
        confirmed(&state, &headers, &mut first).await;
        // Not the only one.
        let (status, body) = take_away(&state, &headers, &own).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["error"].as_str().unwrap().contains("only passkey"));

        let (mut second, _) = add(&state, &headers, &mut first, "Spare").await;
        let halfway = owner::login_start(&state, "").unwrap();
        let (status, _) = take_away(&state, &headers, &own).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(!is_signed_in(&state, &headers));
        // Neither does a sign-in that had begun before.
        let late = owner::tests::answer(halfway, &mut first).unwrap();
        let late = serde_json::from_value(late).unwrap();
        assert!(owner::login_finish(&state, late, |_, _| Ok(())).is_err());
        assert!(is_signed_in(&state, &computer(&state, &mut second).await));
    }

    /// Gives a passkey its copy of the vault's secret, as the web client does.
    fn open_vault(state: &AppState, id: &Value) {
        let db = state.db.lock().unwrap();
        let owner = owner::load_owner(&db).unwrap().unwrap().id;
        let all = owner::load_passkeys(&db, &owner).unwrap();
        let (_, passkey) = all.iter().find(|(known, _)| known == id).unwrap();
        db.execute(
            "INSERT INTO vault_passkeys VALUES (?1, ?2, 'secret', 'sealed', '')",
            [&owner, &vault_passkeys::credential_id(passkey)],
        )
        .unwrap();
    }

    #[tokio::test]
    async fn the_last_passkey_that_opens_a_full_vault_stays() {
        let (state, mut first) = owned();
        let headers = computer(&state, &mut first).await;
        let own = account(&state, &headers).await["passkeys"][0]["id"].clone();
        open_vault(&state, &own);
        let (_, spare) = add(&state, &headers, &mut first, "Spare").await;
        let fill = |keys: Value| {
            let owner = authenticated_user(&state, &headers).unwrap().0;
            let current = load_sync_v2(&state, &owner).unwrap()["vault"].clone();
            let put = SyncV2ServicePut {
                expected_revision: current.revision,
                payload: json!({"keys": keys}),
                tombstones: json!([]),
            };
            let services = HashMap::from([("vault".to_string(), put)]);
            save_sync_v2(&state, &owner, SyncV2PutRequest { services }).unwrap();
        };
        fill(json!([{"id": "a"}]));
        let (status, body) = take_away(&state, &headers, &own).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["error"].as_str().unwrap().contains("opens your vault"));
        // One that does not open it can go, but it stays here for the next part.
        let opens = |seen: &Value, at: usize| seen["passkeys"][at]["opens_vault"].clone();
        let seen = account(&state, &headers).await;
        assert_eq!(
            (opens(&seen, 0), opens(&seen, 1)),
            (json!(true), json!(false))
        );

        open_vault(&state, &spare);
        let copies = || count(&state, "SELECT COUNT(*) FROM vault_passkeys");
        assert_eq!(copies(), 2);
        let (status, _) = take_away(&state, &headers, &own).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        // Its copy of the secret is gone too.
        assert_eq!(copies(), 1);
    }

    #[tokio::test]
    async fn an_empty_vault_holds_no_passkey_back() {
        let (state, mut first) = owned();
        let headers = computer(&state, &mut first).await;
        let own = account(&state, &headers).await["passkeys"][0]["id"].clone();
        open_vault(&state, &own);
        add(&state, &headers, &mut first, "Spare").await;
        let (status, _) = take_away(&state, &headers, &own).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn another_browser_can_be_signed_out() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let lost = computer(&state, &mut device).await;
        let kept = computer(&state, &mut device).await;
        let id = account(&state, &lost).await["browsers"][0]["id"].clone();
        let browser = authenticated_login(&state, &lost).unwrap();
        let open = browser.over(&state);
        tokio::pin!(open);
        assert!(
            timeout(Duration::from_millis(100), &mut open)
                .await
                .is_err()
        );
        let (status, _) = sign_out_other(&state, &headers, &id).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        timeout(Duration::from_secs(1), &mut open).await.unwrap();
        assert!(!is_signed_in(&state, &lost));
        assert!(is_signed_in(&state, &headers) && is_signed_in(&state, &kept));
        let (status, _) = sign_out_other(&state, &headers, &id).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let left = account(&state, &headers).await;
        assert_eq!(left["browsers"].as_array().unwrap().len(), 2);
        // A locked browser can't do that to others.
        lock(&state, &kept);
        let ours = left["browsers"][0]["id"].clone();
        let (status, _) = sign_out_other(&state, &kept, &ours).await;
        assert_eq!(status, StatusCode::LOCKED);
        leave(&state, &kept, false).await;
        assert!(is_signed_in(&state, &headers));
    }

    #[test]
    fn a_lock_without_a_time_is_no_lock_setting() {
        assert!(serde_json::from_value::<LockRequest>(json!({})).is_err());
        let never: LockRequest = serde_json::from_value(json!({"after_minutes": null})).unwrap();
        assert!(never.after_minutes.is_null());
    }

    #[tokio::test]
    async fn two_browsers_can_not_remove_the_last_two_passkeys_together() {
        for _ in 0..10 {
            let (state, mut first) = owned();
            let desktop = computer(&state, &mut first).await;
            let (mut second, spare) = add(&state, &desktop, &mut first, "Spare").await;
            let laptop = computer(&state, &mut second).await;
            let own = account(&state, &desktop).await["passkeys"][0]["id"].clone();
            confirmed(&state, &desktop, &mut first).await;
            confirmed(&state, &laptop, &mut second).await;
            let barrier = std::sync::Barrier::new(2);
            // Each removes the passkey of the other.
            let removed = thread::scope(|scope| {
                [(&desktop, &spare), (&laptop, &own)]
                    .map(|(headers, id)| {
                        let (state, barrier) = (&state, &barrier);
                        scope.spawn(move || {
                            let login = authenticated_login(state, headers).unwrap();
                            barrier.wait();
                            change(state, &login, |db, confirmed| {
                                require(confirmed)?;
                                remove(db, &login.user_id, id.as_str().unwrap())
                            })
                            .is_ok()
                        })
                    })
                    .map(|browser| browser.join().unwrap())
            });
            assert_eq!(removed.iter().filter(|done| **done).count(), 1);
            assert_eq!(passkeys(&state), 1);
            assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 1);
        }
    }

    /// What 0.7.0 made, with a passkey for each name and these browsers.
    fn database_of_0_7(passkeys: &[&str], browsers: &[(&str, &str)]) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
               password_hash TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
             CREATE TABLE web_sessions (token_hash TEXT PRIMARY KEY, key_hash TEXT NOT NULL,
               user_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
               expires_at TEXT NOT NULL, user_agent TEXT NOT NULL);
             CREATE TABLE passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
               passkey TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT);
             INSERT INTO users (id, username, created_at) VALUES ('owner', 'owner', '');
             PRAGMA user_version = 1;",
        )
        .unwrap();
        for id in passkeys {
            db.execute(
                "INSERT INTO passkeys VALUES (?1, 'owner', '{}', '', NULL)",
                [id],
            )
            .unwrap();
        }
        for (token, user_agent) in browsers {
            db.execute(
                "INSERT INTO web_sessions VALUES (?1, ?2, 'owner', '2026-12-01T00:00:00Z',
                   '2026-12-01T00:00:00Z', '2999-01-01T00:00:00Z', ?3)",
                [&token_hash(token), &token_hash("key"), *user_agent],
            )
            .unwrap();
        }
        db
    }

    #[tokio::test]
    async fn everybody_stays_signed_in_after_the_update() {
        let android = "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0";
        let linux = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
        let db = database_of_0_7(&["only"], &[("phone", android), ("desktop", linux)]);
        init_db(&db).unwrap();
        let rows = |db: &Connection| -> Vec<(String, Option<String>, Option<i64>)> {
            db.prepare(
                "SELECT id, passkey_id, lock_after_minutes FROM web_sessions ORDER BY user_agent",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
        };
        let first = rows(&db);
        let only = Some("only".to_string());
        assert_eq!((&first[0].1, first[0].2), (&only, Some(60)));
        assert_eq!((&first[1].1, first[1].2), (&only, None));
        assert!(Uuid::parse_str(&first[0].0).is_ok() && first[0].0 != first[1].0);
        // Again changes nothing.
        init_db(&db).unwrap();
        assert_eq!(rows(&db), first);
        // Somebody went back to 0.7, signed in there, and updated again.
        let tablet = "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
             VALUES ('tablet', '', 'owner', '', '', '2999-01-01T00:00:00Z', 'A tablet with Android')";
        db.execute(tablet, []).unwrap();
        init_db(&db).unwrap();
        let again = rows(&db);
        assert!(first.iter().all(|row| again.contains(row)));
        let late = again.iter().find(|row| !first.contains(row)).unwrap();
        assert!(Uuid::parse_str(&late.0).is_ok());
        assert_eq!((&late.1, late.2), (&only, Some(60)));

        let mut state = server();
        state.db = Arc::new(Mutex::new(db));
        let headers = |token: &str| {
            let cookie = format!("__Host-portal_web={token}");
            let mut headers = HeaderMap::new();
            for (name, value) in [
                ("cookie", cookie.as_str()),
                ("x-portal-key", "key"),
                ("origin", owner::tests::ORIGIN),
            ] {
                headers.insert(name, value.parse().unwrap());
            }
            headers
        };
        // Nobody knows when the phone was used last, so it asks for the passkey once.
        assert!(is_signed_in(&state, &headers("desktop")));
        let phone = whoami(&state, &headers("phone")).await;
        assert_eq!(phone.status(), StatusCode::OK);
        assert_eq!(json(phone).await["locked"], true);
    }

    #[tokio::test]
    async fn old_logins_of_nobody_knows_which_passkey_go_when_one_is_removed() {
        let db = database_of_0_7(&["one", "two"], &[("old", "Firefox")]);
        init_db(&db).unwrap();
        let unknown = "SELECT COUNT(*) FROM web_sessions WHERE passkey_id IS NULL";
        let count: i64 = db.query_row(unknown, [], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);

        let (state, mut first) = owned();
        let old = computer(&state, &mut first).await;
        let desktop = computer(&state, &mut first).await;
        let sql = "UPDATE web_sessions SET passkey_id = NULL";
        state.db.lock().unwrap().execute(sql, []).unwrap();
        // The one that confirms something shows its passkey, and from then on it is known.
        let (_, spare) = add(&state, &desktop, &mut first, "Spare").await;
        assert_eq!(account(&state, &desktop).await["passkeys"][0]["this"], true);
        let (status, _) = take_away(&state, &desktop, &spare).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(is_signed_in(&state, &desktop) && !is_signed_in(&state, &old));
    }

    #[tokio::test]
    async fn setup_links_still_add_a_passkey_and_name_it() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let link = mint(&state, SetupMode::Add, None).unwrap();
        register(&state, &mut authenticator(), &link).unwrap();
        let seen = account(&state, &headers).await;
        let names = seen["passkeys"].as_array().unwrap().iter();
        assert_eq!(names.filter(|item| item["name"] == "Passkey").count(), 2);
        assert!(is_signed_in(&state, &headers));
    }
}
