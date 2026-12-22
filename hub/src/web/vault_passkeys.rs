//! The vault secret, sealed for each of the owner's passkeys.
//!
//! The web client derives a key from the passkey itself (the WebAuthn PRF
//! extension) and seals the vault secret with it. The Hub stores the result and
//! never sees the key or the secret, so signing in with the passkey is all a
//! browser needs to open the vault, and the Hub's database alone opens nothing.
//!
//! What is stored first stays, so a stolen login cannot replace the secret that
//! entries are encrypted with. If it stores something before the owner's first
//! sign-in, the owner needs a passkey reset. Nothing is lost then: no entry uses a
//! secret that was never made. Only a passkey reset, or the owner who emptied the
//! vault, starts over.
use super::*;
use webauthn_rs::prelude::Passkey;

const MAX_SEALED_CHARS: usize = 1024;
const MAX_SECRET_ID_CHARS: usize = 64;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/vault/passkeys", get(list).delete(start_over))
        .route("/api/vault/passkeys/:credential_id", put(store))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct SealedList {
    passkeys: Vec<Sealed>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct Sealed {
    credential_id: String,
    /// `None` for a passkey that cannot open the vault yet.
    sealed_secret: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SealRequest {
    sealed_secret: String,
    /// Tells secrets apart without telling anything about them.
    secret_id: String,
}

#[derive(Debug, PartialEq, Eq)]
enum Stored {
    Yes,
    UnknownPasskey,
    /// This passkey has its copy, or the vault has another secret.
    Taken,
}

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    let sealed = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| load(&db, &user_id));
    match sealed {
        Ok(passkeys) => browser::private(Json(SealedList { passkeys })),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn store(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(credential_id): AxumPath<String>,
    Json(request): Json<SealRequest>,
) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    if !is_short_base64(&request.sealed_secret, MAX_SEALED_CHARS)
        || !is_short_base64(&request.secret_id, MAX_SECRET_ID_CHARS)
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            anyhow!("invalid sealed vault secret"),
        );
    }
    let stored = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| save(&db, &user_id, &credential_id, &request));
    match stored {
        Ok(Stored::Yes) => StatusCode::NO_CONTENT.into_response(),
        Ok(Stored::UnknownPasskey) => json_error(
            StatusCode::NOT_FOUND,
            anyhow!("this passkey is not registered to the Hub owner"),
        ),
        Ok(Stored::Taken) => json_error(
            StatusCode::CONFLICT,
            anyhow!("the vault already has a secret"),
        ),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

/// Forget the secret of an empty vault, so that the next browser makes a new one.
async fn start_over(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (user_id, _) = match authenticated_user(&state, &headers) {
        Ok(user) => user,
        Err(response) => return response,
    };
    match forget_when_empty(&state, &user_id) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => json_error(
            StatusCode::CONFLICT,
            anyhow!("the vault is not empty; another device may have added something"),
        ),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

/// False while the vault holds anything: some entry may need the secret.
fn forget_when_empty(state: &AppState, user_id: &str) -> Result<bool> {
    {
        let db = state
            .db
            .lock()
            .map_err(|_| anyhow!("database lock poisoned"))?;
        let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
        let services = load_sync_v2_db(&tx, user_id)?;
        if services
            .get("vault")
            .is_some_and(|vault| holds_entries(&vault.payload))
        {
            return Ok(false);
        }
        forget(&tx, user_id)?;
        audit_db(&tx, "vault_started_over", Some(user_id), json!({}))?;
        tx.commit()?;
    }
    // These devices hold the old secret, which opens nothing any more.
    for device in list_vault_enrollments(state, user_id, Some("all"))? {
        revoke_vault_enrollment(state, user_id, &device.id)?;
    }
    Ok(true)
}

fn holds_entries(vault: &Value) -> bool {
    ["keys", "secrets"].iter().any(|kind| {
        vault
            .get(kind)
            .is_some_and(|entries| entries.as_array().is_none_or(|list| !list.is_empty()))
    })
}

fn is_short_base64(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.len() <= limit
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/=-_".contains(&byte))
}

/// How browsers write the ID of a passkey.
fn credential_id(passkey: &Passkey) -> String {
    URL_SAFE_NO_PAD.encode(passkey.cred_id())
}

fn load(db: &Connection, user_id: &str) -> Result<Vec<Sealed>> {
    owner::load_passkeys(db, user_id)?
        .iter()
        .map(|(_, passkey)| {
            let credential_id = credential_id(passkey);
            let sealed_secret = db
                .query_row(
                    "SELECT sealed_secret FROM vault_passkeys WHERE user_id = ?1 AND credential_id = ?2",
                    [user_id, &credential_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(Sealed {
                credential_id,
                sealed_secret,
            })
        })
        .collect()
}

fn save(db: &Connection, user_id: &str, credential: &str, request: &SealRequest) -> Result<Stored> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let known = owner::load_passkeys(&tx, user_id)?
        .iter()
        .any(|(_, passkey)| credential_id(passkey) == credential);
    if !known {
        return Ok(Stored::UnknownPasskey);
    }
    // Two browsers can make the first secret at the same moment. One of them wins,
    // and a second passkey only ever gets the secret that is there already.
    let taken: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM vault_passkeys
         WHERE user_id = ?1 AND (credential_id = ?2 OR secret_id != ?3))",
        [user_id, credential, &request.secret_id],
        |row| row.get(0),
    )?;
    if taken {
        return Ok(Stored::Taken);
    }
    tx.execute(
        "INSERT INTO vault_passkeys (user_id, credential_id, secret_id, sealed_secret, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            user_id,
            credential,
            request.secret_id,
            request.sealed_secret,
            Utc::now().to_rfc3339()
        ],
    )?;
    audit_db(&tx, "vault_passkey_added", Some(user_id), json!({}))?;
    tx.commit()?;
    Ok(Stored::Yes)
}

/// The passkeys are gone, and with them every way to open what was sealed for them.
pub(super) fn forget(db: &Connection, user_id: &str) -> Result<()> {
    db.execute("DELETE FROM vault_passkeys WHERE user_id = ?1", [user_id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use owner::SetupMode;
    use owner::tests::{authenticator, hub, mint, register};

    fn enroll(state: &AppState, mode: SetupMode) {
        let name = matches!(mode, SetupMode::Setup).then_some("owner");
        let token = mint(state, mode, name).unwrap();
        register(state, &mut authenticator(), &token, None).unwrap();
    }

    fn user_id(state: &AppState) -> String {
        let db = state.db.lock().unwrap();
        owner::load_owner(&db).unwrap().unwrap().id
    }

    fn sealed(state: &AppState) -> Vec<Sealed> {
        let user_id = user_id(state);
        load(&state.db.lock().unwrap(), &user_id).unwrap()
    }

    fn put(state: &AppState, credential: &str, secret: &str, secret_id: &str) -> Stored {
        let request = SealRequest {
            sealed_secret: secret.into(),
            secret_id: secret_id.into(),
        };
        let user_id = user_id(state);
        save(&state.db.lock().unwrap(), &user_id, credential, &request).unwrap()
    }

    #[test]
    fn the_first_secret_stays_until_a_reset() {
        let state = hub();
        enroll(&state, SetupMode::Setup);
        let first = sealed(&state).remove(0);
        assert_eq!(first.sealed_secret, None);
        assert_eq!(
            put(&state, "somebody-else", "AAAA", "one"),
            Stored::UnknownPasskey
        );
        assert_eq!(
            put(&state, &first.credential_id, "AAAA", "one"),
            Stored::Yes
        );
        // Neither the same nor another secret replaces it.
        for id in ["one", "two"] {
            assert_eq!(put(&state, &first.credential_id, "BBBB", id), Stored::Taken);
        }

        enroll(&state, SetupMode::Add);
        let added = sealed(&state)
            .into_iter()
            .find(|passkey| passkey.credential_id != first.credential_id)
            .unwrap();
        assert_eq!(added.sealed_secret, None);
        assert_eq!(
            put(&state, &added.credential_id, "CCCC", "two"),
            Stored::Taken
        );
        assert_eq!(
            put(&state, &added.credential_id, "CCCC", "one"),
            Stored::Yes
        );
        let mut secrets: Vec<_> = sealed(&state)
            .into_iter()
            .filter_map(|passkey| passkey.sealed_secret)
            .collect();
        secrets.sort();
        assert_eq!(secrets, ["AAAA", "CCCC"]);

        enroll(&state, SetupMode::Reset);
        let fresh = sealed(&state);
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].sealed_secret, None);
        assert_eq!(
            put(&state, &fresh[0].credential_id, "DDDD", "two"),
            Stored::Yes
        );
    }

    #[test]
    fn an_empty_vault_can_start_over() {
        let state = hub();
        enroll(&state, SetupMode::Setup);
        let user = user_id(&state);
        let passkey = sealed(&state).remove(0).credential_id;
        assert_eq!(put(&state, &passkey, "AAAA", "one"), Stored::Yes);
        let ask = |name: &str| {
            let request = VaultEnrollmentCreateRequest {
                device_name: name.into(),
                public_key_algorithm: "RSA-OAEP-SHA256".into(),
                public_key_der_base64: "AAAA".into(),
                pairing_id: None,
            };
            create_vault_enrollment(&state, &user, request).unwrap();
        };
        ask("phone");
        ask("tablet");
        let fill = |payload: Value| {
            let current = load_sync_v2(&state, &user).unwrap()["vault"].clone();
            let put = SyncV2ServicePut {
                expected_revision: current.revision,
                payload,
                tombstones: json!([]),
            };
            let services = HashMap::from([("vault".to_string(), put)]);
            save_sync_v2(&state, &user, SyncV2PutRequest { services }).unwrap();
        };
        let waiting = || {
            let pending = list_vault_enrollments(&state, &user, None).unwrap();
            pending.len()
        };

        // The secret stays as long as anything can need it.
        for payload in [
            json!({"keys": [{"id": "a"}]}),
            json!({"keys": [], "secrets": [{"id": "tv"}]}),
            json!({"keys": "damaged"}),
        ] {
            fill(payload);
            assert!(!forget_when_empty(&state, &user).unwrap());
            assert!(sealed(&state)[0].sealed_secret.is_some());
            assert_eq!(waiting(), 2);
        }

        fill(json!({"keys": [], "secrets": []}));
        assert!(forget_when_empty(&state, &user).unwrap());
        assert_eq!(sealed(&state)[0].sealed_secret, None);
        assert_eq!(waiting(), 0);
        assert_eq!(put(&state, &passkey, "BBBB", "two"), Stored::Yes);
    }

    #[test]
    fn a_sealed_secret_is_short_base64() {
        assert!(is_short_base64("aA0+/-_=", 8));
        assert!(!is_short_base64("", 8));
        assert!(!is_short_base64("AAAAAAAAA", 8));
        assert!(!is_short_base64("<script>", 8));
    }
}
