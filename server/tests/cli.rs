use std::process::Command;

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
