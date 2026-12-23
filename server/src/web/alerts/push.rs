//! What goes to a push service: a text that only the browser can read (RFC 8291 and 8188),
//! and a signature that shows which server sent it (RFC 8292).
use super::*;
use openssl::bn::{BigNum, BigNumContext};
use openssl::derive::Deriver;
use openssl::ec::{EcGroup, EcKey, EcPoint, PointConversionForm};
use openssl::ecdsa::EcdsaSig;
use openssl::hash::MessageDigest;
use openssl::nid::Nid;
use openssl::pkey::{PKey, Private, Public};
use openssl::sign::Signer;
use openssl::symm::{Cipher, encrypt_aead};
use url::Position;

/// The push services of browsers: Google, Google's test channels, Mozilla, Apple and
/// Microsoft. `*` stands for one name.
///
/// A login says where its alerts go. If that could be any address, somebody with a stolen
/// login could let this server call machines in the owner's own network.
const SERVICES: [&str; 5] = [
    "fcm.googleapis.com",
    "jmt17.google.com",
    "updates.push.services.mozilla.com",
    "*.push.apple.com",
    "*.notify.windows.com",
];
const MAX_ENDPOINT_BYTES: usize = 2048;

const PUBLIC_KEY_BYTES: usize = 65;
const PRIVATE_KEY_BYTES: usize = 32;
const AUTH_BYTES: usize = 16;
const SALT_BYTES: usize = 16;
const TAG_BYTES: usize = 16;
/// Larger than any message, because each is one record.
const RECORD_BYTES: u32 = 4096;
/// Every message gets this length, so that a push service cannot tell them apart by it.
/// Services take 4096 bytes at most, and some pass on less.
pub(super) const TEXT_BYTES: usize = 2560;
/// What a push service can write to when a server misbehaves. Apple insists on one.
const CONTACT: &str = "https://github.com/digitalpals/portal";
/// A signature is good for this long, 24 hours at most.
const SIGNATURE_HOURS: i64 = 12;

/// Where a browser gets its messages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Address {
    pub(super) host: String,
    /// With the query. Whoever knows it can send to it, so it never goes to a log.
    pub(super) path: String,
}

impl Address {
    pub(super) fn parse(endpoint: &str) -> Result<Self> {
        let url = Url::parse(endpoint)
            .ok()
            .filter(|_| endpoint.len() <= MAX_ENDPOINT_BYTES)
            .context("the browser gave an address for alerts that is not valid")?;
        let is_plain = url.scheme() == "https"
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none();
        let host = url.host_str().unwrap_or_default();
        if !is_plain || !SERVICES.iter().any(|service| is_at(host, service)) {
            bail!(
                "Portal sends alerts only through the push services of Google, Mozilla, Apple and Microsoft"
            );
        }
        Ok(Self {
            host: host.to_string(),
            path: url[Position::BeforePath..Position::AfterQuery].to_string(),
        })
    }
}

fn is_at(host: &str, service: &str) -> bool {
    match service.strip_prefix('*') {
        Some(domain) => host
            .strip_suffix(domain)
            .is_some_and(|name| !name.is_empty() && !name.contains('.')),
        None => host == service,
    }
}

/// The keys of one browser. Only that browser can read what is encrypted for it.
pub(super) struct Subscriber {
    public_key: EcKey<Public>,
    public_bytes: Vec<u8>,
    auth: Vec<u8>,
}

impl Subscriber {
    pub(super) fn parse(p256dh: &str, auth: &str) -> Result<Self> {
        let parse = || -> Result<Self> {
            let public_bytes = decode(p256dh)?;
            let auth = decode(auth)?;
            if public_bytes.len() != PUBLIC_KEY_BYTES || auth.len() != AUTH_BYTES {
                bail!("wrong length");
            }
            let group = curve()?;
            let point = EcPoint::from_bytes(&group, &public_bytes, &mut *BigNumContext::new()?)?;
            let public_key = EcKey::from_public_key(&group, &point)?;
            // A point beside the curve could tell something about the key that meets it.
            public_key.check_key()?;
            Ok(Self {
                public_key,
                public_bytes,
                auth,
            })
        };
        parse().map_err(|_| anyhow!("the browser gave a key for alerts that is not valid"))
    }

    /// A name for the alerts of one terminal, so that the push service can drop the older
    /// one of two. It says nothing about the terminal, and is another one for every device.
    pub(super) fn topic(&self, session_id: Uuid) -> String {
        let mut hash = Sha256::new();
        hash.update(b"Portal alert topic");
        hash.update(&self.auth);
        hash.update(session_id.as_bytes());
        URL_SAFE_NO_PAD.encode(&hash.finalize()[..18])
    }

    /// The body of a push message. `text` can be [`TEXT_BYTES`] long.
    pub(super) fn encrypt(&self, text: &[u8]) -> Result<Vec<u8>> {
        if text.len() > TEXT_BYTES {
            bail!("this alert is too long");
        }
        let mut salt = [0; SALT_BYTES];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        let sender = EcKey::generate(&*curve()?)?;
        self.encrypt_with(text, &sender, &salt, TEXT_BYTES)
    }

    fn encrypt_with(
        &self,
        text: &[u8],
        sender: &EcKey<Private>,
        salt: &[u8; SALT_BYTES],
        length: usize,
    ) -> Result<Vec<u8>> {
        let (private, public) = (
            PKey::from_ec_key(sender.clone())?,
            PKey::from_ec_key(self.public_key.clone())?,
        );
        let mut deriver = Deriver::new(&private)?;
        deriver.set_peer(&public)?;
        let shared = deriver.derive_to_vec()?;

        let sender = public_bytes(sender)?;
        let info = [b"WebPush: info\0", &self.public_bytes[..], &sender].concat();
        let secret = hmac(&hmac(&self.auth, &shared)?, &[&info[..], &[1]].concat())?;
        encrypt_record(&secret, salt, &sender, text, length)
    }
}

/// The `aes128gcm` content encoding with everything in one record, filled up to `length`.
fn encrypt_record(
    secret: &[u8],
    salt: &[u8; SALT_BYTES],
    key_id: &[u8],
    text: &[u8],
    length: usize,
) -> Result<Vec<u8>> {
    let random = hmac(salt, secret)?;
    let key = hmac(&random, b"Content-Encoding: aes128gcm\0\x01")?;
    let nonce = hmac(&random, b"Content-Encoding: nonce\0\x01")?;
    // The mark of the last record, then the filling.
    let mut record = [text, &[2]].concat();
    record.resize(record.len().max(length + 1), 0);
    let mut tag = [0; TAG_BYTES];
    let sealed = encrypt_aead(
        Cipher::aes_128_gcm(),
        &key[..16],
        Some(&nonce[..12]),
        &[],
        &record,
        &mut tag,
    )?;
    let mut body = salt.to_vec();
    body.extend(RECORD_BYTES.to_be_bytes());
    body.push(u8::try_from(key_id.len())?);
    body.extend(key_id);
    body.extend(sealed);
    body.extend(tag);
    Ok(body)
}

/// The key pair that browsers know this server by. They tell their push service, which
/// then takes no messages from anybody else.
pub(super) struct ServerKey(EcKey<Private>);

impl ServerKey {
    pub(super) fn generate() -> Result<Self> {
        Ok(Self(EcKey::generate(&*curve()?)?))
    }

    pub(super) fn from_text(text: &str) -> Result<Self> {
        let group = curve()?;
        let private = BigNum::from_slice(&decode(text)?)?;
        let mut public = EcPoint::new(&group)?;
        public.mul_generator2(&group, &private, &mut *BigNumContext::new()?)?;
        let key = EcKey::from_private_components(&group, &private, &public)?;
        key.check_key()?;
        Ok(Self(key))
    }

    pub(super) fn to_text(&self) -> Result<String> {
        let private = self
            .0
            .private_key()
            .to_vec_padded(PRIVATE_KEY_BYTES as i32)?;
        Ok(URL_SAFE_NO_PAD.encode(private))
    }

    pub(super) fn public_text(&self) -> Result<String> {
        Ok(URL_SAFE_NO_PAD.encode(public_bytes(&self.0)?))
    }

    /// The `Authorization` header for one push service.
    pub(super) fn authorization(&self, address: &Address, now: DateTime<Utc>) -> Result<String> {
        let claims = json!({
            "aud": format!("https://{}", address.host),
            "exp": (now + ChronoDuration::hours(SIGNATURE_HOURS)).timestamp(),
            "sub": CONTACT,
        });
        let header = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
        let signed = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        let signature = EcdsaSig::sign(&Sha256::digest(&signed), &self.0)?;
        let half = PRIVATE_KEY_BYTES as i32;
        let signature = [
            signature.r().to_vec_padded(half)?,
            signature.s().to_vec_padded(half)?,
        ]
        .concat();
        Ok(format!(
            "vapid t={signed}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signature),
            self.public_text()?
        ))
    }
}

fn curve() -> Result<EcGroup> {
    Ok(EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?)
}

fn public_bytes(key: &EcKey<Private>) -> Result<Vec<u8>> {
    let form = PointConversionForm::UNCOMPRESSED;
    let mut context = BigNumContext::new()?;
    Ok(key.public_key().to_bytes(key.group(), form, &mut context)?)
}

/// HMAC-SHA-256. With one block of output it is also both halves of HKDF.
fn hmac(key: &[u8], text: &[u8]) -> Result<Vec<u8>> {
    let key = PKey::hmac(key)?;
    let mut signer = Signer::new(MessageDigest::sha256(), &key)?;
    Ok(signer.sign_oneshot_to_vec(text)?)
}

/// Browsers write base64url without padding, but not all of them always did.
fn decode(text: &str) -> Result<Vec<u8>> {
    Ok(URL_SAFE_NO_PAD.decode(text.trim_end_matches('='))?)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use openssl::symm::decrypt_aead;

    const FCM: &str = "https://fcm.googleapis.com/fcm/send/abc:def?x=1";

    /// The browser's side: its keys, and reading what arrives.
    pub(in crate::web::alerts) struct Browser {
        key: EcKey<Private>,
        auth: Vec<u8>,
    }

    impl Browser {
        pub(in crate::web::alerts) fn new() -> Self {
            Self {
                key: EcKey::generate(&curve().unwrap()).unwrap(),
                auth: Uuid::new_v4().as_bytes().to_vec(),
            }
        }

        pub(in crate::web::alerts) fn subscription(&self, endpoint: &str) -> Value {
            json!({
                "endpoint": endpoint,
                "expirationTime": null,
                "keys": {
                    "p256dh": URL_SAFE_NO_PAD.encode(public_bytes(&self.key).unwrap()),
                    "auth": URL_SAFE_NO_PAD.encode(&self.auth),
                },
            })
        }

        pub(in crate::web::alerts) fn read(&self, body: &[u8]) -> Vec<u8> {
            let (salt, rest) = body.split_at(SALT_BYTES);
            assert_eq!(rest[..5], [0, 0, 16, 0, 65]);
            let (sender, sealed) = rest[5..].split_at(PUBLIC_KEY_BYTES);
            let group = curve().unwrap();
            let mut context = BigNumContext::new().unwrap();
            let point = EcPoint::from_bytes(&group, sender, &mut context).unwrap();
            let theirs =
                PKey::from_ec_key(EcKey::from_public_key(&group, &point).unwrap()).unwrap();
            let own = PKey::from_ec_key(self.key.clone()).unwrap();
            let mut deriver = Deriver::new(&own).unwrap();
            deriver.set_peer(&theirs).unwrap();
            let shared = deriver.derive_to_vec().unwrap();
            let own = public_bytes(&self.key).unwrap();
            let info = [b"WebPush: info\0", &own[..], sender, &[1]].concat();
            let secret = hmac(&hmac(&self.auth, &shared).unwrap(), &info).unwrap();
            let random = hmac(salt, &secret).unwrap();
            let key = hmac(&random, b"Content-Encoding: aes128gcm\0\x01").unwrap();
            let nonce = hmac(&random, b"Content-Encoding: nonce\0\x01").unwrap();
            let (text, tag) = sealed.split_at(sealed.len() - TAG_BYTES);
            let cipher = Cipher::aes_128_gcm();
            let mut text =
                decrypt_aead(cipher, &key[..16], Some(&nonce[..12]), &[], text, tag).unwrap();
            while text.pop() == Some(0) {}
            text
        }
    }

    /// The claims of a signature that is good, or a panic.
    pub(in crate::web::alerts) fn verify(authorization: &str) -> Value {
        let (token, key) = authorization
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        let (signed, signature) = token.rsplit_once('.').unwrap();
        let (header, claims) = signed.split_once('.').unwrap();
        let read =
            |text: &str| -> Value { serde_json::from_slice(&decode(text).unwrap()).unwrap() };
        assert_eq!(read(header), json!({"typ": "JWT", "alg": "ES256"}));
        let group = curve().unwrap();
        let mut context = BigNumContext::new().unwrap();
        let point = EcPoint::from_bytes(&group, &decode(key).unwrap(), &mut context).unwrap();
        let key = EcKey::from_public_key(&group, &point).unwrap();
        let signature = decode(signature).unwrap();
        assert_eq!(signature.len(), 64);
        let half = |bytes| BigNum::from_slice(bytes).unwrap();
        let signature =
            EcdsaSig::from_private_components(half(&signature[..32]), half(&signature[32..]))
                .unwrap();
        assert!(signature.verify(&Sha256::digest(signed), &key).unwrap());
        read(claims)
    }

    #[test]
    fn encrypts_the_example_of_rfc_8291() {
        let browser = Subscriber::parse(
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
            "BTBZMqHH6r4Tts7J_aSIgg",
        )
        .unwrap();
        let sender = ServerKey::from_text("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap();
        assert_eq!(
            sender.public_text().unwrap(),
            "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
        );
        let salt = decode("DGv6ra1nlYgDCS1FRnbzlw")
            .unwrap()
            .try_into()
            .unwrap();
        let text = b"When I grow up, I want to be a watermelon";
        let body = browser
            .encrypt_with(text, &sender.0, &salt, text.len())
            .unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(body),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml\
             mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT\
             pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn encrypts_the_example_of_rfc_8188() {
        let secret = decode("yqdlZ-tYemfogSmv7Ws5PQ").unwrap();
        let salt = decode("I1BsxtFttlv3u_Oo94xnmw")
            .unwrap()
            .try_into()
            .unwrap();
        let text = b"I am the walrus";
        let body = encrypt_record(&secret, &salt, b"", text, text.len()).unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(body),
            "I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg"
        );
    }

    #[test]
    fn signs_like_the_example_of_rfc_8292() {
        let example = "vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3\
             B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1ha\
             Wx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_H\
             LGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, \
             k=BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dR\
             uU_RCPCfA5aq9ojSwk5Y2EmClBPs";
        assert_eq!(verify(example)["sub"], "mailto:push@example.com");

        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let address = Address::parse(FCM).unwrap();
        // Numbers of the signature that start with a zero are there now and then.
        for _ in 0..300 {
            let key = ServerKey::generate().unwrap();
            let claims = verify(&key.authorization(&address, now).unwrap());
            let expected = json!({
                "aud": "https://fcm.googleapis.com",
                "exp": 1_800_000_000 + 12 * 3600,
                "sub": "https://github.com/digitalpals/portal",
            });
            assert_eq!(claims, expected);
            let copy = ServerKey::from_text(&key.to_text().unwrap()).unwrap();
            assert_eq!(copy.public_text().unwrap(), key.public_text().unwrap());
        }
    }

    #[test]
    fn a_push_service_sees_the_same_length_every_time() {
        let browser = Browser::new();
        let subscription = browser.subscription(FCM);
        let key = |name: &str| subscription["keys"][name].as_str().unwrap();
        let subscriber = Subscriber::parse(key("p256dh"), key("auth")).unwrap();
        for text in [&b""[..], b"short", &[b'x'; TEXT_BYTES]] {
            let body = subscriber.encrypt(text).unwrap();
            assert_eq!(body.len(), 86 + TEXT_BYTES + 1 + TAG_BYTES);
            assert_eq!(browser.read(&body), text);
        }
        assert!(subscriber.encrypt(&[b'x'; TEXT_BYTES + 1]).is_err());
        let once = subscriber.encrypt(b"short").unwrap();
        assert_ne!(once, subscriber.encrypt(b"short").unwrap());
    }

    #[test]
    fn a_topic_tells_only_that_two_alerts_belong_together() {
        let topic = |auth: &str, id: u128| {
            let key = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
            Subscriber::parse(key, auth)
                .unwrap()
                .topic(Uuid::from_u128(id))
        };
        let (one, other) = ("BTBZMqHH6r4Tts7J_aSIgg", "BTBZMqHH6r4Tts7J_aSIgw");
        assert_eq!(topic(one, 1), topic(one, 1));
        assert_ne!(topic(one, 1), topic(one, 2));
        assert_ne!(topic(one, 1), topic(other, 1));
        assert_eq!(topic(one, 1).len(), 24);
    }

    #[test]
    fn alerts_go_to_the_push_services_of_browsers_only() {
        let address = Address::parse(FCM).unwrap();
        assert_eq!(
            (address.host.as_str(), address.path.as_str()),
            ("fcm.googleapis.com", "/fcm/send/abc:def?x=1")
        );
        for endpoint in [
            "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
            "https://web.push.apple.com/QGk",
            "https://wns2-am3p.notify.windows.com/w/?token=BQ%3d",
            "https://FCM.googleapis.com:443/fcm/send/x",
        ] {
            assert!(Address::parse(endpoint).is_ok(), "{endpoint}");
        }
        for endpoint in [
            "",
            "fcm.googleapis.com/x",
            "http://fcm.googleapis.com/x",
            "https://fcm.googleapis.com:8443/x",
            "https://john@fcm.googleapis.com/x",
            "https://:secret@fcm.googleapis.com/x",
            "https://fcm.googleapis.com/x#y",
            "https://fcm.googleapis.com.evil.example/x",
            "https://evilfcm.googleapis.com/x",
            "https://a.fcm.googleapis.com/x",
            "https://notify.windows.com/x",
            "https://.notify.windows.com/x",
            "https://a.b.notify.windows.com/x",
            "https://evilnotify.windows.com/x",
            "https://10.0.0.12/x",
            "https://100.64.0.1/x",
            "https://[::1]/x",
            "https://localhost/x",
            "https://nas.tail1234.ts.net/x",
            "file:///etc/passwd",
        ] {
            assert!(Address::parse(endpoint).is_err(), "{endpoint}");
        }
        let long = format!(
            "https://fcm.googleapis.com/{}",
            "x".repeat(MAX_ENDPOINT_BYTES)
        );
        assert!(Address::parse(&long).is_err());
        // Nothing in an address can start a second header.
        let path = Address::parse("https://fcm.googleapis.com/a\r\nX: y b")
            .unwrap()
            .path;
        assert!(!path.contains(['\r', '\n', ' ']), "{path}");
    }

    #[test]
    fn a_key_that_is_none_is_refused() {
        let good = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
        let auth = "BTBZMqHH6r4Tts7J_aSIgg";
        assert!(Subscriber::parse(&format!("{good}="), &format!("{auth}==")).is_ok());
        let beside_the_curve = URL_SAFE_NO_PAD.encode([&[4][..], &[7; 64]].concat());
        for (key, auth) in [
            ("", auth),
            (&good[1..], auth),
            (&beside_the_curve, auth),
            (good, ""),
            (good, "BTBZMqHH6r4Tts7J_aSI"),
            (good, "not base64!"),
        ] {
            assert!(Subscriber::parse(key, auth).is_err());
        }
    }
}
