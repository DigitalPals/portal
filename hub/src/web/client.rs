//! The web client (`web/dist`), served from inside the Hub executable.
use super::*;
use axum::http::{HeaderName, HeaderValue, Uri, header};

/// One file of the web client. `build.rs` fills the table.
struct Asset {
    path: &'static str,
    content_type: &'static str,
    identity: Body,
    brotli: Option<Body>,
}

struct Body {
    etag: &'static str,
    bytes: &'static [u8],
}

include!(concat!(env!("OUT_DIR"), "/web_assets.rs"));

const INDEX: &str = "/index.html";
/// Addresses the client handles itself; all of them load its one page.
const PAGES: [&str; 6] = [
    "/",
    "/sessions",
    "/snippets",
    "/vault",
    "/settings",
    "/t/:id",
];

/// For the client's own page and files only: the Hub's other pages have inline
/// scripts, which this policy forbids.
const SECURITY_HEADERS: [(HeaderName, &str); 6] = [
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; \
         manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (header::REFERRER_POLICY, "no-referrer"),
    (
        HeaderName::from_static("cross-origin-opener-policy"),
        "same-origin",
    ),
    (
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    ),
    (
        HeaderName::from_static("permissions-policy"),
        "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    ),
];

pub(super) fn available() -> bool {
    find(EMBEDDED, INDEX).is_some()
}

pub(super) fn routes() -> Router<AppState> {
    let mut router = Router::new().route("/assets/*path", get(asset));
    for path in PAGES {
        router = router.route(path, get(client_page));
    }
    for file in EMBEDDED {
        if !file.path.starts_with("/assets/") && file.path != INDEX {
            router = router.route(file.path, get(asset));
        }
    }
    router
}

async fn asset(uri: Uri, headers: HeaderMap) -> Response {
    match find(EMBEDDED, uri.path()) {
        Some(asset) => asset_response(asset, &headers),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn client_page(State(state): State<AppState>, headers: HeaderMap) -> Response {
    page_response(&state, EMBEDDED, &headers)
}

fn page_response(state: &AppState, assets: &[Asset], headers: &HeaderMap) -> Response {
    if !owner::owner_ready_state(state) {
        return Redirect::to("/admin").into_response();
    }
    match find(assets, INDEX) {
        Some(index) => asset_response(index, headers),
        None => html(hub_running_page(state, headers)),
    }
}

/// What `/` shows in a Hub that was built without the web client.
fn hub_running_page(state: &AppState, headers: &HeaderMap) -> String {
    page(
        "Portal Hub",
        &format!(
            r#"<section class="panel">
                <p class="eyebrow">Hub online</p>
                <h1>Portal Hub is running.</h1>
                <p class="lead">Desktop clients can authenticate and sync through <code>{}</code>.</p>
                <p class="lead">This build has no web client.</p>
                {}
              </section>"#,
            html_escape(&state.public_url),
            android_pairing_panel(state, headers)
        ),
    )
}

fn find<'a>(assets: &'a [Asset], path: &str) -> Option<&'a Asset> {
    assets.iter().find(|asset| asset.path == path)
}

fn asset_response(asset: &Asset, request: &HeaderMap) -> Response {
    let (body, encoding) = match &asset.brotli {
        Some(brotli) if accepts_brotli(request) => (brotli, Some("br")),
        _ => (&asset.identity, None),
    };
    let mut response = if etag_matches(request, body.etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([(header::CONTENT_TYPE, asset.content_type)], body.bytes).into_response()
    };
    let headers = response.headers_mut();
    if let Some(encoding) = encoding {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding));
    }
    // Vite puts a hash of the content in the names below assets/.
    let cache = if asset.path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    headers.insert(header::ETAG, HeaderValue::from_static(body.etag));
    headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    for (name, value) in SECURITY_HEADERS {
        headers.insert(name, HeaderValue::from_static(value));
    }
    response
}

fn accepts_brotli(headers: &HeaderMap) -> bool {
    header_items(headers, header::ACCEPT_ENCODING).any(|item| {
        let mut parts = item.split(';').map(str::trim);
        let brotli = parts
            .next()
            .is_some_and(|coding| coding.eq_ignore_ascii_case("br"));
        let refused = parts
            .filter_map(|parameter| parameter.strip_prefix("q="))
            .any(|weight| weight.trim().parse::<f32>().is_ok_and(|q| q == 0.0));
        brotli && !refused
    })
}

/// The browser already has this version, by the ETag in `If-None-Match`.
pub(super) fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    header_items(headers, header::IF_NONE_MATCH)
        .any(|item| item == "*" || item.strip_prefix("W/").unwrap_or(item) == etag)
}

fn header_items(headers: &HeaderMap, name: HeaderName) -> impl Iterator<Item = &str> {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;

    const ASSETS: &[Asset] = &[
        Asset {
            path: "/assets/app-1a2b.js",
            content_type: "text/javascript; charset=utf-8",
            identity: Body {
                etag: "\"script\"",
                bytes: b"let portal;",
            },
            brotli: Some(Body {
                etag: "\"script-br\"",
                bytes: b"packed",
            }),
        },
        Asset {
            path: "/index.html",
            content_type: "text/html; charset=utf-8",
            identity: Body {
                etag: "\"page\"",
                bytes: b"<div id=root>",
            },
            brotli: None,
        },
    ];

    fn request(headers: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    fn header<'a>(response: &'a Response, name: &str) -> &'a str {
        response
            .headers()
            .get(name)
            .map_or("", |value| value.to_str().unwrap())
    }

    async fn body(response: Response) -> Vec<u8> {
        axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
            .to_vec()
    }

    #[tokio::test]
    async fn hashed_files_are_cached_forever_and_sent_packed_when_accepted() {
        let script = &ASSETS[0];
        let response = asset_response(script, &request(&[("accept-encoding", "gzip, br")]));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "content-encoding"), "br");
        assert_eq!(header(&response, "etag"), "\"script-br\"");
        assert_eq!(header(&response, "vary"), "accept-encoding");
        assert_eq!(
            header(&response, "content-type"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            header(&response, "cache-control"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(body(response).await, b"packed");

        for refused in ["", "gzip", "br;q=0", "br; q=0.0, gzip", "brotli"] {
            let response = asset_response(script, &request(&[("accept-encoding", refused)]));
            assert_eq!(header(&response, "content-encoding"), "", "{refused}");
            assert_eq!(header(&response, "etag"), "\"script\"");
            assert_eq!(header(&response, "vary"), "accept-encoding");
            assert_eq!(body(response).await, b"let portal;");
        }
        for accepted in ["BR", "br;q=0.5", "gzip;q=1, br;q=0.1"] {
            let headers = request(&[("accept-encoding", accepted)]);
            assert!(accepts_brotli(&headers), "{accepted}");
        }
    }

    #[tokio::test]
    async fn the_page_is_checked_again_on_every_visit() {
        let index = &ASSETS[1];
        // There is no packed version of this one.
        let response = asset_response(index, &request(&[("accept-encoding", "br")]));
        assert_eq!(header(&response, "content-encoding"), "");
        assert_eq!(header(&response, "cache-control"), "no-cache");
        assert_eq!(body(response).await, b"<div id=root>");

        for known in ["\"page\"", "W/\"page\"", "\"old\", \"page\"", "*"] {
            let response = asset_response(index, &request(&[("if-none-match", known)]));
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "{known}");
            assert_eq!(header(&response, "etag"), "\"page\"");
            assert_eq!(header(&response, "cache-control"), "no-cache");
            assert!(body(response).await.is_empty());
        }
        let response = asset_response(index, &request(&[("if-none-match", "\"old\"")]));
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn a_packed_copy_and_a_plain_copy_are_different_versions() {
        let headers = [("accept-encoding", "br"), ("if-none-match", "\"script\"")];
        let response = asset_response(&ASSETS[0], &request(&headers));
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn every_client_response_carries_the_security_headers() {
        for response in [
            asset_response(&ASSETS[0], &HeaderMap::new()),
            asset_response(&ASSETS[1], &HeaderMap::new()),
            asset_response(&ASSETS[1], &request(&[("if-none-match", "*")])),
        ] {
            let policy = header(&response, "content-security-policy");
            assert!(
                policy.starts_with("default-src 'none'; script-src 'self' 'wasm-unsafe-eval';")
            );
            assert!(policy.ends_with("; frame-ancestors 'none'"));
            assert!(!policy.contains("  "));
            assert_eq!(header(&response, "x-content-type-options"), "nosniff");
            assert_eq!(header(&response, "referrer-policy"), "no-referrer");
            for name in ["cross-origin-opener-policy", "cross-origin-resource-policy"] {
                assert_eq!(header(&response, name), "same-origin");
            }
            assert!(header(&response, "permissions-policy").contains("camera=()"));
        }
    }

    #[tokio::test]
    async fn pages_wait_for_an_owner_and_work_without_a_client() {
        let state = test_state();
        let response = page_response(&state, ASSETS, &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        assert_eq!(header(&response, "location"), "/admin");

        let user_id = Uuid::new_v4();
        {
            let db = state.db.lock().unwrap();
            insert_user(&db, user_id, "owner", "").unwrap();
            db.execute(
                "INSERT INTO passkeys (id, user_id, passkey, created_at) VALUES ('key', ?1, '{}', '')",
                [user_id.to_string()],
            )
            .unwrap();
        }
        let response = page_response(&state, ASSETS, &HeaderMap::new());
        assert_eq!(body(response).await, b"<div id=root>");

        let response = page_response(&state, &[], &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::OK);
        // This page has inline styles and scripts of its own.
        assert_eq!(
            header(&response, "content-security-policy"),
            "frame-ancestors 'none'"
        );
        let page = String::from_utf8(body(response).await).unwrap();
        assert!(page.contains("Portal Hub is running"));
        assert!(page.contains("This build has no web client."));
    }

    #[test]
    fn the_embedded_table_is_complete_or_empty() {
        assert_eq!(available(), !EMBEDDED.is_empty());
        for asset in EMBEDDED {
            assert!(asset.path.starts_with('/') && !asset.path.ends_with(".br"));
            assert_ne!(
                asset.content_type, "application/octet-stream",
                "{}",
                asset.path
            );
        }
    }
}
