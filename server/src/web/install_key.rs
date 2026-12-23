//! Let a host accept a key of the vault, like `ssh-copy-id`.
use super::*;

pub(super) async fn install(_target: &HostConnection, _public_key: &str) -> Result<()> {
    bail!("this server cannot install keys yet")
}
