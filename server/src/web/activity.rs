//! What the programs in the terminals are doing, read from their output.
//!
//! The server follows the recorded output of every running session, also when no browser is
//! open. Programs tell what they do with the Program Status Protocol (OSC 7501). For the
//! others there are notifications, the bell, and the marks that shells put around commands.
//! The [`Board`] keeps the result: what lists of sessions show, and what the owner has not
//! seen yet. `alerts` sends that to their devices.
use super::*;

mod follow;
mod osc;
mod records;
mod terminal;
pub(super) use follow::start;
use terminal::Terminal;
pub(super) use terminal::{News, What};

/// What a running session's program said about itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(super) struct Activity {
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<ProgramState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<Kind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    since: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    needs_you: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum ProgramState {
    Idle,
    Working,
    Blocked,
    Done,
    Error,
}

/// What a blocked program waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Permission,
    Question,
    Auth,
}

impl ProgramState {
    fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "idle" => Self::Idle,
            "working" => Self::Working,
            "blocked" => Self::Blocked,
            "done" => Self::Done,
            "error" => Self::Error,
            _ => return None,
        })
    }
}

impl Kind {
    fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "permission" => Self::Permission,
            "question" => Self::Question,
            "auth" => Self::Auth,
            _ => return None,
        })
    }
}

/// A moment. `clock` never jumps and is for waiting; `at` is for people.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Now {
    clock: Duration,
    at: DateTime<Utc>,
}

/// The activity of every running session.
pub(super) struct Board {
    terminals: Mutex<HashMap<Uuid, Terminal>>,
    started: std::time::Instant,
    /// Where open browsers hear that they have to read the list again.
    live: std::sync::OnceLock<broadcast::Sender<LiveEvent>>,
}

impl Default for Board {
    fn default() -> Self {
        Self {
            terminals: Mutex::default(),
            started: std::time::Instant::now(),
            live: Default::default(),
        }
    }
}

impl Board {
    /// `None` when the session's program said nothing.
    pub(super) fn of(&self, session_id: Uuid) -> Option<Activity> {
        self.terminals().get(&session_id)?.activity()
    }

    /// The folder that the shell is in, when it tells. Only one of the session's own host.
    pub(super) fn folder(&self, session_id: Uuid) -> Option<String> {
        let terminals = self.terminals();
        terminals.get(&session_id)?.folder().map(str::to_string)
    }

    /// The sessions with something that the owner has not seen.
    pub(super) fn waiting(&self) -> Vec<Uuid> {
        let terminals = self.terminals();
        let waiting = terminals.iter().filter(|(_, one)| one.needs_owner());
        waiting.map(|(id, _)| *id).collect()
    }

    fn now(&self) -> Now {
        Now {
            clock: self.started.elapsed(),
            at: Utc::now(),
        }
    }

    /// What is on it is only for show, so a thread that broke changes nothing.
    fn terminals(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, Terminal>> {
        self.terminals
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn announce(&self) {
        if let Some(live) = self.live.get() {
            let _ = live.send(LiveEvent::Sessions);
        }
    }
}

/// One open terminal of one browser. While the owner looks at it, nothing has to
/// alert them. It stops counting when it is dropped, however the connection ends.
pub(super) struct Looker {
    board: Arc<Board>,
    session_id: Uuid,
    visible: AtomicBool,
}

impl Looker {
    pub(super) fn new(board: Arc<Board>, session_id: Uuid) -> Self {
        Self {
            board,
            session_id,
            visible: AtomicBool::new(false),
        }
    }

    pub(super) fn set(&self, visible: bool) {
        if self.visible.swap(visible, Ordering::SeqCst) == visible {
            return;
        }
        let mut terminals = self.board.terminals();
        if visible {
            terminals.entry(self.session_id).or_default().lookers += 1;
        } else if let Some(terminal) = terminals.get_mut(&self.session_id) {
            terminal.lookers = terminal.lookers.saturating_sub(1);
        }
        drop(terminals);
        if visible {
            self.saw_it();
        }
    }

    /// Input for the terminal. The owner types only in what they see. The answers that a
    /// terminal gives by itself all start with an ESC.
    pub(super) fn typed(&self, input: &[u8]) {
        if input.first().is_some_and(|first| *first != 0x1b) {
            self.saw_it();
        }
    }

    fn saw_it(&self) {
        let mut terminals = self.board.terminals();
        let changed = terminals
            .get_mut(&self.session_id)
            .is_some_and(|terminal| terminal.seen());
        drop(terminals);
        if changed {
            self.board.announce();
        }
    }
}

impl Drop for Looker {
    fn drop(&mut self) {
        self.set(false);
    }
}
