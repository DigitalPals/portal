//! Files on the host of a running session: look, upload, download.
use super::*;

/// Downloads that were asked for. A link cannot send the session key, so each
/// download starts with a request that can, and gets an address that works once.
#[derive(Default)]
pub(super) struct Tickets {}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
}
