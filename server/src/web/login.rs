//! Who sent a request, what they may do, and for terminals and event streams: until when.
//!
//! A socket outlives the request that opened it, so it must notice when its login ends or
//! locks. Everything that ends logins signals `AppState::logins_ended`, and so does the
//! first request that finds a login locked. Only then, and once a minute for logins that
//! expire or lock by themselves, does an open socket ask the database.
use super::*;
use clock::Moment;
use lock::Standing;

const RECHECK_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
pub(super) struct Login {
    pub(super) user_id: String,
    pub(super) username: String,
    /// The hash of the browser's session token.
    pub(super) token_hash: String,
}

impl Login {
    /// Returns when this login has ended or locked: at once when it already has.
    pub(super) async fn over(&self, state: &AppState) {
        let is_open = |standing: &Standing| matches!(standing, Standing::Open { .. });
        self.wait_while(state, RECHECK_INTERVAL, is_open).await;
    }

    /// Returns when this login has ended, and not when it only locks. For what the owner began
    /// before that and shows nothing: nobody touches a phone during a long upload.
    pub(super) async fn ended(&self, state: &AppState) {
        let is_there = |standing: &Standing| *standing != Standing::Ended;
        self.wait_while(state, RECHECK_INTERVAL, is_there).await;
    }

    pub(super) fn is_open(&self, state: &AppState) -> bool {
        standing(state, &self.token_hash).is_ok_and(|now| matches!(now, Standing::Open { .. }))
    }

    /// When in doubt it is over: a client that is still signed in connects again.
    async fn wait_while(
        &self,
        state: &AppState,
        recheck_interval: Duration,
        goes_on: impl Fn(&Standing) -> bool,
    ) {
        // Before the first look, so that nothing ends unseen in between.
        let mut ended = state.logins_ended.subscribe();
        while standing(state, &self.token_hash).is_ok_and(|standing| goes_on(&standing)) {
            tokio::select! {
                _ = ended.changed() => {}
                () = tokio::time::sleep(recheck_interval) => {}
            }
        }
    }
}

/// Asks the database. Whoever is the first to find a login locked tells everything that
/// is still open.
fn standing(state: &AppState, token_hash: &str) -> Result<Standing> {
    let standing = {
        let db = state
            .db
            .lock()
            .map_err(|_| anyhow!("database lock poisoned"))?;
        lock::standing(&db, token_hash, &Moment::now())?
    };
    if standing == (Standing::Locked { just_now: true }) {
        state.logins_ended.send_replace(());
    }
    Ok(standing)
}

/// Why a request gets nothing. Handlers can return it.
#[derive(Debug)]
pub(super) enum Refusal {
    /// The sign-in has its answer ready.
    Answered(Box<Response>),
    SignedOut,
    Locked,
    /// A passkey has to confirm it first.
    Unconfirmed,
    NotFound(&'static str),
    Conflict(&'static str),
    Invalid(String),
    Failed(anyhow::Error),
}

impl From<Response> for Refusal {
    fn from(response: Response) -> Self {
        Self::Answered(Box::new(response))
    }
}

impl From<anyhow::Error> for Refusal {
    fn from(error: anyhow::Error) -> Self {
        Self::Failed(error)
    }
}

impl From<rusqlite::Error> for Refusal {
    fn from(error: rusqlite::Error) -> Self {
        Self::Failed(error.into())
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        // The client acts on the code. The text is for a page from before an update.
        let with_code = |status: StatusCode, code: &str, text: &str| {
            (status, Json(json!({"error": text, "code": code}))).into_response()
        };
        match self {
            Self::Answered(response) => *response,
            Self::SignedOut => browser::signed_out(),
            Self::Locked => with_code(
                StatusCode::LOCKED,
                "locked",
                "Portal is locked. Reload the page to open it with your passkey.",
            ),
            Self::Unconfirmed => with_code(
                StatusCode::FORBIDDEN,
                "confirm",
                "Confirm this with your passkey first.",
            ),
            Self::NotFound(text) => json_error(StatusCode::NOT_FOUND, anyhow!(text)),
            Self::Conflict(text) => json_error(StatusCode::CONFLICT, anyhow!(text)),
            Self::Invalid(text) => json_error(StatusCode::BAD_REQUEST, anyhow!(text)),
            Self::Failed(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
        }
    }
}

/// The owner behind a request.
#[allow(clippy::result_large_err)]
pub(super) fn authenticated_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(String, String), Response> {
    authenticated_login(state, headers).map(|login| (login.user_id, login.username))
}

#[allow(clippy::result_large_err)]
pub(super) fn authenticated_login(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Login, Response> {
    match even_locked(state, headers)? {
        (login, false) => Ok(login),
        (_, true) => Err(Refusal::Locked.into_response()),
    }
}

/// Also a login that is locked, which the second value tells. Only for what it may still
/// do: say whose it is, sign out, and be opened by a passkey.
#[allow(clippy::result_large_err)]
pub(super) fn even_locked(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(Login, bool), Response> {
    let login = browser::cookie_login(state, headers)
        .unwrap_or_else(|| Err(Refusal::SignedOut.into_response()))?;
    match standing(state, &login.token_hash) {
        Ok(Standing::Open { .. }) => Ok((login, false)),
        Ok(Standing::Locked { .. }) => Ok((login, true)),
        Ok(Standing::Ended) => Err(Refusal::SignedOut.into_response()),
        Err(error) => Err(Refusal::Failed(error).into_response()),
    }
}

/// Change something about the account, all of it or nothing. `action` hears whether a
/// passkey confirmed a moment ago that the owner is there.
///
/// The login is looked at once more inside the transaction. Another request can have
/// ended or locked it since this one was let in, and then nothing may change.
pub(super) fn change<T>(
    state: &AppState,
    login: &Login,
    action: impl FnOnce(&Connection, bool) -> Result<T, Refusal>,
) -> Result<T, Refusal> {
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
    let confirmed = match lock::standing(&tx, &login.token_hash, &Moment::now())? {
        Standing::Open { confirmed } => confirmed,
        Standing::Locked { just_now } => {
            // Whoever hears that it is locked must be able to rely on it.
            tx.commit()?;
            if just_now {
                state.logins_ended.send_replace(());
            }
            return Err(Refusal::Locked);
        }
        Standing::Ended => return Err(Refusal::SignedOut),
    };
    let done = action(&tx, confirmed)?;
    tx.commit()?;
    Ok(done)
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
        let is_there = |standing: &Standing| *standing != Standing::Ended;
        let over = login.wait_while(&state, SOON / 50, is_there);
        tokio::pin!(over);
        assert!(timeout(SOON / 10, &mut over).await.is_err());
        let expire = "UPDATE web_sessions SET expires_at = '2020-01-01T00:00:00Z'";
        state.db.lock().unwrap().execute(expire, []).unwrap();
        timeout(SOON, &mut over).await.unwrap();
    }
}
