//! Names by which the owner recognises a browser or a passkey in a list. They come from
//! what a browser says about itself, which can be a lie, so nothing depends on them.
use super::*;
use webauthn_rs::prelude::RegisterPublicKeyCredential;

/// The first that fits counts: most browsers also call themselves Chrome or Safari.
const BROWSERS: [(&str, &str); 11] = [
    ("Edg", "Edge"),
    ("OPR/", "Opera"),
    ("SamsungBrowser/", "Samsung Internet"),
    ("Vivaldi/", "Vivaldi"),
    ("Firefox/", "Firefox"),
    ("FxiOS/", "Firefox"),
    ("CriOS/", "Chrome"),
    ("Chromium/", "Chromium"),
    ("Chrome/", "Chrome"),
    ("Safari/", "Safari"),
    // An app on the home screen of an iPhone leaves out the rest.
    ("AppleWebKit/", "Safari"),
];
/// Android also calls itself Linux, and an iPhone is "like Mac OS X".
const SYSTEMS: [(&str, &str); 8] = [
    ("iPhone", "iPhone"),
    ("iPad", "iPad"),
    ("Android", "Android"),
    ("CrOS", "ChromeOS"),
    ("Windows", "Windows"),
    ("Macintosh", "Mac"),
    ("Linux", "Linux"),
    ("BSD", "BSD"),
];

/// Who made a passkey (AAGUID). From
/// <https://github.com/passkeydeveloper/passkey-authenticator-aaguids>.
const MAKERS: [(&str, &str); 19] = [
    (
        "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4",
        "Google Password Manager",
    ),
    ("fbfc3007-154e-4ecc-8c0b-6e020557d7bd", "iCloud Keychain"),
    ("dd4ec289-e01d-41c9-bb89-70fa845d4bf2", "iCloud Keychain"),
    ("08987058-cadc-4b81-b6e1-30de50dcbe96", "Windows Hello"),
    ("9ddd1817-af5a-4672-a2b9-3e3dd95000a9", "Windows Hello"),
    ("6028b017-b1d4-4c02-b4b3-afcdafc96bb2", "Windows Hello"),
    (
        "d3452668-01fd-4c12-926c-83a4204853aa",
        "Microsoft Password Manager",
    ),
    ("bada5566-a7aa-401f-bd96-45619a55120d", "1Password"),
    ("d548826e-79b4-db40-a3d8-11116f7e8349", "Bitwarden"),
    ("50726f74-6f6e-5061-7373-50726f746f6e", "Proton Pass"),
    ("53414d53-554e-4700-0000-000000000000", "Samsung Pass"),
    ("531126d6-e717-415c-9320-3d9aa6981239", "Dashlane"),
    ("b84e4048-15dc-4dd0-8640-f4f60813c8af", "NordPass"),
    ("0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6", "Keeper"),
    ("f3809540-7f14-49c1-a8b3-8f813b225541", "Enpass"),
    ("b78a0a55-6ef8-d246-a042-ba0f6d55050c", "LastPass"),
    ("fdb141b2-5d84-443e-8a35-4698c205a502", "KeePassXC"),
    ("adce0002-35bc-c60a-648b-0b25f1f05503", "Chrome on Mac"),
    ("771b48fd-d3d4-4f74-9232-fc157ab0507a", "Edge on Mac"),
];
/// The first part of those that Yubico uses, one for each kind of key and firmware. From
/// <https://github.com/JMarkstrom/aaguids>.
const YUBIKEYS: &str = "\
    cb69481e ee882879 fa2b99dc 2fc0579f a25342c0 d7781e5d c1f9a0bc fcc0118f 79f3c8ba 1ac71f64 \
    6ab56fad f4ce5fc0 662ef48a b2c1a50b 0ebd9f2c 3aa78eb1 19083c3d ff4dac45 73bb0cd4 57f7de54 \
    905b4cb4 20ac7a17 4599062e 0a357157 c5ef55ff a02167b9 24673149 03012cb7 85203421 7b96457d \
    3a662962 b90e7dc1 3b24bf49 d8522d9f 83c47309 dd86a2da 7409272d 8c39ee86 ad08c78a 9dd8d593 \
    7d1351a6 90636e1f 34744913 97e6a830 6ec5cff2 ba0a9266 f8a011f3 6d44ba9b b92c3f9a 149a2021 \
    a4e9fc6d e77e3c64 b7d3f68e 0f083f18 0bb43545 47ab2fb4 ed042a3a 9ff4cc65 72c6b72d 24083bcb";

/// What the page says about where it runs. A user agent does not tell.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub(super) struct Device {
    /// Portal has a window of its own, as an installed app.
    #[serde(default)]
    pub(super) installed: bool,
    /// Somebody holds it in their hand. An iPad says that it is a Mac.
    #[serde(default)]
    pub(super) touch: bool,
}

/// "Chrome on Android" or "Safari on iPhone, installed app".
pub(super) fn browser(user_agent: &str, device: Device) -> String {
    let find = |names: &[(&str, &'static str)]| {
        names
            .iter()
            .find(|(part, _)| user_agent.contains(part))
            .map(|(_, name)| *name)
    };
    let browser = find(&BROWSERS).unwrap_or("Unknown browser");
    let system = match find(&SYSTEMS) {
        Some("Mac") if device.touch => Some("iPad"),
        system => system,
    };
    let place = system.map(|name| format!(" on {name}")).unwrap_or_default();
    let app = if device.installed {
        ", installed app"
    } else {
        ""
    };
    format!("{browser}{place}{app}")
}

/// A phone or a tablet, as far as the user agent tells.
pub(super) fn is_handheld(user_agent: &str) -> bool {
    ["Android", "iPhone", "iPad", "Mobile"]
        .iter()
        .any(|part| user_agent.contains(part))
}

/// Where a new passkey was saved, or else what made it and when.
pub(super) fn passkey(
    credential: &RegisterPublicKeyCredential,
    user_agent: Option<&str>,
    now: DateTime<Utc>,
) -> String {
    let maker = maker(credential.response.attestation_object.as_ref())
        .map(|id| id.to_string())
        .and_then(|id| {
            let known = MAKERS.iter().find(|(maker, _)| *maker == id);
            let yubico = YUBIKEYS.split(' ').any(|part| id.starts_with(part));
            known
                .map(|(_, name)| *name)
                .or_else(|| yubico.then_some("YubiKey"))
        });
    let made = match (maker, user_agent) {
        (Some(maker), _) => return maker.to_string(),
        // Browsers hide who made a security key.
        _ if is_security_key(credential) => "Security key".to_string(),
        (None, Some(user_agent)) => browser(user_agent, Device::default()),
        (None, None) => return "Passkey".to_string(),
    };
    format!("{made}, {}", now.format("%-d %b %Y"))
}

fn is_security_key(credential: &RegisterPublicKeyCredential) -> bool {
    let transports = serde_json::to_value(&credential.response.transports).unwrap_or_default();
    let has = |name: &str| {
        transports
            .as_array()
            .is_some_and(|all| all.iter().any(|item| item == name))
    };
    has("usb") && !has("internal") && !has("hybrid")
}

/// The AAGUID in an attestation object, which is a CBOR map with `authData` in it: a hash
/// of 32 bytes, flags, a counter of 4 bytes, and then who made it.
fn maker(attestation: &[u8]) -> Option<Uuid> {
    const NAME: &[u8] = b"\x68authData";
    const HAS_MAKER: u8 = 0x40;
    let at = attestation
        .windows(NAME.len())
        .position(|part| part == NAME)?;
    let value = &attestation[at + NAME.len()..];
    // The length takes one byte or two.
    let data = match value.first()? {
        0x58 => value.get(2..)?,
        0x59 => value.get(3..)?,
        _ => return None,
    };
    let id = Uuid::from_slice(data.get(37..53)?).ok()?;
    (data[32] & HAS_MAKER != 0 && !id.is_nil()).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browsers_have_a_name_that_people_recognise() {
        let chrome = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
        let desktop = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        let edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
        let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
        let home_screen = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
        let iphone_chrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
        let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
        let firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
        let samsung = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36";
        let plain = Device::default();
        for (user_agent, name, handheld) in [
            (chrome, "Chrome on Android", true),
            (desktop, "Chrome on Linux", false),
            (edge, "Edge on Windows", false),
            (iphone, "Safari on iPhone", true),
            (iphone_chrome, "Chrome on iPhone", true),
            (mac, "Safari on Mac", false),
            (firefox, "Firefox on Linux", false),
            (samsung, "Samsung Internet on Android", true),
            ("curl/8.5.0", "Unknown browser", false),
            ("", "Unknown browser", false),
        ] {
            assert_eq!(browser(user_agent, plain), name);
            assert_eq!(is_handheld(user_agent), handheld, "{user_agent}");
        }
        let app = Device {
            installed: true,
            touch: true,
        };
        assert_eq!(browser(home_screen, app), "Safari on iPhone, installed app");
        // An iPad asks for the pages of a computer.
        assert_eq!(browser(mac, app), "Safari on iPad, installed app");
    }

    /// What a browser sends, with this maker and these transports.
    fn credential(id: &str, flags: u8, transports: Value) -> RegisterPublicKeyCredential {
        let mut object = b"\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58\xa4".to_vec();
        object.extend([7; 32]);
        object.push(flags);
        object.extend([0; 4]);
        object.extend(Uuid::parse_str(id).unwrap().as_bytes());
        object.extend([1; 111]);
        serde_json::from_value(json!({
            "id": "AAAA", "rawId": "AAAA", "type": "public-key",
            "response": {
                "attestationObject": URL_SAFE_NO_PAD.encode(object),
                "clientDataJSON": "AAAA",
                "transports": transports,
            },
        }))
        .unwrap()
    }

    #[test]
    fn a_passkey_is_called_after_where_it_was_saved() {
        let now = "2026-12-05T10:00:00Z".parse().unwrap();
        let firefox =
            Some("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0");
        let name = |id: &str, transports: Value, user_agent| {
            passkey(&credential(id, 0x45, transports), user_agent, now)
        };
        let internal = || json!(["internal", "hybrid"]);
        let google = "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4";
        assert_eq!(name(google, internal(), firefox), "Google Password Manager");
        let yubikey = "2fc0579f-8113-47ea-b116-bb5a8db9202a";
        assert_eq!(name(yubikey, json!(["usb", "nfc"]), None), "YubiKey");

        let unknown = "00000000-0000-0000-0000-000000000000";
        let usb = json!(["usb"]);
        assert_eq!(name(unknown, usb, firefox), "Security key, 5 Dec 2026");
        assert_eq!(
            name(unknown, internal(), firefox),
            "Firefox on Linux, 5 Dec 2026"
        );
        assert_eq!(name(unknown, json!(null), None), "Passkey");

        // Without its flag the maker is something else.
        let other = credential(google, 0x05, internal());
        assert_eq!(passkey(&other, None, now), "Passkey");
        for damaged in [&b""[..], b"\x68authData", b"\x68authData\x58\xa4short"] {
            assert_eq!(maker(damaged), None);
        }
    }
}
