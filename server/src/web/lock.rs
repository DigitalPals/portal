//! The lock of a browser, and confirming with a passkey.
//!
//! A sign-in lasts for weeks, so whoever holds an unlocked phone could open every
//! server. That is why a login can lock: when nobody has used it for a while, it only
//! still says whose it is, until a passkey confirms that the owner is back. The
//! sessions on the server go on.
//!
//! The server decides that. A page only says when somebody uses it. A login that was
//! found locked forgets when it was used last, so no clock and no restart opens it
//! again: only a passkey does.
//!
//! A confirmation also allows what a stolen login must not be able to do: adding or
//! removing a passkey, and a weaker lock. It is good for a few minutes, and only for the
//! login that asked for it.
use super::*;
use clock::Moment;
use login::{Refusal, even_locked};
use names::Device;

const CONFIRMED_SECONDS: i64 = 5 * 60;
/// After how many minutes a login can lock.
pub(super) const CHOICES: [i64; 4] = [15, 60, 8 * 60, 24 * 60];
/// What a phone or tablet starts with. It gets lost more easily than a computer.
pub(super) const HANDHELD_MINUTES: i64 = 60;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/web/session/active", post(active))
        .route("/api/web/session/confirm/start", post(confirm_start))
        .route("/api/web/session/confirm/finish", post(confirm_finish))
}

/// What a login is good for right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Standing {
    /// Signed out, expired, or it never was there.
    Ended,
    /// `just_now`: this is the first time that somebody noticed.
    Locked { just_now: bool },
    /// `confirmed`: a passkey said a moment ago that the owner is there.
    Open { confirmed: bool },
}

pub(super) fn standing(db: &Connection, token_hash: &str, now: &Moment) -> Result<Standing> {
    let row = db
        .query_row(
            "SELECT expires_at, lock_after_minutes, active_at, confirmed_at
             FROM web_sessions WHERE token_hash = ?1",
            [token_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((expires_at, lock_after, active_at, confirmed_at)) = row else {
        return Ok(Standing::Ended);
    };
    if DateTime::parse_from_rfc3339(&expires_at)? <= now.time {
        return Ok(Standing::Ended);
    }
    let seconds_since = |moment: &Option<String>| {
        Moment::parse(moment.as_deref()?).and_then(|moment| moment.seconds_until(now))
    };
    let is_locked = lock_after.is_some_and(|minutes| {
        // Nobody can tell how long it was, so it was too long.
        seconds_since(&active_at).is_none_or(|away| away >= minutes.saturating_mul(60))
    });
    if is_locked {
        if active_at.is_some() {
            forget_use(db, token_hash)?;
        }
        return Ok(Standing::Locked {
            just_now: active_at.is_some(),
        });
    }
    Ok(Standing::Open {
        confirmed: seconds_since(&confirmed_at).is_some_and(|ago| ago < CONFIRMED_SECONDS),
    })
}

/// From here on it is locked, whatever a clock says later.
fn forget_use(db: &Connection, token_hash: &str) -> Result<()> {
    db.execute(
        "UPDATE web_sessions SET active_at = NULL, confirmed_at = NULL WHERE token_hash = ?1",
        [token_hash],
    )?;
    Ok(())
}

/// Whether this login is still there, locked or not.
pub(super) fn is_signed_in(db: &Connection, token_hash: &str) -> Result<bool> {
    Ok(standing(db, token_hash, &Moment::now())? != Standing::Ended)
}

/// Whether nothing may be shown in the browser of this login. That is also so when the
/// login is not there any more.
pub(super) fn is_locked(db: &Connection, token_hash: &str) -> Result<bool> {
    let standing = standing(db, token_hash, &Moment::now())?;
    Ok(!matches!(standing, Standing::Open { .. }))
}

/// Somebody uses Portal in this browser. The caller has checked that it is open, in the
/// same transaction: a locked login must not come back this way.
pub(super) fn used(db: &Connection, token_hash: &str, device: Device, now: &Moment) -> Result<()> {
    db.execute(
        "UPDATE web_sessions SET active_at = ?1, last_seen_at = ?2,
           installed = MAX(installed, ?3), touch = MAX(touch, ?4),
           lock_after_minutes = CASE WHEN ?4 AND NOT lock_chosen
             THEN COALESCE(lock_after_minutes, ?5) ELSE lock_after_minutes END
         WHERE token_hash = ?6",
        params![
            now.to_string(),
            now.time.to_rfc3339(),
            device.installed,
            device.touch,
            HANDHELD_MINUTES,
            token_hash
        ],
    )?;
    Ok(())
}

/// A passkey says that the owner is there. That opens a login that was locked, and confirms
/// one that was open.
///
/// Never both at once. Owners unlock a phone all day, and somebody with a copy of its login
/// would only have to wait for that to add a passkey of their own. `only_open`: the page says
/// that this is for the lock. A page also locks by its own clock, and a copy that is used keeps
/// the login open here.
fn confirm(
    db: &Connection,
    login: &Login,
    passkey_id: &str,
    only_open: bool,
    now: &Moment,
) -> Result<()> {
    let confirmed_at = match standing(db, &login.token_hash, now)? {
        // It can have ended while the passkey was asked.
        Standing::Ended => bail!("This browser was signed out in the meantime."),
        Standing::Open { .. } if !only_open => Some(now.to_string()),
        _ => None,
    };
    db.execute(
        "UPDATE web_sessions SET active_at = ?1, confirmed_at = ?2, confirmed_by = ?3,
           passkey_id = COALESCE(passkey_id, ?3), last_seen_at = ?4
         WHERE token_hash = ?5",
        params![
            now.to_string(),
            confirmed_at,
            passkey_id,
            now.time.to_rfc3339(),
            login.token_hash
        ],
    )?;
    let detail = json!({"client_id": "portal-web"});
    audit_db(db, "login_confirmed", Some(&login.user_id), detail)
}

/// The page says that somebody touched, typed or clicked. It does so once a minute at most.
async fn active(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(device): Json<Device>,
) -> Result<Response, Refusal> {
    let login = authenticated_login(&state, &headers)?;
    login::change(&state, &login, |db, _| {
        Ok(used(db, &login.token_hash, device, &Moment::now())?)
    })?;
    // Using Portal also moves the date on which the sign-in ends.
    let response = StatusCode::NO_CONTENT.into_response();
    Ok(browser::with_new_expiry(&state, &headers, response)?)
}

async fn confirm_start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, Refusal> {
    let (login, _) = even_locked(&state, &headers)?;
    let start = owner::confirm_start(&state, &login).map_err(not_confirmed)?;
    Ok(browser::private(Json(start)))
}

/// Answers like `GET /api/web/session`.
async fn confirm_finish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<owner::LoginFinishRequest>,
) -> Result<Response, Refusal> {
    let (login, _) = even_locked(&state, &headers)?;
    let only_open = request.only_open;
    owner::confirm_finish(&state, &login, request, |db, passkey| {
        if passkey.user_id != login.user_id {
            bail!("This passkey belongs to somebody else.");
        }
        confirm(db, &login, &passkey.id, only_open, &Moment::now())
    })
    .map_err(not_confirmed)?;
    let (login, locked) = even_locked(&state, &headers)?;
    Ok(browser::whose(&state, &login, locked)?)
}

/// Not a `401` as at the sign-in: that says that this login has ended.
fn not_confirmed(error: anyhow::Error) -> Refusal {
    Refusal::Invalid(error.to_string())
}

/// `None` for never. Anything but one of the choices is an error, also a missing value.
fn minutes(value: &Value) -> Result<Option<i64>, Refusal> {
    match value {
        Value::Null => Ok(None),
        value => value
            .as_i64()
            .filter(|minutes| CHOICES.contains(minutes))
            .map(Some)
            .ok_or_else(|| {
                Refusal::Invalid("Choose never, 15 minutes, 1 hour, 8 hours or 1 day.".into())
            }),
    }
}

/// The owner chooses when this browser locks. A stolen login can't make that later.
pub(super) fn choose(
    db: &Connection,
    login: &Login,
    after: &Value,
    confirmed: bool,
) -> Result<Option<i64>, Refusal> {
    let after = minutes(after)?;
    let before: Option<i64> = db.query_row(
        "SELECT lock_after_minutes FROM web_sessions WHERE token_hash = ?1",
        [&login.token_hash],
        |row| row.get(0),
    )?;
    let is_weaker = after.unwrap_or(i64::MAX) > before.unwrap_or(i64::MAX);
    if is_weaker && !confirmed {
        return Err(Refusal::Unconfirmed);
    }
    // Whoever chooses is using it: a lock that was off knows no last use.
    db.execute(
        "UPDATE web_sessions SET lock_after_minutes = ?1, lock_chosen = 1, active_at = ?2
         WHERE token_hash = ?3",
        params![after, Moment::now().to_string(), login.token_hash],
    )?;
    let detail = json!({"after_minutes": after});
    audit_db(db, "lock_changed", Some(&login.user_id), detail)?;
    Ok(after)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use browser::tests::{json, leave, sign_in_with, whoami};
    use owner::SetupMode;
    use owner::tests::{Authenticator, answer, authenticator, count, mint, register, server};

    const PHONE: &str = "Mozilla/5.0 (Linux; Android 10; K) Chrome/131.0.0.0 Mobile Safari/537.36";
    const COMPUTER: &str = "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0 Safari/537.36";

    /// A server whose owner has this passkey.
    pub(in crate::web) fn owned() -> (AppState, Authenticator) {
        let state = server();
        let mut device = authenticator();
        let link = mint(&state, SetupMode::Setup, Some("owner")).unwrap();
        register(&state, &mut device, &link).unwrap();
        (state, device)
    }

    async fn phone(state: &AppState, device: &mut Authenticator) -> HeaderMap {
        sign_in_with(state, device, PHONE, json!({})).await
    }

    pub(in crate::web) async fn computer(
        state: &AppState,
        device: &mut Authenticator,
    ) -> HeaderMap {
        sign_in_with(state, device, COMPUTER, json!({})).await
    }

    fn hash(state: &AppState, headers: &HeaderMap) -> String {
        browser::cookie_login(state, headers)
            .unwrap()
            .unwrap()
            .token_hash
    }

    /// Makes a login locked, as if its time had passed.
    pub(in crate::web) fn lock(state: &AppState, headers: &HeaderMap) {
        let db = state.db.lock().unwrap();
        let sql = "UPDATE web_sessions SET active_at = NULL,
             lock_after_minutes = COALESCE(lock_after_minutes, 15) WHERE token_hash = ?1";
        let token = headers["cookie"].to_str().unwrap().split_once('=').unwrap();
        assert_eq!(db.execute(sql, [token_hash(token.1)]).unwrap(), 1);
    }

    /// Answers a question to confirm something. The result is what `finish` takes.
    async fn begin(state: &AppState, headers: &HeaderMap, device: &mut Authenticator) -> Value {
        let start = confirm_start(State(state.clone()), headers.clone()).await;
        let start = json(start.into_response()).await;
        let start = owner::CeremonyStart {
            flow_id: start["flow_id"].as_str().unwrap().into(),
            public_key: start["public_key"].clone(),
        };
        answer(start, device).unwrap()
    }

    async fn finish(state: &AppState, headers: &HeaderMap, answer: Value) -> Response {
        let body = Json(serde_json::from_value(answer).unwrap());
        confirm_finish(State(state.clone()), headers.clone(), body)
            .await
            .into_response()
    }

    pub(in crate::web) async fn confirmed(
        state: &AppState,
        headers: &HeaderMap,
        device: &mut Authenticator,
    ) {
        let answer = begin(state, headers, device).await;
        let done = finish(state, headers, answer).await;
        assert_eq!(done.status(), StatusCode::OK);
    }

    /// The page was locked, and its owner opened it.
    pub(in crate::web) async fn opened(
        state: &AppState,
        headers: &HeaderMap,
        device: &mut Authenticator,
    ) {
        let mut answer = begin(state, headers, device).await;
        answer["only_open"] = true.into();
        let done = finish(state, headers, answer).await;
        assert_eq!(done.status(), StatusCode::OK);
    }

    async fn use_it(state: &AppState, headers: &HeaderMap, page: Value) -> StatusCode {
        let page = Json(serde_json::from_value(page).unwrap());
        active(State(state.clone()), headers.clone(), page)
            .await
            .into_response()
            .status()
    }

    fn may_use(state: &AppState, headers: &HeaderMap) -> StatusCode {
        match authenticated_user(state, headers) {
            Ok(_) => StatusCode::OK,
            Err(response) => response.status(),
        }
    }

    fn set(state: &AppState, headers: &HeaderMap, after: Value) -> Result<Option<i64>, Refusal> {
        let login = authenticated_login(state, headers)?;
        login::change(state, &login, |db, confirmed| {
            choose(db, &login, &after, confirmed)
        })
    }

    const OPEN: Standing = Standing::Open { confirmed: false };
    const NOTICED: Standing = Standing::Locked { just_now: true };
    const LOCKED: Standing = Standing::Locked { just_now: false };

    #[tokio::test]
    async fn a_phone_locks_after_an_hour_and_a_computer_never_does() {
        let (state, mut device) = owned();
        let [phone, computer] = [
            phone(&state, &mut device).await,
            computer(&state, &mut device).await,
        ];
        let answers = [
            whoami(&state, &phone).await,
            whoami(&state, &computer).await,
        ];
        let [a, b] = answers.map(|answer| answer.status());
        assert_eq!((a, b), (StatusCode::OK, StatusCode::OK));
        let said = json(whoami(&state, &phone).await).await;
        assert_eq!(said["lock_after_minutes"], 60);
        assert_eq!(said["locked"], Value::Null);
        let said = json(whoami(&state, &computer).await).await;
        assert_eq!(said["lock_after_minutes"], Value::Null);
        // The page of an iPad has to say what it is: its user agent is that of a Mac.
        let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.1 Safari/605.1.15";
        let tablet = sign_in_with(&state, &mut device, mac, json!({"touch": true})).await;
        let said = json(whoami(&state, &tablet).await).await;
        assert_eq!(said["lock_after_minutes"], 60);

        let hashes = [&phone, &computer].map(|headers| hash(&state, headers));
        let db = state.db.lock().unwrap();
        let now = Moment::now();
        let after = |minutes, login: usize| {
            let now = now.later(ChronoDuration::minutes(minutes));
            standing(&db, &hashes[login], &now).unwrap()
        };
        assert_eq!(after(59, 0), OPEN);
        assert_eq!(after(61, 0), NOTICED);
        assert_eq!(after(24 * 60 * 29, 1), OPEN);
        // Once somebody knows, no clock brings it back.
        assert_eq!(after(1, 0), LOCKED);
        assert_eq!(after(-60, 0), LOCKED);
        assert!(super::is_locked(&db, &hashes[0]).unwrap());
        assert!(!super::is_locked(&db, &hashes[1]).unwrap());
        assert!(super::is_locked(&db, "nobody").unwrap());
        // It ends like any other.
        assert_eq!(after(24 * 60 * 31, 0), Standing::Ended);
    }

    #[tokio::test]
    async fn a_locked_login_only_says_whose_it_is_goes_or_shows_a_passkey() {
        let (state, mut device) = owned();
        let headers = phone(&state, &mut device).await;
        let login = authenticated_login(&state, &headers).unwrap();
        let open = login.over(&state);
        tokio::pin!(open);
        let second = Duration::from_secs(1);
        assert!(timeout(second / 10, &mut open).await.is_err());

        // The first request that notices it also ends what is open, at once.
        let long_ago = Moment::now().later(-ChronoDuration::hours(2)).to_string();
        state
            .db
            .lock()
            .unwrap()
            .execute("UPDATE web_sessions SET active_at = ?1", [long_ago])
            .unwrap();
        assert_eq!(may_use(&state, &headers), StatusCode::LOCKED);
        timeout(second, &mut open).await.unwrap();

        // Pretending to use it is not enough, and the settings are closed too.
        assert_eq!(
            use_it(&state, &headers, json!({})).await,
            StatusCode::LOCKED
        );
        assert!(set(&state, &headers, json!(15)).is_err());
        let refused = json(authenticated_user(&state, &headers).unwrap_err()).await;
        assert_eq!(refused["code"], "locked");
        let said = json(whoami(&state, &headers).await).await;
        assert_eq!(
            (&said["locked"], &said["username"]),
            (&json!(true), &json!("owner"))
        );

        // It cannot sign the others out, and keeps its cookie when it tries.
        let other = computer(&state, &mut device).await;
        let refused = leave(&state, &headers, true).await;
        assert_eq!(refused.status(), StatusCode::LOCKED);
        assert!(!refused.headers().contains_key("set-cookie"));
        assert_eq!(may_use(&state, &other), StatusCode::OK);

        // A passkey opens it, and it says so.
        let answer = begin(&state, &headers, &mut device).await;
        let done = json(finish(&state, &headers, answer).await).await;
        assert_eq!(
            (&done["locked"], &done["lock_after_minutes"]),
            (&Value::Null, &json!(60))
        );
        assert_eq!(may_use(&state, &headers), StatusCode::OK);

        lock(&state, &headers);
        let gone = leave(&state, &headers, false).await;
        assert_eq!(gone.status(), StatusCode::NO_CONTENT);
        assert_eq!(may_use(&state, &headers), StatusCode::UNAUTHORIZED);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 1);
    }

    #[tokio::test]
    async fn using_portal_keeps_it_open_but_never_opens_it() {
        let (state, mut device) = owned();
        let headers = phone(&state, &mut device).await;
        let login = hash(&state, &headers);
        assert_eq!(
            use_it(&state, &headers, json!({})).await,
            StatusCode::NO_CONTENT
        );
        let now = Moment::now();
        let page = names::Device::default();
        {
            let db = state.db.lock().unwrap();
            for minutes in [50, 100, 150] {
                let now = now.later(ChronoDuration::minutes(minutes));
                assert_eq!(standing(&db, &login, &now).unwrap(), OPEN);
                used(&db, &login, page, &now).unwrap();
            }
            let now = now.later(ChronoDuration::minutes(211));
            assert_eq!(standing(&db, &login, &now).unwrap(), NOTICED);
        }
        // Two requests at the same moment: one was let in, then the other found the
        // login locked. The first may not bring it back.
        let was_let_in = Login {
            user_id: "owner".into(),
            username: "owner".into(),
            token_hash: login.clone(),
        };
        let late = login::change(&state, &was_let_in, |db, _| {
            Ok(used(db, &login, page, &Moment::now())?)
        });
        assert!(matches!(late, Err(Refusal::Locked)));
        assert_eq!(may_use(&state, &headers), StatusCode::LOCKED);
    }

    #[tokio::test]
    async fn an_older_login_on_a_tablet_starts_to_lock_once_the_page_says_so() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let after =
            async || json(whoami(&state, &headers).await).await["lock_after_minutes"].clone();
        let touch = json!({"touch": true, "installed": true});
        assert_eq!(
            use_it(&state, &headers, touch.clone()).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(after().await, 60);
        // What the owner chose stays, whatever the page says.
        confirmed(&state, &headers, &mut device).await;
        assert_eq!(set(&state, &headers, Value::Null).unwrap(), None);
        use_it(&state, &headers, touch).await;
        assert_eq!(after().await, Value::Null);
    }

    #[tokio::test]
    async fn a_weaker_lock_needs_a_passkey_and_a_stronger_one_does_not() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let needs_passkey =
            |after: Value| matches!(set(&state, &headers, after), Err(Refusal::Unconfirmed));
        // From never to a day to 15 minutes. Going from never, it is used right now.
        assert_eq!(set(&state, &headers, json!(1440)).unwrap(), Some(1440));
        assert_eq!(set(&state, &headers, json!(15)).unwrap(), Some(15));
        assert_eq!(set(&state, &headers, json!(15)).unwrap(), Some(15));
        for weaker in [json!(60), json!(1440), Value::Null] {
            assert!(needs_passkey(weaker));
        }
        for wrong in [
            json!(0),
            json!(-15),
            json!(30),
            json!(15.5),
            json!("60"),
            json!(9999999),
        ] {
            let refused = set(&state, &headers, wrong.clone());
            assert!(matches!(refused, Err(Refusal::Invalid(_))), "{wrong}");
        }
        confirmed(&state, &headers, &mut device).await;
        assert_eq!(set(&state, &headers, json!(60)).unwrap(), Some(60));
        assert_eq!(set(&state, &headers, Value::Null).unwrap(), None);
    }

    #[tokio::test]
    async fn a_confirmation_is_for_one_login_and_five_minutes() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        let stolen = computer(&state, &mut device).await;
        let [this, other] = [&headers, &stolen].map(|headers| hash(&state, headers));
        let after = |seconds, login: &str| {
            let now = Moment::now().later(ChronoDuration::seconds(seconds));
            standing(&state.db.lock().unwrap(), login, &now).unwrap()
        };
        // Signing in with a passkey is no confirmation.
        assert_eq!(after(0, &this), OPEN);

        // The answer to this browser's question is worth nothing in another login.
        let ours = begin(&state, &headers, &mut device).await;
        let refused = finish(&state, &stolen, ours.clone()).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(after(0, &other), OPEN);
        assert_eq!(
            finish(&state, &headers, ours).await.status(),
            StatusCode::BAD_REQUEST
        );

        let ours = begin(&state, &headers, &mut device).await;
        let done = finish(&state, &headers, ours.clone()).await;
        assert_eq!(done.status(), StatusCode::OK);
        assert_eq!(after(0, &this), Standing::Open { confirmed: true });
        assert_eq!(after(290, &this), Standing::Open { confirmed: true });
        assert_eq!(after(301, &this), OPEN);
        assert_eq!(after(0, &other), OPEN);
        // And it is good for one time.
        assert_eq!(
            finish(&state, &headers, ours).await.status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn a_ceremony_finishes_only_as_what_it_was_started_for() {
        let (state, mut device) = owned();
        let headers = computer(&state, &mut device).await;
        // Anybody can start a sign-in. Its answer confirms nothing, and the other way round.
        let sign_in = answer(owner::login_start(&state, "").unwrap(), &mut device).unwrap();
        let refused = finish(&state, &headers, sign_in).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        let confirmation = begin(&state, &headers, &mut device).await;
        let request = serde_json::from_value(confirmation).unwrap();
        assert!(owner::login_finish(&state, request, |_, _| Ok(())).is_err());

        // A passkey that is not the owner's, for a question that was meant for one.
        let (elsewhere, mut stranger) = owned();
        let theirs = computer(&elsewhere, &mut stranger).await;
        let mut foreign = begin(&elsewhere, &theirs, &mut stranger).await;
        let ours = begin(&state, &headers, &mut device).await;
        foreign["flow_id"] = ours["flow_id"].clone();
        let refused = finish(&state, &headers, foreign).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        let hash = hash(&state, &headers);
        let standing = standing(&state.db.lock().unwrap(), &hash, &Moment::now());
        assert_eq!(standing.unwrap(), OPEN);
    }

    #[tokio::test]
    async fn nobody_confirms_for_a_login_that_has_ended() {
        let (state, mut device) = owned();
        let headers = phone(&state, &mut device).await;
        lock(&state, &headers);
        let login = authenticated_login(&state, &headers);
        assert_eq!(login.unwrap_err().status(), StatusCode::LOCKED);
        let answer = begin(&state, &headers, &mut device).await;
        leave(&state, &headers, false).await;
        let refused = finish(&state, &headers, answer).await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        let start = confirm_start(State(state.clone()), headers.clone()).await;
        assert_eq!(start.into_response().status(), StatusCode::UNAUTHORIZED);
        // Not even when it goes in the middle of the last step.
        let gone = Login {
            user_id: "owner".into(),
            username: "owner".into(),
            token_hash: "gone".into(),
        };
        let db = state.db.lock().unwrap();
        assert!(confirm(&db, &gone, "passkey", false, &Moment::now()).is_err());
    }
}
