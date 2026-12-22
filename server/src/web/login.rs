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
    /// The hash of the browser's session token.
    pub(super) token_hash: String,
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
        state
            .db
            .lock()
            .is_ok_and(|db| browser::is_valid(&db, &self.token_hash, Utc::now()).unwrap_or(false))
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
    browser::cookie_login(state, headers).unwrap_or_else(|| Err(browser::signed_out()))
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    const SOON: Duration = Duration::from_secs(1);

    #[tokio::test]
    async fn an_expired_browser_login_ends_without_a_signal() {
        let state = test_state();
        let insert = "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
             VALUES ('hash', '', '', '', '', '2999-01-01T00:00:00Z', '')";
        state.db.lock().unwrap().execute(insert, []).unwrap();
        let login = Login {
            user_id: String::new(),
            username: String::new(),
            token_hash: "hash".into(),
        };
        let over = login.over_with(&state, SOON / 50);
        tokio::pin!(over);
        assert!(timeout(SOON / 10, &mut over).await.is_err());
        let expire = "UPDATE web_sessions SET expires_at = '2020-01-01T00:00:00Z'";
        state.db.lock().unwrap().execute(expire, []).unwrap();
        timeout(SOON, &mut over).await.unwrap();
    }
}
