//! Who sent a request, and for terminals and event streams: until when.
//!
//! A socket outlives the request that opened it, so it must notice when its login
//! ends. Everything that ends logins signals `AppState::logins_ended`. Only then,
//! and once a minute for logins that expire, does an open socket ask the database.
use super::*;

const RECHECK_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub(super) struct Login {
    pub(super) user_id: String,
    pub(super) username: String,
    pub(super) credential: Credential,
}

/// The hash of what the request proved itself with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Credential {
    /// The access token of an OAuth client.
    Bearer(String),
    /// The session token of a browser.
    Browser(String),
}

impl Login {
    /// Returns when this login has ended: at once when it already has.
    pub(super) async fn over(&self, state: &AppState) {
        self.over_with(state, RECHECK_INTERVAL).await;
    }

    async fn over_with(&self, state: &AppState, recheck_interval: Duration) {
        // Before the first look, so that nothing ends unseen in between.
        let mut ended = state.logins_ended.subscribe();
        while self.is_valid(state) {
            tokio::select! {
                _ = ended.changed() => {}
                () = tokio::time::sleep(recheck_interval) => {}
            }
        }
    }

    /// When in doubt it is not: a client that is still signed in connects again.
    fn is_valid(&self, state: &AppState) -> bool {
        state.db.lock().is_ok_and(|db| match &self.credential {
            // An app replaces its access token every day and keeps its terminals, so
            // an expired token is fine here. A passkey reset removes it.
            Credential::Bearer(token_hash) => db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM access_tokens WHERE token_hash = ?1)",
                    [token_hash],
                    |row| row.get(0),
                )
                .unwrap_or(false),
            Credential::Browser(token_hash) => {
                browser::is_valid(&db, token_hash, Utc::now()).unwrap_or(false)
            }
        })
    }
}

/// The owner behind a request.
#[allow(clippy::result_large_err)]
pub(super) fn authenticated_user(
    state: &AppState,
    headers: &HeaderMap,
) -> std::result::Result<(String, String), Response> {
    authenticated_login(state, headers).map(|login| (login.user_id, login.username))
}

#[allow(clippy::result_large_err)]
pub(super) fn authenticated_login(
    state: &AppState,
    headers: &HeaderMap,
) -> std::result::Result<Login, Response> {
    let unauthorized = |message| json_error(StatusCode::UNAUTHORIZED, anyhow!("{message}"));
    let failed = |message| json_error(StatusCode::INTERNAL_SERVER_ERROR, anyhow!("{message}"));
    let Some(header) = headers.get(axum::http::header::AUTHORIZATION) else {
        return browser::cookie_login(state, headers)
            .unwrap_or_else(|| Err(unauthorized("missing bearer token")));
    };
    let Ok(value) = header.to_str() else {
        return Err(unauthorized("invalid authorization header"));
    };
    let Some(token) = value.strip_prefix("Bearer ") else {
        return Err(unauthorized("invalid authorization scheme"));
    };
    let hash = token_hash(token);
    let db = state
        .db
        .lock()
        .map_err(|_| failed("database lock failed"))?;
    let row = db
        .query_row(
            "SELECT users.id, users.username, access_tokens.expires_at FROM access_tokens JOIN users ON users.id = access_tokens.user_id WHERE access_tokens.token_hash = ?1",
            [&hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        )
        .optional()
        .map_err(|_| failed("token lookup failed"))?;
    let Some((user_id, username, expires_at)) = row else {
        return Err(unauthorized("invalid bearer token"));
    };
    if DateTime::parse_from_rfc3339(&expires_at)
        .map(|date| date.with_timezone(&Utc) < Utc::now())
        .unwrap_or(true)
    {
        return Err(unauthorized("expired bearer token"));
    }
    Ok(Login {
        user_id,
        username,
        credential: Credential::Bearer(hash),
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    const SOON: Duration = Duration::from_secs(1);

    #[tokio::test]
    async fn an_apps_terminals_outlive_its_access_token_but_not_a_reset() {
        let state = test_state();
        let user_id = Uuid::new_v4();
        let token = {
            let db = state.db.lock().unwrap();
            insert_user(&db, user_id, "owner", "").unwrap();
            issue_tokens(&db, &user_id.to_string(), DESKTOP_CLIENT_ID)
                .unwrap()
                .access_token
        };
        let mut headers = HeaderMap::new();
        let bearer = format!("Bearer {token}");
        headers.insert("authorization", bearer.parse().unwrap());
        let login = authenticated_login(&state, &headers).unwrap();
        assert_eq!(login.credential, Credential::Bearer(token_hash(&token)));

        let expire = "UPDATE access_tokens SET expires_at = '2020-01-01T00:00:00Z'";
        state.db.lock().unwrap().execute(expire, []).unwrap();
        assert!(authenticated_login(&state, &headers).is_err());
        let over = login.over(&state);
        tokio::pin!(over);
        // Somebody else signs out.
        state.logins_ended.send_replace(());
        assert!(timeout(SOON / 10, &mut over).await.is_err());

        let remove = "DELETE FROM access_tokens";
        state.db.lock().unwrap().execute(remove, []).unwrap();
        state.logins_ended.send_replace(());
        timeout(SOON, &mut over).await.unwrap();
        // Who asks later hears it at once.
        timeout(SOON, login.over(&state)).await.unwrap();
    }

    #[tokio::test]
    async fn an_expired_browser_login_ends_without_a_signal() {
        let state = test_state();
        let insert = "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
             VALUES ('hash', '', '', '', '', '2999-01-01T00:00:00Z', '')";
        state.db.lock().unwrap().execute(insert, []).unwrap();
        let login = Login {
            user_id: String::new(),
            username: String::new(),
            credential: Credential::Browser("hash".into()),
        };
        let over = login.over_with(&state, SOON / 50);
        tokio::pin!(over);
        assert!(timeout(SOON / 10, &mut over).await.is_err());
        let expire = "UPDATE web_sessions SET expires_at = '2020-01-01T00:00:00Z'";
        state.db.lock().unwrap().execute(expire, []).unwrap();
        timeout(SOON, &mut over).await.unwrap();
    }
}
