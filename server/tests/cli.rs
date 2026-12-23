use std::process::{Command, Stdio};

fn portal() -> &'static str {
    env!("CARGO_BIN_EXE_portal")
}

#[test]
fn version_json_reports_api_contract() {
    let output = Command::new(portal())
        .args(["version", "--json"])
        .output()
        .expect("run portal version");

    assert!(output.status.success());
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(json["api_version"], 1);
    assert_eq!(json["metadata_schema_version"], 2);
    assert!(json["version"].as_str().is_some());
}

#[test]
fn list_v1_returns_empty_sessions_for_empty_state() {
    let state_dir =
        std::path::PathBuf::from("/tmp").join(format!("portal-cli-{}", uuid::Uuid::new_v4()));
    let output = Command::new(portal())
        .args([
            "--state-dir",
            state_dir.to_str().unwrap(),
            "list",
            "--format",
            "v1",
        ])
        .output()
        .expect("run portal list");
    let _ = std::fs::remove_dir_all(&state_dir);

    assert!(output.status.success());
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(json["api_version"], 1);
    assert_eq!(json["sessions"].as_array().unwrap().len(), 0);
}

#[test]
fn prune_dry_run_returns_report() {
    let state_dir =
        std::path::PathBuf::from("/tmp").join(format!("portal-cli-{}", uuid::Uuid::new_v4()));
    let output = Command::new(portal())
        .args([
            "--state-dir",
            state_dir.to_str().unwrap(),
            "prune",
            "--dry-run",
        ])
        .output()
        .expect("run portal prune");
    let _ = std::fs::remove_dir_all(&state_dir);

    assert!(output.status.success());
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(json["api_version"], 1);
    assert_eq!(json["dry_run"], true);
}

/// Not every `script` notices that its terminal is gone. This one never does.
#[test]
fn what_records_a_session_ends_with_its_recorder() {
    let dir = std::path::PathBuf::from("/tmp").join(format!("portal-cli-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let [text, script, number] = ["text", "script", "script.pid"].map(|name| dir.join(name));
    let deaf = "#!/bin/sh\ntrap '' HUP\necho $$ > \"$0.pid\"\nexec sleep 60\n";
    std::fs::write(&text, deaf).unwrap();
    // A program that this process wrote itself can still be open in another one when it starts.
    let installed = Command::new("install").args([&text, &script]).status();
    assert!(installed.expect("run install").success());
    let path = std::env::var("PATH").unwrap();
    let mut recorder = Command::new(portal())
        .args(["record", "--max-log-bytes", "0", "--command", "true"])
        .arg("--log-path")
        .arg(dir.join("log"))
        .env("PATH", format!("{}:{path}", dir.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("run portal record");
    let wait_until = |what: &str, happens: &dyn Fn() -> bool| {
        let start = std::time::Instant::now();
        while !happens() {
            assert!(start.elapsed().as_secs() < 20, "no {what}");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    };
    let written = || std::fs::read_to_string(&number).unwrap_or_default();
    wait_until("recording", &|| written().ends_with('\n'));
    let command = format!("/proc/{}/cmdline", written().trim());
    // One that has ended has no command line, also when nobody has asked how it ended.
    let runs = || std::fs::read(&command).is_ok_and(|line| !line.is_empty());
    assert!(runs());
    recorder.kill().unwrap();
    recorder.wait().unwrap();
    wait_until("end of the recording", &|| !runs());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_setting_under_its_old_name_stops_portal_instead_of_being_ignored() {
    for (old, says) in [
        ("PORTAL_HUB_ALLOWED_TARGETS", "PORTAL_ALLOWED_TARGETS"),
        ("PORTAL_HUB_SSH_PORT", "remove PORTAL_HUB_SSH_PORT"),
    ] {
        let output = Command::new(portal())
            .arg("version")
            .env(old, "*.internal")
            .output()
            .expect("run portal version");
        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains(says), "{error}");
    }
}

/// A release has one version, and its installer installs its own image.
#[test]
fn the_image_and_the_installer_have_the_version_of_the_server() {
    let version = env!("CARGO_PKG_VERSION");
    let installer = include_str!("../../deploy/portal_installer.py");
    let image = format!("DEFAULT_IMAGE = \"ghcr.io/digitalpals/portal:{version}\"\n");
    assert!(installer.contains(&image), "deploy/portal_installer.py");
    let dockerfile = include_str!("../../deploy/Dockerfile");
    let argument = format!("ARG PORTAL_VERSION={version}\n");
    assert!(dockerfile.contains(&argument), "deploy/Dockerfile");
}
