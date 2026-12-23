//! One terminal: what its programs said, and what of that the owner still has to see.
use super::osc::Signal;
use super::records::{Audience, Records};
use super::*;

/// A state that changes back sooner was not worth an alert.
const SETTLE: Duration = Duration::from_secs(2);
/// A command that ends sooner has an owner who is still waiting for it.
const LONG_COMMAND: Duration = Duration::from_secs(30);
/// Between two alerts of one terminal. It doubles for as long as the owner does not come
/// and look, so a program that goes wild soon has little to say.
const FIRST_GAP: Duration = Duration::from_secs(30);
const LONGEST_GAP: Duration = Duration::from_secs(15 * 60);
/// How long signing in and reading the message of the day can take.
const FIRST_SHELL: Duration = Duration::from_secs(60);

/// What can happen in a terminal, the least important first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::web) enum What {
    Bell,
    CommandEnded,
    /// A program asked for a notification.
    Notice,
    Done,
    Failed,
    Blocked,
}

/// Something that the owner has not seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::web) struct News {
    pub(in crate::web) what: What,
    /// In one line, for an alert.
    pub(in crate::web) text: String,
    /// There was an alert about it already.
    pub(in crate::web) told: bool,
    since: Now,
}

#[cfg(test)]
impl News {
    pub(in crate::web) fn test(what: What, text: &str) -> Self {
        Self {
            what,
            text: text.into(),
            told: false,
            since: Now {
                clock: Duration::ZERO,
                at: DateTime::UNIX_EPOCH,
            },
        }
    }
}

/// What happened once, outside of the records of programs.
#[derive(Debug)]
struct Event {
    what: What,
    title: Option<String>,
    message: Option<String>,
    failed: bool,
    at: Now,
    told: bool,
}

#[derive(Debug)]
struct Command {
    name: Option<String>,
    /// When it started, or when this server found it running.
    since: Now,
    /// It was running before this server started.
    is_older: bool,
}

#[derive(Debug, Default)]
pub(super) struct Terminal {
    pub(super) records: Records,
    /// Unseen, at most one of each kind.
    events: Vec<Event>,
    command: Option<Command>,
    window_title: Option<String>,
    folder: Option<String>,
    /// The host that Portal connected to, and what it calls itself.
    target: String,
    host: Option<String>,
    /// Until then the first folder that is told is one of that host.
    first_shell_until: Option<Duration>,
    /// How many browsers show this terminal to somebody right now.
    pub(super) lookers: usize,
    last_alert: Option<(Duration, What)>,
    gap: Duration,
    /// What browsers were last told to come and get.
    pub(super) shown: Option<Activity>,
}

impl Terminal {
    /// `is_whole`: what it is going to hear starts with the first shell of the session.
    pub(super) fn begins(&mut self, target: &str, is_whole: bool, now: Now) {
        self.target = target.to_string();
        self.first_shell_until = is_whole.then_some(now.clock + FIRST_SHELL);
    }

    /// `is_past`: it was in the log when this server started, or nobody knows any more
    /// whether it was read before. Then it says how things are, but nothing is news.
    pub(super) fn hear(&mut self, signal: Signal, now: Now, is_past: bool) {
        let audience = match (is_past, self.lookers) {
            (true, _) => Audience::Past,
            (false, 0) => Audience::Away,
            (false, _) => Audience::Looking,
        };
        match signal {
            Signal::Report(report) => self.records.apply(report, now, audience),
            Signal::Progress { shown, percent } => self.records.progress(shown, percent, now),
            Signal::Reset => self.records.reset(),
            Signal::Prompt => {
                self.records.program_ended();
                self.command = None;
            }
            Signal::CommandStart(name) => {
                self.command = Some(Command {
                    name,
                    since: now,
                    is_older: is_past,
                });
            }
            Signal::CommandEnd(status) => {
                self.records.program_ended();
                let took = |command: &Command| now.clock.saturating_sub(command.since.clock);
                // Nobody knows how long it ran before this server started. It was not short.
                if let Some(command) = self.command.take()
                    && (command.is_older || took(&command) >= LONG_COMMAND)
                {
                    self.happened(ended(command, status, now), audience);
                }
            }
            Signal::Notice { title, message } => self.happened(
                Event {
                    what: What::Notice,
                    title,
                    message,
                    failed: false,
                    at: now,
                    told: false,
                },
                audience,
            ),
            Signal::Bell => self.happened(
                Event {
                    what: What::Bell,
                    title: None,
                    message: None,
                    failed: false,
                    at: now,
                    told: false,
                },
                audience,
            ),
            Signal::Folder { host, path } => {
                if self
                    .first_shell_until
                    .take()
                    .is_some_and(|until| now.clock < until)
                {
                    self.host = Some(host.clone());
                }
                if self.is_own_name(&host) {
                    self.folder = Some(path);
                }
            }
            Signal::WindowTitle(title) => self.window_title = title,
        }
    }

    fn happened(&mut self, event: Event, audience: Audience) {
        if audience != Audience::Away {
            return;
        }
        match self.events.iter_mut().find(|old| old.what == event.what) {
            // A bell that goes on ringing is one bell.
            Some(_) if event.what == What::Bell => {}
            // It waits no longer for its alert than the news that it replaces.
            Some(old) if !old.told => {
                *old = Event {
                    at: old.at,
                    ..event
                }
            }
            Some(old) => *old = event,
            None => self.events.push(event),
        }
    }

    /// Somebody can go on to another host from there. Its folders are not the ones that
    /// Portal can reach.
    fn is_own_name(&self, host: &str) -> bool {
        let label = |name: &str| {
            name.split('.')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase()
        };
        let is_address = self.target.parse::<std::net::IpAddr>().is_ok();
        host.is_empty()
            || host == "localhost"
            || self.host.as_deref() == Some(host)
            || (!is_address && label(host) == label(&self.target))
    }

    pub(super) fn folder(&self) -> Option<&str> {
        self.folder.as_deref()
    }

    /// The owner looks at the terminal or types in it. `true` when that changes what lists show.
    pub(super) fn seen(&mut self) -> bool {
        let changes = !self.events.is_empty() || self.records.has_unseen();
        self.events.clear();
        self.last_alert = None;
        if changes {
            self.records.seen();
            self.shown = self.activity();
        }
        changes
    }

    /// What the owner has not seen, the most important first.
    fn news(&self) -> Vec<News> {
        let record = self.records.top().filter(|top| self.records.is_news(top));
        let record = record.map(|record| News {
            what: match record.state {
                ProgramState::Blocked => What::Blocked,
                ProgramState::Error => What::Failed,
                _ => What::Done,
            },
            text: says(
                record.state,
                record.kind,
                self.records.app(record),
                record.title.as_deref(),
                record.message.as_deref(),
            ),
            told: record.told,
            since: record.began,
        });
        let events = self.events.iter().map(|event| News {
            what: event.what,
            text: event.text(),
            told: event.told,
            since: event.at,
        });
        let mut news: Vec<News> = record.into_iter().chain(events).collect();
        news.sort_by_key(|news| std::cmp::Reverse(news.what));
        news
    }

    /// Whether something waits for the owner that they have not seen.
    pub(super) fn needs_owner(&self) -> bool {
        !self.events.is_empty()
            || self
                .records
                .top()
                .is_some_and(|top| self.records.is_news(top))
    }

    /// The news of this terminal, when the moment for an alert has come.
    pub(super) fn alert(&mut self, now: Now) -> Option<Vec<News>> {
        // Most terminals, most of the time.
        if !self.needs_owner() {
            return None;
        }
        let news = self.news();
        let is_settled = |news: &News| now.clock >= news.since.clock + SETTLE;
        let first = news.first()?;
        if !first.told && !is_settled(first) {
            return None;
        }
        let next = news.iter().find(|news| !news.told && is_settled(news))?;
        // Something more important than the last alert does not have to wait.
        if let Some((at, what)) = self.last_alert
            && now.clock < at + self.gap
            && next.what <= what
        {
            return None;
        }
        // The first one after the owner has looked starts from the beginning.
        self.gap = match self.last_alert {
            None => FIRST_GAP,
            Some(_) => (self.gap * 2).min(LONGEST_GAP),
        };
        self.last_alert = Some((now.clock, next.what));
        self.tell();
        Some(news)
    }

    fn tell(&mut self) {
        if let Some(top) = self.records.top_mut() {
            top.told = true;
        }
        for event in &mut self.events {
            event.told = true;
        }
    }

    /// The session is over. What was finished or said just before still counts, but nobody
    /// can answer its question any more.
    pub(super) fn last_words(&mut self) -> Option<Vec<News>> {
        let mut news = self.news();
        news.retain(|news| news.what != What::Blocked);
        news.first()
            .is_some_and(|first| !first.told)
            .then_some(news)
    }

    /// What a list of sessions shows. `None` when there is nothing to say.
    pub(super) fn activity(&self) -> Option<Activity> {
        let mut activity = Activity {
            window_title: self.window_title.clone(),
            needs_you: self.needs_owner(),
            ..Default::default()
        };
        let top = self.records.top();
        let latest = self.events.iter().max_by_key(|event| event.what);
        match (top, latest) {
            // Unless the program itself has news, what just happened is why to come and look.
            (top, Some(event)) if !top.is_some_and(|top| self.records.is_news(top)) => {
                activity.state = match event.what {
                    What::CommandEnded if event.failed => Some(ProgramState::Error),
                    What::CommandEnded => Some(ProgramState::Done),
                    _ => None,
                };
                activity.title = event.title.clone();
                activity.message = event.message.clone();
                activity.since = Some(event.at.at);
            }
            (Some(top), _) => {
                activity.state = Some(top.state);
                activity.kind = top.kind;
                activity.app = self.records.app(top).map(str::to_string);
                activity.title = top.title.clone();
                activity.message = top.message.clone();
                activity.progress = top.progress;
                activity.since = Some(top.began.at);
            }
            (None, _) => {}
        }
        (activity != Activity::default()).then_some(activity)
    }
}

impl Event {
    fn text(&self) -> String {
        let (title, message) = (self.title.as_deref(), self.message.as_deref());
        match self.what {
            What::Bell => "The bell rang".into(),
            What::CommandEnded => {
                let name = title.unwrap_or("A command");
                let verb = if self.failed { "failed" } else { "is done" };
                match message {
                    Some(message) => format!("{name} {verb}. {message}"),
                    None => format!("{name} {verb}"),
                }
            }
            _ => match (title, message) {
                (Some(title), Some(message)) => format!("{title}: {message}"),
                (title, message) => title.or(message).unwrap_or_default().to_string(),
            },
        }
    }
}

fn ended(command: Command, status: Option<i32>, now: Now) -> Event {
    let failed = status.is_some_and(|status| status != 0);
    let took = (!command.is_older).then(|| took(now.clock.saturating_sub(command.since.clock)));
    Event {
        what: What::CommandEnded,
        title: command.name,
        message: match (status, took) {
            (Some(status), Some(took)) if failed => {
                Some(format!("Exit status {status}, after {took}."))
            }
            (Some(status), None) if failed => Some(format!("Exit status {status}.")),
            (_, took) => took.map(|took| format!("It took {took}.")),
        },
        failed,
        at: now,
        told: false,
    }
}

/// "45 seconds", "12 minutes", "3 h 20 min"
fn took(time: Duration) -> String {
    let (seconds, minutes) = (time.as_secs(), time.as_secs() / 60);
    match (minutes / 60, minutes) {
        (0, 0..2) => format!("{seconds} seconds"),
        (0, _) => format!("{minutes} minutes"),
        (hours, _) if minutes % 60 == 0 => format!("{hours} h"),
        (hours, _) => format!("{hours} h {} min", minutes % 60),
    }
}

/// "Claude Code needs permission: Run cargo test?" The web client says the same in its
/// lists (`web/src/lib/activity.ts`).
fn says(
    state: ProgramState,
    kind: Option<Kind>,
    app: Option<&str>,
    title: Option<&str>,
    message: Option<&str>,
) -> String {
    let who = match (app.map(app_name), title) {
        (Some(app), Some(title)) => format!("{app} ({title})"),
        (Some(app), None) => app.to_string(),
        (None, Some(title)) => title.to_string(),
        (None, None) => "A program".to_string(),
    };
    let does = match (state, kind) {
        (ProgramState::Blocked, Some(Kind::Permission)) => "needs permission",
        (ProgramState::Blocked, Some(Kind::Question)) => "has a question",
        (ProgramState::Blocked, Some(Kind::Auth)) => "needs you to sign in",
        (ProgramState::Blocked, None) => "is waiting for you",
        (ProgramState::Error, _) => "failed",
        (ProgramState::Done, _) => "is done",
        (ProgramState::Working, _) => "is working",
        (ProgramState::Idle, _) => "is ready",
    };
    match message {
        Some(message) => format!("{who} {does}: {message}"),
        None => format!("{who} {does}"),
    }
}

/// Programs send a short name for other programs to read.
fn app_name(app: &str) -> &str {
    match app {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "kimi" | "kimi-code" => "Kimi Code",
        app => app,
    }
}

#[cfg(test)]
mod tests {
    use super::super::osc::Parser;
    use super::*;

    /// A terminal with a clock that only moves when told.
    #[derive(Default)]
    struct Scene {
        terminal: Terminal,
        parser: Parser,
        /// In milliseconds.
        clock: u64,
    }

    impl Scene {
        fn new() -> Self {
            let mut scene = Self::default();
            let now = scene.now();
            scene.terminal.begins("web-1.example.net", true, now);
            scene
        }

        fn now(&self) -> Now {
            let clock = Duration::from_millis(self.clock);
            Now {
                clock,
                at: DateTime::UNIX_EPOCH + clock,
            }
        }

        fn print_as(&mut self, output: &str, is_past: bool) {
            let mut signals = Vec::new();
            self.parser.feed(output.as_bytes(), &mut signals);
            for signal in signals {
                self.terminal.hear(signal, self.now(), is_past);
            }
        }

        fn print(&mut self, output: &str) {
            self.print_as(output, false);
        }

        fn report(&mut self, state: &str, message: &str) {
            let message = BASE64_STANDARD.encode(message);
            self.print(&format!(
                "\x1b]7501;state={state}:app=claude-code:msg={message}\x07"
            ));
        }

        /// All alerts of the next seconds, looking as often as the server does.
        fn wait(&mut self, seconds: f64) -> Vec<String> {
            let mut alerts = Vec::new();
            let end = self.clock + (seconds * 1000.0) as u64;
            while self.clock < end {
                self.clock += 250;
                if let Some(news) = self.terminal.alert(self.now()) {
                    alerts.push(news[0].text.clone());
                }
            }
            alerts
        }

        fn activity(&self) -> Activity {
            self.terminal.activity().unwrap_or_default()
        }
    }

    const START: &str = "\x1b]133;C;cmdline_url=cargo%20build\x07";
    const NOTHING: [&str; 0] = [];

    #[test]
    fn a_program_that_needs_the_owner_alerts_once() {
        let mut scene = Scene::new();
        scene.report("working", "Reading files");
        assert_eq!(scene.wait(10.0), NOTHING);
        assert!(!scene.activity().needs_you);
        scene.print(
            "\x1b]7501;state=blocked:kind=permission:app=claude-code:msg=UnVuIGNhcmdvIHRlc3Q/\x07",
        );
        // Lists show it at once, the alert waits a moment.
        assert!(scene.activity().needs_you);
        assert_eq!(scene.activity().message.as_deref(), Some("Run cargo test?"));
        assert_eq!(scene.wait(1.5), NOTHING);
        assert_eq!(
            scene.wait(3600.0),
            ["Claude Code needs permission: Run cargo test?"]
        );
        assert!(scene.terminal.seen());
        assert_eq!(scene.activity().state, Some(ProgramState::Blocked));
        assert!(!scene.activity().needs_you);
        assert_eq!(scene.wait(3600.0), NOTHING);
    }

    #[test]
    fn a_state_that_changes_back_is_not_worth_an_alert() {
        let mut scene = Scene::new();
        for _ in 0..20 {
            scene.report("blocked", "Allow?");
            assert_eq!(scene.wait(1.0), NOTHING);
            scene.report("working", "");
            assert_eq!(scene.wait(1.0), NOTHING);
        }
        // Somebody else answered: nothing waits for the owner any more.
        assert!(!scene.activity().needs_you);
        scene.report("done", "Finished");
        assert_eq!(scene.wait(3.0), ["Claude Code is done: Finished"]);
        scene.report("error", "No credit");
        assert_eq!(scene.wait(3.0), ["Claude Code failed: No credit"]);
    }

    #[test]
    fn nothing_alerts_who_is_looking() {
        let mut scene = Scene::new();
        scene.terminal.lookers = 1;
        scene.report("blocked", "Allow?");
        scene.print("\x07\x1b]9;Hello\x07");
        scene.print(START);
        assert_eq!(scene.wait(60.0), NOTHING);
        scene.print("\x1b]133;D;1\x07");
        scene.report("done", "");
        assert_eq!(scene.wait(60.0), NOTHING);
        assert!(!scene.activity().needs_you);
        // What was finished under their eyes is over.
        assert_eq!(scene.activity().state, Some(ProgramState::Idle));
        scene.terminal.lookers = 0;
        assert_eq!(scene.wait(60.0), NOTHING);
        scene.report("blocked", "Allow?");
        assert_eq!(scene.wait(3.0).len(), 1);
    }

    #[test]
    fn a_wild_program_soon_has_little_to_say() {
        let mut scene = Scene::new();
        let mut alerts = Vec::new();
        // An hour of questions that answer themselves after five seconds.
        for _ in 0..360 {
            scene.report("blocked", "Allow?");
            alerts.extend(scene.wait(5.0));
            scene.report("working", "");
            alerts.extend(scene.wait(5.0));
        }
        assert!(
            (5..=9).contains(&alerts.len()),
            "{} alerts in an hour",
            alerts.len()
        );
        // The owner has looked, so it starts from the beginning.
        scene.report("blocked", "Really?");
        scene.terminal.seen();
        scene.report("working", "");
        scene.report("blocked", "And this?");
        assert_eq!(
            scene.wait(3.0),
            ["Claude Code is waiting for you: And this?"]
        );
    }

    #[test]
    fn something_more_important_does_not_wait_for_its_turn() {
        let mut scene = Scene::new();
        scene.print("\x07");
        assert_eq!(scene.wait(3.0), ["The bell rang"]);
        scene.print("\x1b]777;notify;CI;All green\x07");
        assert_eq!(scene.wait(3.0), ["CI: All green"]);
        scene.report("blocked", "Allow?");
        assert_eq!(scene.wait(3.0), ["Claude Code is waiting for you: Allow?"]);
        // After that a bell adds nothing, however often it rings.
        for _ in 0..100 {
            scene.print("\x07");
            for news in scene.wait(10.0) {
                assert_eq!(news, "Claude Code is waiting for you: Allow?");
            }
        }
    }

    #[test]
    fn several_signs_of_one_event_are_one_alert() {
        let mut scene = Scene::new();
        scene.print(START);
        scene.wait(60.0);
        scene.report("done", "All tests pass");
        scene
            .print("\x1b]9;Claude is waiting for your input\x07\x07\x1b]133;D;0\x07\x1b]133;A\x07");
        assert_eq!(scene.wait(3.0), ["Claude Code is done: All tests pass"]);
        assert_eq!(scene.wait(20.0), NOTHING);
        // Each device picks the first that it wants to hear about.
        scene.terminal.seen();
        scene.print(START);
        scene.wait(60.0);
        scene.print("\x07\x1b]9;Built\x07\x1b]133;D;0\x07");
        scene.clock += 2000;
        let news = scene.terminal.alert(scene.now()).unwrap();
        let whats: Vec<_> = news.iter().map(|news| news.what).collect();
        assert_eq!(whats, [What::Notice, What::CommandEnded, What::Bell]);
        assert!(news.iter().all(|news| !news.told));
        assert_eq!(news[1].text, "cargo build is done. It took 60 seconds.");
    }

    #[test]
    fn a_program_that_never_stops_notifying_gets_through() {
        let mut scene = Scene::new();
        let mut alerts = Vec::new();
        for second in 0..120 {
            scene.print(&format!("\x1b]9;Step {second}\x07"));
            alerts.extend(scene.wait(1.0));
        }
        // After 2, 32 and 92 seconds, with what it said last.
        assert_eq!(alerts, ["Step 1", "Step 31", "Step 91"]);
    }

    #[test]
    fn a_long_command_tells_how_it_ended() {
        for (seconds, status, expected) in [
            (29.0, "0", None),
            (30.0, "0", Some("cargo build is done. It took 30 seconds.")),
            (
                720.0,
                "101",
                Some("cargo build failed. Exit status 101, after 12 minutes."),
            ),
            (
                12_000.0,
                "0",
                Some("cargo build is done. It took 3 h 20 min."),
            ),
            (7200.0, "", Some("cargo build is done. It took 2 h.")),
        ] {
            let mut scene = Scene::new();
            scene.print(START);
            assert_eq!(scene.wait(seconds), NOTHING);
            scene.print(&format!("\x1b]133;D;{status}\x07\x1b]133;A\x07"));
            assert_eq!(scene.wait(3.0).first().map(String::as_str), expected);
            assert_eq!(scene.activity().needs_you, expected.is_some());
        }
        // Only a start and an end that belong together.
        let mut scene = Scene::new();
        scene.print("\x1b]133;D;0\x07");
        scene.print(START);
        scene.wait(60.0);
        scene.print("\x1b]133;A\x07\x1b]133;D;0\x07");
        assert_eq!(scene.wait(5.0), NOTHING);
    }

    #[test]
    fn lists_show_an_ended_command_until_somebody_looks() {
        let mut scene = Scene::new();
        scene.print("\x1b]0;~/portal\x07");
        scene.print(START);
        assert_eq!(scene.activity().state, None);
        scene.wait(45.0);
        scene.print("\x1b]133;D;2\x07");
        let activity = scene.activity();
        assert_eq!(activity.state, Some(ProgramState::Error));
        assert_eq!(activity.title.as_deref(), Some("cargo build"));
        assert_eq!(
            activity.message.as_deref(),
            Some("Exit status 2, after 45 seconds.")
        );
        assert!(activity.needs_you);
        scene.terminal.seen();
        let expected = Activity {
            window_title: Some("~/portal".into()),
            ..Default::default()
        };
        assert_eq!(scene.activity(), expected);
    }

    #[test]
    fn a_message_is_shown_next_to_work_that_goes_on() {
        let mut scene = Scene::new();
        scene.report("working", "Building");
        scene.print("\x1b]777;notify;Docker;Image is pushed\x07");
        let activity = scene.activity();
        assert_eq!((activity.state, activity.needs_you), (None, true));
        assert_eq!(activity.message.as_deref(), Some("Image is pushed"));
        // A question is more important than a message.
        scene.report("blocked", "Allow?");
        assert_eq!(scene.activity().message.as_deref(), Some("Allow?"));
        scene.report("working", "Building");
        scene.terminal.seen();
        assert_eq!(scene.activity().state, Some(ProgramState::Working));
    }

    #[test]
    fn what_is_old_comes_back_without_an_alert() {
        let restored = |output: &str| {
            let mut scene = Scene::new();
            scene.print_as(output, true);
            assert_eq!(scene.wait(3600.0), NOTHING);
            scene
        };
        // Still open, so it still needs the owner.
        let mut scene = restored("\x1b]7501;state=blocked:app=codex\x07\x07\x1b]9;Hi\x07");
        assert_eq!(scene.activity().state, Some(ProgramState::Blocked));
        assert!(scene.activity().needs_you);
        scene.report("working", "");
        scene.report("blocked", "New");
        assert_eq!(scene.wait(3.0).len(), 1);
        // Nobody knows whether they saw this one.
        let mut scene =
            restored("\x1b]7501;state=done:app=codex\x07\x1b]133;D;0\x07\x1b]133;A\x07");
        assert_eq!(scene.activity().state, Some(ProgramState::Done));
        assert!(!scene.activity().needs_you);
        assert!(scene.terminal.seen());
        assert_eq!(scene.activity().state, Some(ProgramState::Idle));
        // A command that goes on over the restart. Nobody knows how long it took.
        for (status, expected) in [
            (0, "cargo build is done"),
            (2, "cargo build failed. Exit status 2."),
        ] {
            let mut scene = Scene::new();
            scene.print_as(START, true);
            assert_eq!(scene.wait(5.0), NOTHING);
            scene.print(&format!("\x1b]133;D;{status}\x07"));
            assert_eq!(scene.wait(3.0), [expected]);
        }
    }

    #[test]
    fn what_browsers_get_is_what_the_contract_says() {
        let schema: Value = serde_json::from_str(include_str!(
            "../../../contracts/v2/sessions-response.schema.json"
        ))
        .unwrap();
        let schema = &schema["properties"]["sessions"]["items"]["properties"]["activity"];
        let mut strict = schema.clone();
        strict["additionalProperties"] = false.into();
        let contract = jsonschema::validator_for(&strict).unwrap();
        for output in [
            "\x1b]7501;state=blocked:kind=auth:app=brew:title=YQ==:msg=Yg==:progress=7\x07\x1b]2;t\x07",
            "\x1b]7501;state=error\x07",
            "\x1b]777;notify;CI;All green\x07",
            "\x07",
        ] {
            let mut scene = Scene::new();
            scene.print(output);
            let activity = serde_json::to_value(scene.activity()).unwrap();
            assert!(contract.is_valid(&activity), "{activity:#}");
            assert_eq!(activity["needs_you"], true);
        }
        // Lists stay short: what is not there is left out.
        let mut scene = Scene::new();
        scene.report("working", "");
        let activity = serde_json::to_value(scene.activity()).unwrap();
        let names: Vec<_> = activity.as_object().unwrap().keys().collect();
        assert_eq!(names, ["app", "since", "state"]);
    }

    #[test]
    fn the_last_words_of_a_session_count() {
        let mut scene = Scene::new();
        assert_eq!(scene.terminal.last_words(), None);
        scene.report("blocked", "Allow?");
        assert_eq!(scene.terminal.last_words(), None);
        scene.report("done", "Bye");
        let words = scene.terminal.last_words().unwrap();
        assert_eq!(words[0].text, "Claude Code is done: Bye");
        scene.wait(3.0);
        assert_eq!(scene.terminal.last_words(), None);
    }

    #[test]
    fn a_worker_is_named_after_its_program() {
        let mut scene = Scene::new();
        scene.report("working", "");
        scene.print(
            "\x1b]7501;state=blocked:kind=question:id=eu-west:title=RVUgV2VzdA==:msg=R28gb24/\x07",
        );
        assert_eq!(
            scene.wait(3.0),
            ["Claude Code (EU West) has a question: Go on?"]
        );
    }

    #[test]
    fn a_folder_counts_only_on_the_host_of_the_session() {
        let folder = |scene: &mut Scene, host: &str, path: &str| {
            scene.print(&format!("\x1b]7;file://{host}{path}\x07"));
            scene.terminal.folder().map(str::to_string)
        };
        let mut scene = Scene::new();
        assert_eq!(folder(&mut scene, "WEB-1", "/srv").as_deref(), Some("/srv"));
        assert_eq!(folder(&mut scene, "", "/tmp").as_deref(), Some("/tmp"));
        // Somebody went on to another machine.
        assert_eq!(folder(&mut scene, "db-7", "/var").as_deref(), Some("/tmp"));
        assert_eq!(
            folder(&mut scene, "web-1.internal", "/etc").as_deref(),
            Some("/etc")
        );

        // An address says nothing about the name, but the first shell does.
        let mut scene = Scene::new();
        let now = scene.now();
        scene.terminal.begins("10.0.0.12", true, now);
        assert_eq!(folder(&mut scene, "build", "/a").as_deref(), Some("/a"));
        assert_eq!(folder(&mut scene, "10", "/b").as_deref(), Some("/a"));
        assert_eq!(folder(&mut scene, "build", "/c").as_deref(), Some("/c"));
        // Not for a session that was there before, nor for a shell that comes much later.
        for (is_new, wait) in [(false, 0), (true, 61_000)] {
            let mut scene = Scene::new();
            let now = scene.now();
            scene.terminal.begins("10.0.0.12", is_new, now);
            scene.clock += wait;
            assert_eq!(folder(&mut scene, "build", "/a"), None);
        }
    }
}
