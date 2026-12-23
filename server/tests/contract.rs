use serde_json::{Value, json};

fn schema(name: &str) -> Value {
    let raw = match name {
        "api-info-response" => {
            include_str!("../contracts/v2/api-info-response.schema.json")
        }
        "session-delete-response" => {
            include_str!("../contracts/v2/session-delete-response.schema.json")
        }
        "session-update-request" => {
            include_str!("../contracts/v2/session-update-request.schema.json")
        }
        "session-update-response" => {
            include_str!("../contracts/v2/session-update-response.schema.json")
        }
        "sessions-response" => {
            include_str!("../contracts/v2/sessions-response.schema.json")
        }
        "sync-event" => include_str!("../contracts/v2/sync-event.schema.json"),
        "sync-v2-put-request" => {
            include_str!("../contracts/v2/sync-v2-put-request.schema.json")
        }
        "sync-v2-response" => {
            include_str!("../contracts/v2/sync-v2-response.schema.json")
        }
        "terminal-control-message" => {
            include_str!("../contracts/v2/terminal-control-message.schema.json")
        }
        "terminal-start-request" => {
            include_str!("../contracts/v2/terminal-start-request.schema.json")
        }
        _ => panic!("unknown schema {name}"),
    };
    serde_json::from_str(raw)
        .unwrap_or_else(|error| panic!("{name} schema is invalid JSON: {error}"))
}

fn assert_valid(name: &str, instance: Value) {
    let schema = schema(name);
    let validator = jsonschema::validator_for(&schema)
        .unwrap_or_else(|error| panic!("{name} schema did not compile: {error}"));
    if let Err(error) = validator.validate(&instance) {
        panic!("{name} instance failed validation: {error}\n{instance:#}");
    }
}

fn assert_invalid(name: &str, instance: Value) {
    let schema = schema(name);
    let validator = jsonschema::validator_for(&schema)
        .unwrap_or_else(|error| panic!("{name} schema did not compile: {error}"));
    assert!(
        validator.validate(&instance).is_err(),
        "{name} instance unexpectedly validated:\n{instance:#}"
    );
}

#[test]
fn api_info_response_contract_names_its_capabilities() {
    assert_valid(
        "api-info-response",
        json!({
            "api_version": 2,
            "version": "0.7.0",
            "public_url": "https://portal.example.ts.net",
            "capabilities": {
                "sync_v2": true,
                "sync_events": true,
                "session_titles": true,
                "key_vault": true,
                "terminals": true,
                "web_client": true
            }
        }),
    );
    assert_invalid(
        "api-info-response",
        json!({
            "api_version": 1,
            "version": "0.7.0",
            "public_url": "https://portal.example.ts.net",
            "capabilities": {}
        }),
    );
}

#[test]
fn session_contracts_cover_list_update_and_delete_shapes() {
    let session_id = "00000000-0000-0000-0000-000000000001";
    assert_valid(
        "sessions-response",
        json!({
            "api_version": 2,
            "generated_at": "2026-04-29T12:00:00Z",
            "sessions": [{
                "schema_version": 1,
                "session_id": session_id,
                "session_name": "portal-00000000-0000-0000-0000-000000000001",
                "display_name": "Production deploy",
                "target_host": "example.internal",
                "target_port": 22,
                "target_user": "john",
                "created_at": "2026-04-29T11:00:00Z",
                "updated_at": "2026-04-29T11:30:00Z",
                "ended_at": null,
                "active": true,
                "last_output_at": "2026-04-29T11:29:59Z",
                "activity": {
                    "state": "blocked",
                    "kind": "permission",
                    "app": "claude-code",
                    "message": "Run cargo test?",
                    "since": "2026-04-29T11:29:59Z",
                    "needs_you": true
                },
                "preview_base64": "cHJldmlldw==",
                "preview_truncated": false
            }]
        }),
    );
    assert_valid(
        "session-update-request",
        json!({ "display_name": "Production deploy" }),
    );
    assert_valid("session-update-request", json!({ "display_name": null }));
    assert_invalid("session-update-request", json!({ "display_name": "" }));
    assert_valid(
        "session-update-response",
        json!({
            "api_version": 2,
            "session_id": session_id,
            "display_name": "Production deploy",
            "updated_at": "2026-04-29T12:00:00Z"
        }),
    );
    assert_valid(
        "session-delete-response",
        json!({
            "api_version": 2,
            "session_id": session_id,
            "deleted": true,
            "process_signaled": true
        }),
    );
}

#[test]
fn sync_v2_contracts_cover_get_put_and_events() {
    assert_valid(
        "sync-v2-response",
        json!({
            "api_version": 2,
            "generated_at": "2026-04-29T12:00:00Z",
            "services": {
                "hosts": {
                    "revision": "rev-hosts",
                    "payload": { "hosts": [], "groups": [] },
                    "tombstones": []
                },
                "snippets": {
                    "revision": "rev-snippets",
                    "payload": { "snippets": [] },
                    "tombstones": []
                },
                "vault": {
                    "revision": "rev-vault",
                    "payload": { "keys": [] },
                    "tombstones": []
                }
            }
        }),
    );
    assert_valid(
        "sync-v2-put-request",
        json!({
            "services": {
                "hosts": {
                    "expected_revision": "rev-hosts",
                    "payload": { "hosts": [], "groups": [] },
                    "tombstones": []
                }
            }
        }),
    );
    assert_valid(
        "sync-event",
        json!({
            "api_version": 2,
            "generated_at": "2026-04-29T12:00:01Z",
            "services": {
                "hosts": "rev-hosts",
                "vault": "rev-vault"
            }
        }),
    );
    assert_invalid(
        "sync-v2-put-request",
        json!({
            "services": {
                "unknown": {
                    "expected_revision": "rev",
                    "payload": {}
                }
            }
        }),
    );
}

#[test]
fn terminal_websocket_contracts_cover_client_and_server_messages() {
    let session_id = "00000000-0000-0000-0000-000000000001";
    assert_valid(
        "terminal-start-request",
        json!({
            "session_id": session_id,
            "target_host": "example.internal",
            "target_port": 22,
            "target_user": "john",
            "cols": 120,
            "rows": 30,
            "replay_bytes": 0,
            "detect_os": true,
            "flow_control": true,
            "attach_only": false,
            "private_key": "-----BEGIN OPENSSH PRIVATE KEY-----\n...\n"
        }),
    );
    let start = |host: &str, user: &str| {
        json!({
            "session_id": session_id,
            "target_host": host,
            "target_port": 22,
            "target_user": user,
            "cols": 120,
            "rows": 30
        })
    };
    for (host, user) in [
        ("192.0.2.7", "john.doe"),
        ("fe80::1%eth0", "EXAMPLE\\john"),
        ("::1", "john@example.com"),
        ("nas_1.lan.", "_backup"),
        ("host", "John Smith"),
        ("host", "Jörg"),
        ("host", "a"),
    ] {
        assert_valid("terminal-start-request", start(host, user));
    }
    for (host, user) in [
        ("", "john"),
        ("-oProxyCommand=id", "john"),
        ("a,b", "john"),
        ("*", "john"),
        ("host name", "john"),
        ("host/path", "john"),
        ("host", ""),
        ("host", "-l"),
        ("host", "john -x"),
        ("host", "john\\"),
        ("host", "john;id"),
        ("host", "$(id)"),
        ("host", "john\n"),
        ("host", "john\u{85}doe"),
        // It would show as "root", with the rest turned around, or as another name.
        ("host", "\u{202e}toor"),
        ("host", "root\u{2060}"),
        ("host", "root\u{e0061}"),
    ] {
        assert_invalid("terminal-start-request", start(host, user));
    }
    assert_valid(
        "terminal-control-message",
        json!({ "type": "ack", "bytes": 65536 }),
    );
    for bytes in [json!(-1), json!("65536"), json!(null)] {
        assert_invalid(
            "terminal-control-message",
            json!({ "type": "ack", "bytes": bytes }),
        );
    }
    assert_valid("terminal-control-message", json!({ "type": "ping" }));
    assert_valid("terminal-control-message", json!({ "type": "pong" }));
    assert_valid(
        "terminal-control-message",
        json!({ "type": "started", "session_id": session_id }),
    );
    assert_valid(
        "terminal-control-message",
        json!({
            "type": "install_key",
            "request_id": session_id,
            "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemo"
        }),
    );
    for answer in [
        json!({ "type": "install_key_result", "request_id": session_id }),
        json!({ "type": "install_key_result", "request_id": session_id, "error": "no home" }),
        json!({ "type": "watching", "visible": true }),
    ] {
        assert_valid("terminal-control-message", answer);
    }
    assert_valid("terminal-control-message", json!({ "type": "closed" }));
    assert_valid(
        "terminal-control-message",
        json!({ "type": "error", "message": "target SSH connection failed" }),
    );
    assert_valid(
        "terminal-control-message",
        json!({ "type": "resize", "cols": 100, "rows": 40 }),
    );
    assert_valid(
        "terminal-control-message",
        json!({
            "type": "host_key_verification",
            "host": "example.internal",
            "port": 22,
            "fingerprint": "SHA256:abc123",
            "key_type": "ssh-ed25519",
            "old_fingerprint": "SHA256:old123"
        }),
    );
    assert_valid(
        "terminal-control-message",
        json!({ "type": "host_key_response", "accepted": true }),
    );
    assert_valid(
        "terminal-control-message",
        json!({
            "type": "upload_file",
            "request_id": session_id,
            "filename": "portal-paste-20260703-120000-abc.png",
            "contents_base64": "cG5n"
        }),
    );
    assert_valid(
        "terminal-control-message",
        json!({
            "type": "upload_file_result",
            "request_id": session_id,
            "path": "/home/john/.cache/portal/pastes/portal-paste-20260703-120000-abc.png"
        }),
    );
    assert_valid(
        "terminal-control-message",
        json!({
            "type": "upload_file_result",
            "request_id": session_id,
            "error": "target upload failed"
        }),
    );
}
