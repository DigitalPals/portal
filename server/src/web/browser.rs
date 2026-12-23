//! Browser sign-in for the web client.
//!
//! A passkey sign-in ends in two halves that are worth nothing alone: an HttpOnly
//! cookie, which page scripts cannot read, and a key, which the page keeps in its
//! storage and sends itself. Browsers give a cookie to every port of a host name,
//! so a service next to the server can collect it, but page storage belongs to one
//! origin.
//!
//! Browsers also attach cookies to requests another site starts, so every request
//! that relies on the cookie must prove that it comes from the server's own origin.
//! That includes reads and the terminal WebSocket, which no same-origin policy
//! protects.
use super::*;
use axum::extract::rejection::JsonRejection;
use axum::http::{HeaderValue, header};
use clock::Moment;
use lock::HANDHELD_MINUTES;
pub(super) use lock::is_locked;
use login::{Refusal, even_locked};
use names::Device;

const SESSION_DAYS: i64 = 30;
/// A session that is used every day still ends this long after signing in.
const SESSION_LIMIT_DAYS: i64 = 90;
const REFRESH_AFTER_HOURS: i64 = 24;
const MAX_USER_AGENT_CHARS: usize = 200;
const KEY_HEADER: &str = "x-portal-key";
/// What the web client asks for first when it opens a WebSocket. The key follows.
pub(super) const SUBPROTOCOL: &str = "portal";

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/web/session", get(current).delete(sign_out))
        .route("/api/web/session/start", post(start))
        .route("/api/web/session/finish", post(finish))
        .merge(lock::routes())
}

/// Whose browser this is, and whether the passkey has to open it first.
#[derive(Debug, Serialize)]
struct Whose {
    #[serde(flatten)]
    user: MeResponse,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    locked: bool,
    /// Missing when it never locks.
    #[serde(skip_serializing_if = "Option::is_none")]
    lock_after_minutes: Option<i64>,
}

#[derive(Debug, Serialize)]
struct SignedIn {
    #[serde(flatten)]
    whose: Whose,
    key: String,
}

#[derive(Debug, Default, Deserialize)]
struct SignOutQuery {
    /// End the sessions of all browsers, not only this one.
    #[serde(default)]
    everywhere: bool,
}

async fn start(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(response) = require_same_origin(&state, &headers) {
        return response;
    }
    match owner::login_start(&state, &client_address(&headers)) {
        Ok(start) => private(Json(start)),
        Err(error) => json_error(StatusCode::UNAUTHORIZED, error),
    }
}

async fn finish(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: std::result::Result<Json<owner::LoginFinishRequest>, JsonRejection>,
) -> Response {
    // Without this check another site could sign this browser in.
    if let Err(response) = require_same_origin(&state, &headers) {
        return response;
    }
    let request = match request {
        Ok(Json(request)) => request,
        Err(rejection) => return json_error(rejection.status(), anyhow!(rejection.body_text())),
    };
    let now = Moment::now();
    let device = request.device;
    let signed_in = owner::login_finish(&state, request, |db, passkey| {
        let username = db.query_row(
            "SELECT username FROM users WHERE id = ?1",
            [&passkey.user_id],
            |row| row.get(0),
        )?;
        let user = MeResponse {
            id: passkey.user_id.clone(),
            username,
        };
        Ok((
            user,
            create(db, passkey, &user_agent(&headers), device, &now)?,
        ))
    });
    match signed_in {
        Ok((user, session)) => {
            let cookie = session_cookie(&state, &session.token, session.expires_at - now.time);
            let whose = Whose {
                user,
                locked: false,
                lock_after_minutes: session.lock_after_minutes,
            };
            let key = session.key;
            with_cookie(private(Json(SignedIn { whose, key })), &cookie)
        }
        Err(error) => json_error(StatusCode::UNAUTHORIZED, error),
    }
}

/// Who is signed in, also when it is locked. The client asks this when it starts, so
/// this is also where a session in use gets its new expiry date.
async fn current(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, Refusal> {
    let (login, locked) = even_locked(&state, &headers)?;
    let response = whose(&state, &login, locked)?;
    if locked {
        return Ok(response);
    }
    Ok(with_new_expiry(&state, &headers, response)?)
}

pub(super) fn whose(state: &AppState, login: &Login, locked: bool) -> Result<Response> {
    let lock_after_minutes = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?
        .query_row(
            "SELECT lock_after_minutes FROM web_sessions WHERE token_hash = ?1",
            [&login.token_hash],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let user = MeResponse {
        id: login.user_id.clone(),
        username: login.username.clone(),
    };
    Ok(private(Json(Whose {
        user,
        locked,
        lock_after_minutes,
    })))
}

async fn sign_out(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SignOutQuery>,
) -> Response {
    if let Err(response) = require_same_origin(&state, &headers) {
        return response;
    }
    // A locked browser can go itself, but it has no say about the others.
    if query.everywhere && matches!(even_locked(&state, &headers), Ok((_, true))) {
        return Refusal::Locked.into_response();
    }
    let ended = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| match session_proof(&state, &headers) {
            Some(proof) if query.everywhere => end_all(&db, &proof, Utc::now()),
            Some(proof) => end(&db, &proof),
            None => Ok(false),
        });
    let response = match ended {
        Ok(true) => {
            state.logins_ended.send_replace(());
            StatusCode::NO_CONTENT.into_response()
        }
        // This browser had no session, which is what it asked for.
        Ok(false) if !query.everywhere => StatusCode::NO_CONTENT.into_response(),
        // The other browsers are still signed in.
        Ok(false) => signed_out(),
        Err(error) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    };
    let cookie = session_cookie(&state, "", ChronoDuration::zero());
    with_cookie(response, &cookie)
}

/// The login behind the session cookie, or `None` when there is no cookie. It can be
/// locked: see [`login::authenticated_login`].
#[allow(clippy::result_large_err)]
pub(super) fn cookie_login(
    state: &AppState,
    headers: &HeaderMap,
) -> Option<std::result::Result<Login, Response>> {
    let proof = session_proof(state, headers)?;
    Some(require_same_origin(state, headers).and_then(|()| {
        let login = state
            .db
            .lock()
            .map_err(|_| anyhow!("database lock failed"))
            .and_then(|db| find(&db, &proof, Utc::now()));
        match login {
            Ok(Some(login)) => Ok(login),
            // Unknown, expired and signed-out sessions and a wrong key all look the same.
            Ok(None) => Err(signed_out()),
            Err(_) => Err(json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                anyhow!("session lookup failed"),
            )),
        }
    }))
}

/// The login that the cookie of a link belongs to, as the hash of its token. A link cannot
/// send the key, so this is half a login: it may only fetch what a request with both
/// halves has prepared for it, see [`files::Tickets`].
#[allow(clippy::result_large_err)]
pub(super) fn linked_from_page(
    state: &AppState,
    headers: &HeaderMap,
) -> std::result::Result<String, Response> {
    require_same_origin(state, headers)?;
    session_token(state, headers)
        .map(token_hash)
        .ok_or_else(signed_out)
}

pub(super) fn signed_out() -> Response {
    json_error(
        StatusCode::UNAUTHORIZED,
        anyhow!("this browser is signed out"),
    )
}

/// Both halves of a login, as hashes: the database holds nothing else, and
/// comparing hashes tells nobody how close a guess was.
struct SessionProof {
    token_hash: String,
    key_hash: String,
}

fn session_proof(state: &AppState, headers: &HeaderMap) -> Option<SessionProof> {
    Some(SessionProof {
        token_hash: token_hash(session_token(state, headers)?),
        // No key is a wrong key like any other.
        key_hash: token_hash(session_key(headers).unwrap_or_default()),
    })
}

fn session_key(headers: &HeaderMap) -> Option<&str> {
    if let Some(key) = headers.get(KEY_HEADER) {
        return key.to_str().ok();
    }
    // Subprotocols are the only thing page scripts can add to a WebSocket request.
    let protocols = headers.get(header::SEC_WEBSOCKET_PROTOCOL)?.to_str().ok()?;
    let (protocol, key) = protocols.split_once(',')?;
    (protocol.trim() == SUBPROTOCOL).then_some(key.trim())
}

struct NewSession {
    token: String,
    key: String,
    expires_at: DateTime<Utc>,
    lock_after_minutes: Option<i64>,
}

fn create(
    db: &Connection,
    passkey: &owner::UsedPasskey,
    user_agent: &str,
    device: Device,
    now: &Moment,
) -> Result<NewSession> {
    db.execute(
        "DELETE FROM web_sessions WHERE expires_at <= ?1",
        [now.time.to_rfc3339()],
    )?;
    let is_handheld = device.touch || names::is_handheld(user_agent);
    let session = NewSession {
        token: random_token(),
        key: random_token(),
        expires_at: expiry(now.time, now.time),
        lock_after_minutes: is_handheld.then_some(HANDHELD_MINUTES),
    };
    // The ID is for the owner's list of browsers. It has nothing to do with the token.
    db.execute(
        "INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent,
           id, passkey_id, active_at, lock_after_minutes, installed, touch)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            token_hash(&session.token),
            token_hash(&session.key),
            passkey.user_id,
            now.time.to_rfc3339(),
            session.expires_at.to_rfc3339(),
            user_agent,
            Uuid::new_v4().to_string(),
            passkey.id,
            now.to_string(),
            session.lock_after_minutes,
            device.installed,
            device.touch
        ],
    )?;
    audit_db(
        db,
        "login_success",
        Some(&passkey.user_id),
        json!({"client_id": "portal-web", "auth_method": "passkey"}),
    )?;
    Ok(session)
}

fn find(db: &Connection, proof: &SessionProof, now: DateTime<Utc>) -> Result<Option<Login>> {
    let row = db
        .query_row(
            "SELECT users.id, users.username, web_sessions.expires_at
             FROM web_sessions JOIN users ON users.id = web_sessions.user_id
             WHERE web_sessions.token_hash = ?1 AND web_sessions.key_hash = ?2",
            [&proof.token_hash, &proof.key_hash],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)),
        )
        .optional()?;
    let Some((user_id, username, expires_at)) = row else {
        return Ok(None);
    };
    let is_over = DateTime::parse_from_rfc3339(&expires_at)? <= now;
    Ok((!is_over).then(|| Login {
        user_id,
        username,
        token_hash: proof.token_hash.clone(),
    }))
}

/// The answer to a request that shows that the session is in use, with a new cookie when
/// its expiry date moves.
pub(super) fn with_new_expiry(
    state: &AppState,
    headers: &HeaderMap,
    response: Response,
) -> Result<Response> {
    let Some(token) = session_token(state, headers) else {
        return Ok(response);
    };
    let now = Utc::now();
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    Ok(match refresh(&db, token, now)? {
        Some(expires_at) => with_cookie(response, &session_cookie(state, token, expires_at - now)),
        None => response,
    })
}

/// Move the expiry date of a live session, at most once a day.
fn refresh(db: &Connection, token: &str, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>> {
    let hash = token_hash(token);
    let row = db
        .query_row(
            "SELECT created_at, expires_at FROM web_sessions WHERE token_hash = ?1",
            [&hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((created_at, before)) = row else {
        return Ok(None);
    };
    let expires_at = expiry(DateTime::parse_from_rfc3339(&created_at)?.to_utc(), now);
    let gained = expires_at - DateTime::parse_from_rfc3339(&before)?.to_utc();
    if gained < ChronoDuration::hours(REFRESH_AFTER_HOURS) {
        return Ok(None);
    }
    db.execute(
        "UPDATE web_sessions SET expires_at = ?1 WHERE token_hash = ?2",
        params![expires_at.to_rfc3339(), hash],
    )?;
    Ok(Some(expires_at))
}

fn expiry(created_at: DateTime<Utc>, now: DateTime<Utc>) -> DateTime<Utc> {
    (now + ChronoDuration::days(SESSION_DAYS))
        .min(created_at + ChronoDuration::days(SESSION_LIMIT_DAYS))
}

/// Whether there was such a session.
fn end(db: &Connection, proof: &SessionProof) -> Result<bool> {
    let user_id: Option<String> = db
        .query_row(
            "DELETE FROM web_sessions WHERE token_hash = ?1 AND key_hash = ?2 RETURNING user_id",
            [&proof.token_hash, &proof.key_hash],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(user_id) = &user_id {
        let detail = json!({"client_id": "portal-web", "everywhere": false});
        audit_db(db, "logout", Some(user_id), detail)?;
    }
    Ok(user_id.is_some())
}

/// Sign every browser of this owner out. `false` when this one was not signed in.
fn end_all(db: &Connection, proof: &SessionProof, now: DateTime<Utc>) -> Result<bool> {
    let Some(login) = find(db, proof, now)? else {
        return Ok(false);
    };
    db.execute(
        "DELETE FROM web_sessions WHERE user_id = ?1",
        [&login.user_id],
    )?;
    let detail = json!({"client_id": "portal-web", "everywhere": true});
    audit_db(db, "logout", Some(&login.user_id), detail)?;
    Ok(true)
}

#[allow(clippy::result_large_err)]
fn require_same_origin(state: &AppState, headers: &HeaderMap) -> std::result::Result<(), Response> {
    if is_same_origin(&state.public_url, headers) {
        return Ok(());
    }
    Err(json_error(
        StatusCode::FORBIDDEN,
        anyhow!("open Portal at {} to use this server", state.public_url),
    ))
}

/// Pages cannot set or remove these two headers. Browsers leave `Origin` out of
/// same-origin reads and older ones do not send `Sec-Fetch-Site`, so either one
/// is proof, but neither may contradict it.
fn is_same_origin(public_url: &str, headers: &HeaderMap) -> bool {
    let all_match = |name, expected: &str| {
        headers
            .get_all(name)
            .iter()
            .all(|value| value.as_bytes() == expected.as_bytes())
    };
    let proven = headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site");
    proven
        && all_match("origin", &origin_of(public_url))
        && all_match("sec-fetch-site", "same-origin")
}

fn origin_of(public_url: &str) -> String {
    Url::parse(public_url)
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_default()
}

fn is_https(state: &AppState) -> bool {
    state.public_url.starts_with("https://")
}

/// `__Host-` keeps the cookie from every other host name, also from a neighbouring
/// subdomain. It does not separate ports: a service on another port of this name
/// receives the cookie too and can replace it, which is why it only counts with the
/// session key. The prefix needs HTTPS, which localhost development lacks.
fn cookie_name(state: &AppState) -> &'static str {
    if is_https(state) {
        "__Host-portal_web"
    } else {
        "portal_web"
    }
}

fn session_cookie(state: &AppState, token: &str, lifetime: ChronoDuration) -> String {
    format!(
        "{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}{}",
        cookie_name(state),
        lifetime.num_seconds(),
        if is_https(state) { "; Secure" } else { "" }
    )
}

fn session_token<'a>(state: &AppState, headers: &'a HeaderMap) -> Option<&'a str> {
    let name = cookie_name(state).as_bytes();
    // Split bytes: other cookies on this host may hold anything.
    let mut tokens = headers
        .get_all(header::COOKIE)
        .iter()
        .flat_map(|value| value.as_bytes().split(|byte| *byte == b';'))
        .filter_map(|pair| {
            let pair = pair.trim_ascii();
            let split = pair.iter().position(|byte| *byte == b'=')?;
            (&pair[..split] == name).then_some(&pair[split + 1..])
        });
    let token = tokens.next()?;
    // The server never sets two, so a second one was planted; trust neither.
    if tokens.next().is_some() {
        return None;
    }
    std::str::from_utf8(token).ok()
}

/// The device a request came from, as the proxy in front of the server saw it. Tailscale
/// Serve writes this header itself. Only good for sharing out limited places: who
/// reaches the server without a proxy can claim any address.
pub(super) fn client_address(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit(',').next())
        .and_then(|address| address.trim().parse::<std::net::IpAddr>().ok())
        .map(|address| address.to_string())
        .unwrap_or_default()
}

pub(super) fn user_agent(headers: &HeaderMap) -> String {
    headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .chars()
        .take(MAX_USER_AGENT_CHARS)
        .collect()
}

pub(super) fn private(body: impl IntoResponse) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], body).into_response()
}

fn with_cookie(mut response: Response, cookie: &str) -> Response {
    let mut value = HeaderValue::from_str(cookie).expect("the cookie is plain ASCII");
    value.set_sensitive(true);
    response.headers_mut().append(header::SET_COOKIE, value);
    response
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::tests::test_state;
    use super::owner::SetupMode;
    use super::owner::tests::{
        Authenticator, ORIGIN, answer, authenticator, count, mint, register, server,
    };
    use super::*;

    fn request(headers: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.append(*name, HeaderValue::from_bytes(value.as_bytes()).unwrap());
        }
        map
    }

    fn status(user: std::result::Result<(String, String), Response>) -> StatusCode {
        user.map_or_else(|response| response.status(), |_| StatusCode::OK)
    }

    /// The server, the owner's ID and the session of a signed-in browser.
    fn signed_in() -> (AppState, String, NewSession) {
        let state = server();
        let id = Uuid::new_v4().to_string();
        insert_user(&state.db.lock().unwrap(), id.parse().unwrap(), "owner", "").unwrap();
        let session = another_browser(&state, &id);
        (state, id, session)
    }

    /// The headers of a browser that is signed in, on whatever address the server has.
    pub(in crate::web) fn signed_in_headers(state: &AppState, id: &str) -> HeaderMap {
        let session = another_browser(state, id);
        let cookie = format!("{}={}", cookie_name(state), session.token);
        request(&[
            ("cookie", &cookie),
            ("x-portal-key", &session.key),
            ("origin", &origin_of(&state.public_url)),
        ])
    }

    /// Signs a new browser in through the handlers. Returns the headers it sends from then on.
    pub(in crate::web) async fn sign_in_with(
        state: &AppState,
        device: &mut Authenticator,
        user_agent: &str,
        page: Value,
    ) -> HeaderMap {
        let mut headers = request(&[("origin", ORIGIN), ("user-agent", user_agent)]);
        let begun = owner::login_start(state, "").unwrap();
        let mut answer = answer(begun, device).unwrap();
        answer["device"] = page;
        let body = Ok(Json(serde_json::from_value(answer).unwrap()));
        let done = finish(State(state.clone()), headers.clone(), body).await;
        assert_eq!(done.status(), StatusCode::OK);
        let cookie = done.headers()["set-cookie"].to_str().unwrap();
        let pair = cookie.split(';').next().unwrap().parse().unwrap();
        headers.insert("cookie", pair);
        let key = json(done).await["key"].as_str().unwrap().parse().unwrap();
        headers.insert("x-portal-key", key);
        headers
    }

    /// Who the server says these headers belong to.
    pub(in crate::web) async fn whoami(state: &AppState, headers: &HeaderMap) -> Response {
        current(State(state.clone()), headers.clone())
            .await
            .into_response()
    }

    pub(in crate::web) async fn leave(
        state: &AppState,
        headers: &HeaderMap,
        everywhere: bool,
    ) -> Response {
        let query = Query(SignOutQuery { everywhere });
        sign_out(State(state.clone()), headers.clone(), query).await
    }

    fn another_browser(state: &AppState, id: &str) -> NewSession {
        sign_in(&state.db.lock().unwrap(), id, &Moment::now())
    }

    /// A computer that signed in with some passkey.
    fn sign_in(db: &Connection, id: &str, now: &Moment) -> NewSession {
        let passkey = owner::UsedPasskey {
            id: "passkey".into(),
            user_id: id.into(),
        };
        create(db, &passkey, "Firefox", Device::default(), now).unwrap()
    }

    /// The headers this browser sends with a request from the server's own page.
    fn from_page(session: &NewSession) -> HeaderMap {
        let cookie = format!("__Host-portal_web={}", session.token);
        request(&[
            ("cookie", &cookie),
            ("x-portal-key", &session.key),
            ("origin", ORIGIN),
        ])
    }

    fn proof(session: &NewSession) -> SessionProof {
        SessionProof {
            token_hash: token_hash(&session.token),
            key_hash: token_hash(&session.key),
        }
    }

    pub(in crate::web) async fn json(response: Response) -> Value {
        let body = axum::body::to_bytes(response.into_body(), 1 << 20).await;
        serde_json::from_slice(&body.unwrap()).unwrap()
    }

    #[test]
    fn a_cookie_only_counts_with_proof_of_the_same_origin() {
        let (state, id, session) = signed_in();
        let check = |proof: &[(&'static str, &str)]| {
            let mut headers = from_page(&session);
            headers.remove("origin");
            headers.extend(request(proof));
            status(authenticated_user(&state, &headers))
        };
        for accepted in [
            &[("origin", ORIGIN)][..],
            &[("sec-fetch-site", "same-origin")],
            &[("origin", ORIGIN), ("sec-fetch-site", "same-origin")],
        ] {
            assert_eq!(check(accepted), StatusCode::OK, "{accepted:?}");
        }
        for refused in [
            &[][..],
            &[("origin", "https://evil.example")],
            &[("origin", "null")],
            &[("origin", "")],
            &[("origin", "http://portal.example.ts.net")],
            &[("origin", "https://portal.example.ts.net:8443")],
            &[("origin", "https://portal.example.ts.net.evil.example")],
            &[("origin", ORIGIN), ("origin", "https://evil.example")],
            &[("sec-fetch-site", "same-site")],
            &[("sec-fetch-site", "cross-site")],
            &[("sec-fetch-site", "none")],
            &[("origin", ORIGIN), ("sec-fetch-site", "cross-site")],
            &[
                ("origin", "https://evil.example"),
                ("sec-fetch-site", "same-origin"),
            ],
        ] {
            assert_eq!(check(refused), StatusCode::FORBIDDEN, "{refused:?}");
        }
        let user = authenticated_user(&state, &from_page(&session)).unwrap();
        assert_eq!(user, (id, "owner".to_string()));
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn a_cookie_without_its_key_is_like_an_unknown_cookie() {
        let (state, id, session) = signed_in();
        let other = another_browser(&state, &id);
        let page = from_page(&session);
        let ask = |changes: &[(&'static str, &str)]| {
            let mut headers = page.clone();
            headers.remove("x-portal-key");
            for (name, value) in changes {
                headers.insert(*name, value.parse().unwrap());
            }
            authenticated_user(&state, &headers)
        };
        let unknown_cookie = [
            ("cookie", "__Host-portal_web=unknown"),
            ("x-portal-key", &session.key),
        ];
        let unknown = ask(&unknown_cookie).unwrap_err();
        assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
        let unknown = json(unknown).await;

        let socket = |protocols: &str| ask(&[("sec-websocket-protocol", protocols)]);
        assert!(ask(&[("x-portal-key", &session.key)]).is_ok());
        assert!(socket(&format!("portal, {}", session.key)).is_ok());
        assert!(socket(&format!("portal,{}", session.key)).is_ok());
        for refused in [
            ask(&[]),
            ask(&[("x-portal-key", "")]),
            ask(&[("x-portal-key", &session.token)]),
            // Of another browser that is signed in as well.
            ask(&[("x-portal-key", &other.key)]),
            socket("portal"),
            socket("portal, "),
            socket(&session.key),
            socket(&format!("{}, portal", session.key)),
            socket(&format!("other, {}", session.key)),
            socket(&format!("portal, {}, more", session.key)),
            socket(&format!("portal, {}", other.key)),
        ] {
            let refused = refused.unwrap_err();
            assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(json(refused).await, unknown);
        }
    }

    #[tokio::test]
    async fn signing_out_ends_one_browser_or_all_of_them() {
        let (state, id, session) = signed_in();
        let other = another_browser(&state, &id);
        let sign_out = |headers: HeaderMap, everywhere| {
            let query = Query(SignOutQuery { everywhere });
            sign_out(State(state.clone()), headers, query)
        };
        let sessions = || count(&state, "SELECT COUNT(*) FROM web_sessions");
        let cleared = |response: &Response| {
            let cookie = response.headers()["set-cookie"].to_str().unwrap();
            cookie.starts_with("__Host-portal_web=;") && cookie.contains("Max-Age=0")
        };

        // With half a login the cookie goes, but nobody is signed out.
        let mut half = from_page(&session);
        half.remove("x-portal-key");
        let response = sign_out(half.clone(), false).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(cleared(&response));
        let response = sign_out(half, true).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(cleared(&response));
        assert_eq!(sessions(), 2);

        // Terminals and event streams that were opened with these logins.
        let open = |session| authenticated_login(&state, &from_page(session)).unwrap();
        let (this, that) = (open(&session), open(&other));
        let (this, that) = (this.over(&state), that.over(&state));
        tokio::pin!(this, that);
        let second = Duration::from_secs(1);
        let response = sign_out(from_page(&session), false).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(sessions(), 1);
        timeout(second, &mut this).await.unwrap();
        assert!(timeout(second / 10, &mut that).await.is_err());

        another_browser(&state, &id);
        let response = sign_out(from_page(&other), true).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(cleared(&response));
        assert_eq!(sessions(), 0);
        timeout(second, &mut that).await.unwrap();
    }

    #[test]
    fn the_client_address_is_what_the_nearest_proxy_saw() {
        let address = |value: &str| client_address(&request(&[("x-forwarded-for", value)]));
        assert_eq!(address("100.64.0.9"), "100.64.0.9");
        assert_eq!(address("10.0.0.1, fd7a:115c:a1e0::1"), "fd7a:115c:a1e0::1");
        assert_eq!(address("unknown"), "");
        assert_eq!(client_address(&HeaderMap::new()), "");
    }

    #[test]
    fn nothing_but_the_cookie_and_its_key_signs_a_request_in() {
        let (state, _, session) = signed_in();
        let ask = |headers: &HeaderMap| status(authenticated_user(&state, headers));
        assert_eq!(ask(&HeaderMap::new()), StatusCode::UNAUTHORIZED);
        // The tokens of the retired apps, and the halves of a login in their place.
        for token in ["wrong", &session.token, &session.key] {
            let bearer = format!("Bearer {token}");
            let headers = request(&[("authorization", &bearer), ("origin", ORIGIN)]);
            assert_eq!(ask(&headers), StatusCode::UNAUTHORIZED);
        }
    }

    #[test]
    fn the_cookie_is_found_between_others_and_never_guessed() {
        let state = server();
        let token = |cookies: &[&str]| {
            let mut headers = HeaderMap::new();
            for cookie in cookies {
                headers.append(
                    header::COOKIE,
                    HeaderValue::from_bytes(cookie.as_bytes()).unwrap(),
                );
            }
            session_token(&state, &headers).map(str::to_string)
        };
        let found = Some("abc".to_string());
        assert_eq!(token(&["__Host-portal_web=abc"]), found);
        assert_eq!(token(&["a=1; __Host-portal_web=abc;b=2"]), found);
        assert_eq!(token(&["a=1", "__Host-portal_web=abc"]), found);
        assert_eq!(
            token(&["\u{e9}=\u{fc}; flag; __Host-portal_web=abc"]),
            found
        );
        assert_eq!(token(&[]), None);
        assert_eq!(token(&["portal_web=abc"]), None);
        assert_eq!(token(&["x__Host-portal_web=abc"]), None);
        assert_eq!(token(&["__host-portal_web=abc"]), None);
        assert_eq!(
            token(&["__Host-portal_web=abc; __Host-portal_web=def"]),
            None
        );
        assert_eq!(
            token(&["__Host-portal_web=abc", "__Host-portal_web=abc"]),
            None
        );
    }

    #[test]
    fn cookies_are_locked_down_and_secure_on_https() {
        let mut state = server();
        assert_eq!(
            session_cookie(&state, "abc", ChronoDuration::days(30)),
            "__Host-portal_web=abc; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000; Secure"
        );
        state.public_url = "http://portal.localhost:8080".into();
        assert_eq!(
            session_cookie(&state, "", ChronoDuration::zero()),
            "portal_web=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
        );
    }

    #[test]
    fn sessions_slide_at_most_daily_and_end_after_ninety_days() {
        let state = test_state();
        let db = state.db.lock().unwrap();
        let id = Uuid::new_v4();
        insert_user(&db, id, "owner", "").unwrap();
        let start = Moment::now();
        let day = |days: i64| start.time + ChronoDuration::days(days);
        let sign_in_at = |now: &Moment| sign_in(&db, &id.to_string(), now);

        // Unused: gone after 30 days.
        let idle = sign_in_at(&start);
        assert_eq!(idle.expires_at, day(30));
        let find = |session: &NewSession, now| find(&db, &proof(session), now).unwrap();
        assert!(find(&idle, day(29)).is_some());
        assert!(find(&idle, day(30)).is_none());

        // Used: moves on, but not on every request, and not past the limit.
        let used = sign_in_at(&start);
        let refresh = |now| refresh(&db, &used.token, now).unwrap();
        let soon = start.time + ChronoDuration::hours(23);
        assert_eq!(refresh(soon), None);
        assert_eq!(refresh(day(25)), Some(day(55)));
        assert_eq!(refresh(day(25)), None);
        assert_eq!(refresh(day(50)), Some(day(80)));
        assert_eq!(refresh(day(75)), Some(day(90)));
        assert!(find(&used, day(89)).is_some());
        assert!(find(&used, day(90)).is_none());

        // The next sign-in removes what has expired.
        sign_in_at(&start.later(ChronoDuration::days(91)));
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM web_sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 1);
    }

    #[test]
    fn only_hashes_and_short_user_agents_are_stored() {
        let (state, _, session) = signed_in();
        let stored: (String, String) = state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT token_hash, key_hash FROM web_sessions", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!((session.token.len(), session.key.len()), (43, 43));
        let hashes = (token_hash(&session.token), token_hash(&session.key));
        assert_eq!(stored, hashes);
        let long = "x".repeat(5000);
        assert_eq!(user_agent(&request(&[("user-agent", &long)])).len(), 200);
        assert_eq!(user_agent(&request(&[("user-agent", "\u{e9}")])), "");
    }

    /// The whole visit through the handlers, with a real passkey ceremony.
    #[tokio::test]
    async fn a_browser_signs_in_is_recognized_and_signs_out() {
        let state = server();
        let mut device = authenticator();
        let setup = mint(&state, SetupMode::Setup, Some("owner")).unwrap();
        register(&state, &mut device, &setup).unwrap();
        let ours = request(&[("origin", ORIGIN), ("user-agent", "Firefox")]);
        let theirs = request(&[("origin", "https://evil.example")]);

        // Another site can neither start nor finish a sign-in here.
        let refused = start(State(state.clone()), theirs.clone()).await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        let begun = json(start(State(state.clone()), ours.clone()).await).await;
        let begun = owner::CeremonyStart {
            flow_id: begun["flow_id"].as_str().unwrap().into(),
            public_key: begun["public_key"].clone(),
        };
        let answer = answer(begun, &mut device).unwrap();
        let body = || Ok(Json(serde_json::from_value(answer.clone()).unwrap()));
        let refused = finish(State(state.clone()), theirs.clone(), body()).await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert!(!refused.headers().contains_key("set-cookie"));

        let done = finish(State(state.clone()), ours.clone(), body()).await;
        assert_eq!(done.status(), StatusCode::OK);
        assert_eq!(done.headers()["cache-control"], "no-store");
        assert!(done.headers()["set-cookie"].is_sensitive());
        let cookie = done.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(cookie.contains("; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000; Secure"));
        let done = json(done).await;
        assert_eq!(done["username"], "owner");
        assert!(done["id"].is_string());
        let again = finish(State(state.clone()), ours.clone(), body()).await;
        assert_eq!(again.status(), StatusCode::UNAUTHORIZED);
        assert!(json(again).await["error"].is_string());

        let mut browser = ours.clone();
        let pair = cookie.split(';').next().unwrap();
        browser.insert("cookie", HeaderValue::from_str(pair).unwrap());
        let half = current(State(state.clone()), browser.clone())
            .await
            .into_response();
        assert_eq!(half.status(), StatusCode::UNAUTHORIZED);
        let key = done["key"].as_str().unwrap();
        browser.insert("x-portal-key", key.parse().unwrap());
        let known = current(State(state.clone()), browser.clone())
            .await
            .into_response();
        assert_eq!(known.status(), StatusCode::OK);
        assert!(!known.headers().contains_key("set-cookie"));
        // A day later the same question also moves the expiry date.
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE web_sessions SET expires_at = ?1",
                [(Utc::now() + ChronoDuration::days(28)).to_rfc3339()],
            )
            .unwrap();
        let known = current(State(state.clone()), browser.clone())
            .await
            .into_response();
        assert!(
            known.headers()["set-cookie"]
                .to_str()
                .unwrap()
                .starts_with(pair)
        );

        let mut forged = browser.clone();
        forged.insert("origin", HeaderValue::from_static("https://evil.example"));
        let this_one = || Query(SignOutQuery::default());
        let refused = sign_out(State(state.clone()), forged, this_one()).await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 1);
        let ended = sign_out(State(state.clone()), browser.clone(), this_one()).await;
        assert_eq!(ended.status(), StatusCode::NO_CONTENT);
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 0);
        let unknown = current(State(state.clone()), browser).await.into_response();
        assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
        // Signing out twice, or without a cookie, is fine.
        let ended = sign_out(State(state), ours, this_one()).await;
        assert_eq!(ended.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn a_passkey_reset_ends_every_login_and_what_it_opened() {
        let state = server();
        let mut device = authenticator();
        let setup = mint(&state, SetupMode::Setup, Some("owner")).unwrap();
        register(&state, &mut device, &setup).unwrap();
        let begin = |device: &mut _| {
            let begun = owner::login_start(&state, "").unwrap();
            serde_json::from_value(answer(begun, device).unwrap()).unwrap()
        };
        let finish = |request| {
            owner::login_finish(&state, request, |db, passkey| {
                create(db, passkey, "", Device::default(), &Moment::now())
            })
        };
        let session = finish(begin(&mut device)).unwrap();
        finish(begin(&mut device)).unwrap();
        let browser = authenticated_login(&state, &from_page(&session)).unwrap();
        let open = browser.over(&state);
        tokio::pin!(open);
        // Another passkey changes nothing for browsers that are signed in.
        let add = mint(&state, SetupMode::Add, None).unwrap();
        register(&state, &mut authenticator(), &add).unwrap();
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 2);
        let second = Duration::from_secs(1);
        assert!(timeout(second / 10, &mut open).await.is_err());

        let halfway = begin(&mut device);
        let reset = mint(&state, SetupMode::Reset, None).unwrap();
        register(&state, &mut authenticator(), &reset).unwrap();
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 0);
        timeout(second, &mut open).await.unwrap();
        // A sign-in that began before the reset cannot finish after it.
        assert!(finish(halfway).is_err());
        assert_eq!(count(&state, "SELECT COUNT(*) FROM web_sessions"), 0);
    }
}
