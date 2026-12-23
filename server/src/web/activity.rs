//! What the programs in the terminals are doing, read from their output.
use super::*;

/// What a running session's program said about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(super) struct Activity {}

/// The activity of every running session.
#[derive(Default)]
pub(super) struct Board {}

impl Board {
    /// `None` when the session's program said nothing.
    pub(super) fn of(&self, _session_id: Uuid) -> Option<Activity> {
        None
    }

    /// The folder that the shell is in, when it tells.
    pub(super) fn folder(&self, _session_id: Uuid) -> Option<String> {
        None
    }
}

/// One open terminal of one browser. While the owner looks at it, nothing has to
/// alert them. It stops counting when it is dropped, however the connection ends.
pub(super) struct Looker {}

impl Looker {
    pub(super) fn new(_board: Arc<Board>, _session_id: Uuid) -> Self {
        Self {}
    }

    pub(super) fn set(&self, _visible: bool) {}
}
