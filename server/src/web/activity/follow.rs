//! Follows the recorded output of every running session, whoever is looking. One thread asks
//! for the length of each log a few times a second, and reads what is new.
use super::osc::{Parser, Signal};
use super::*;
use alerts::Alert;
use std::os::unix::fs::FileExt;
use std::time::SystemTime;

const LOOK_EVERY: Duration = Duration::from_millis(250);
/// A session that ends takes its socket away. One whose process was killed leaves it there,
/// so somebody has to knock now and then.
const KNOCK_EVERY: Duration = Duration::from_secs(10);
/// How long a session that was just started may take to get its socket.
const START_PATIENCE: ChronoDuration = ChronoDuration::seconds(60);
const LIST_AGAIN_AFTER: Duration = Duration::from_secs(1);
/// Who has a session open when it ends writes that down. After this nobody had.
const END_PATIENCE: Duration = Duration::from_secs(5);
/// Every open browser reads the list of sessions after an announcement.
const ANNOUNCE_GAP: Duration = Duration::from_secs(1);
/// For what a program works on, which can change with every file it compiles.
const TEXT_GAP: Duration = Duration::from_secs(3);

const PIECE_BYTES: usize = 64 * 1024;
/// The most to read again after a restart of the server. More than the recorder keeps, unless
/// somebody told it to keep more.
const MAX_PAST_BYTES: u64 = 32 * 1024 * 1024;
/// How much of the last output is remembered, to know the place again.
const KNOWN_BYTES: usize = 4096;
/// As much of it is compared before anything new is read.
const CHECK_BYTES: usize = 256;
/// Less than this can be anywhere in a log.
const LEAST_KNOWN_BYTES: usize = 512;
/// The recorder takes a moment to write a shorter log.
const SETTLE_LOOKS: u32 = 2;
/// A place that is not there after so many looks is gone.
const LOST_LOOKS: u32 = 8;

/// Start to follow the sessions and to alert the owner.
pub(in crate::web) fn start(state: &AppState) {
    let _ = state.activity.live.set(state.live.clone());
    let outbox = alerts::start(state);
    let stopping = state.stopping.clone();
    let mut watcher = Watcher::new(&state.state_dir, state.activity.clone());
    let thread = thread::Builder::new().name("activity".into());
    let started = thread.spawn(move || {
        while !stopping.load(Ordering::SeqCst) {
            for alert in watcher.look() {
                outbox.send(alert);
            }
            thread::sleep(LOOK_EVERY);
        }
    });
    if let Err(error) = started {
        eprintln!("Portal cannot follow what happens in the terminals: {error}");
    }
}

struct Watcher {
    state_dir: PathBuf,
    board: Arc<Board>,
    followed: HashMap<Uuid, Followed>,
    /// The folder with sessions as it was when they were listed, and when that was.
    listed: Option<(SystemTime, Duration)>,
    /// A session is about to start, or the folder changed while it was read.
    is_unsettled: bool,
    /// Files of ended sessions, to read none of them twice.
    ended: HashMap<Uuid, SystemTime>,
    /// Sessions that ended a moment ago.
    just_ended: Vec<(Uuid, Now)>,
    announced: Option<Duration>,
    has_complained: bool,
    buffer: Vec<u8>,
    signals: Vec<Signal>,
}

struct Followed {
    session: SessionMetadata,
    socket: PathBuf,
    knocked: Duration,
    log: Log,
}

impl Watcher {
    fn new(state_dir: &Path, board: Arc<Board>) -> Self {
        Self {
            state_dir: state_dir.to_path_buf(),
            board,
            followed: HashMap::new(),
            listed: None,
            is_unsettled: false,
            ended: HashMap::new(),
            just_ended: Vec::new(),
            announced: None,
            has_complained: false,
            buffer: vec![0; PIECE_BYTES],
            signals: Vec::new(),
        }
    }

    /// One look at everything. Returns what the owner has to hear about.
    fn look(&mut self) -> Vec<Alert> {
        self.look_at(self.board.now())
    }

    fn look_at(&mut self, now: Now) -> Vec<Alert> {
        // Once, and not with every look for as long as it lasts.
        match self.find_sessions(now) {
            Err(error) if !self.has_complained => {
                eprintln!("Portal cannot find the sessions to follow: {error:#}");
                self.has_complained = true;
            }
            found => self.has_complained = found.is_err(),
        }
        // Before their last output is read, so that nothing can come after it.
        let gone: Vec<Uuid> = self
            .followed
            .iter_mut()
            .filter_map(|(id, session)| (!session.is_running(&self.state_dir, now)).then_some(*id))
            .collect();
        for (id, session) in &mut self.followed {
            // A log that cannot be read now may be there the next time.
            let _ = session
                .log
                .read_on(&mut self.buffer, |bytes, parser, is_past| {
                    self.signals.clear();
                    parser.feed(bytes, &mut self.signals);
                    if self.signals.is_empty() {
                        return;
                    }
                    let mut terminals = self.board.terminals();
                    let terminal = terminals.entry(*id).or_default();
                    for signal in self.signals.drain(..) {
                        terminal.hear(signal, now, is_past);
                    }
                });
        }

        self.note_ends(now);
        let mut alerts = Vec::new();
        let mut terminals = self.board.terminals();
        for id in &gone {
            self.followed.remove(id);
            self.just_ended.push((*id, now));
            if let Some(news) = terminals.remove(id).and_then(|mut one| one.last_words()) {
                alerts.push(Alert {
                    session_id: *id,
                    news,
                    is_last: true,
                });
            }
        }
        for (id, terminal) in terminals.iter_mut() {
            if let Some(news) = terminal.alert(now) {
                alerts.push(Alert {
                    session_id: *id,
                    news,
                    is_last: false,
                });
            }
        }
        let change = terminals
            .values()
            .map(|terminal| Change::between(terminal.shown.as_ref(), terminal.activity().as_ref()))
            .max()
            .unwrap_or(Change::Nothing);
        let change = if gone.is_empty() {
            change
        } else {
            Change::State
        };
        let gap = match change {
            Change::Nothing => None,
            Change::Text => Some(TEXT_GAP),
            Change::State => Some(ANNOUNCE_GAP),
        };
        // What has to wait is found again by the next look, except for the end of a session.
        let is_time = |gap| self.announced.is_none_or(|last| now.clock >= last + gap);
        if gap.is_some_and(is_time) || !gone.is_empty() {
            for terminal in terminals.values_mut() {
                terminal.shown = terminal.activity();
            }
            self.announced = Some(now.clock);
            drop(terminals);
            self.board.announce();
        }
        alerts
    }

    /// Follow the sessions that are running. The folder is only read when it has changed.
    fn find_sessions(&mut self, now: Now) -> Result<()> {
        let folder = sessions_dir(&self.state_dir);
        let modified = match fs::metadata(&folder) {
            Ok(metadata) => metadata.modified()?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let is_first = self.listed.is_none();
        if let Some((last, at)) = self.listed
            && last == modified
            && !(self.is_unsettled && now.clock >= at + LIST_AGAIN_AFTER)
        {
            return Ok(());
        }
        self.listed = Some((modified, now.clock));
        // Clocks of files are coarse. A change right after this could carry the same time.
        self.is_unsettled = SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age < LIST_AGAIN_AFTER);
        let mut ended = HashMap::new();
        for entry in fs::read_dir(&folder)? {
            let entry = entry?;
            let path = entry.path();
            let Some(id) = path
                .file_name()
                .and_then(|name| name.to_str()?.strip_suffix(".json"))
                .and_then(|name| Uuid::parse_str(name).ok())
            else {
                continue;
            };
            let Ok(modified) = entry.metadata().and_then(|metadata| metadata.modified()) else {
                continue;
            };
            if self.followed.contains_key(&id) {
                continue;
            }
            if self.ended.get(&id) == Some(&modified) {
                ended.insert(id, modified);
                continue;
            }
            // A session that cannot be read is not followed. Lists of sessions complain about it.
            let Ok(Some(session)) = load_session_metadata(&self.state_dir, id) else {
                continue;
            };
            if session.ended_at.is_some() {
                ended.insert(id, modified);
            } else if is_running(&self.state_dir, &session).unwrap_or(false) {
                self.follow(session, is_first, now);
            } else if now.at - session.updated_at < START_PATIENCE {
                self.is_unsettled = true;
            }
        }
        self.ended = ended;
        // Whoever still shows a session that is over looks at nothing that can change.
        let followed = &self.followed;
        self.board
            .terminals()
            .retain(|id, terminal| followed.contains_key(id) || terminal.lookers > 0);
        Ok(())
    }

    fn follow(&mut self, session: SessionMetadata, is_older: bool, now: Now) {
        let id = session.session_id;
        let path = logs_dir(&self.state_dir).join(format!("{id}.typescript"));
        let is_whole = !is_older || starts_with_its_first_line(&path).unwrap_or(false);
        self.board
            .terminals()
            .entry(id)
            .or_default()
            .begins(&session.target_host, is_whole, now);
        let followed = Followed {
            socket: sessions_socket_path(&self.state_dir, id),
            session,
            knocked: now.clock,
            log: Log::new(path, is_older),
        };
        self.followed.insert(id, followed);
    }

    /// A session that ends while nobody has it open does not write down when.
    fn note_ends(&mut self, now: Now) {
        let state_dir = &self.state_dir;
        self.just_ended.retain(|(id, at)| {
            if now.clock < at.clock + END_PATIENCE {
                return true;
            }
            if let Err(error) = note_end(state_dir, *id, at.at) {
                eprintln!("Portal could not note the end of a session: {error:#}");
            }
            false
        });
    }
}

/// The recorder writes this line, and it goes with the first shortening of the log.
fn starts_with_its_first_line(log: &Path) -> io::Result<bool> {
    const FIRST: &[u8] = b"Script started on ";
    let mut start = [0; FIRST.len()];
    fs::File::open(log)?.read_exact(&mut start)?;
    Ok(start == FIRST)
}

fn note_end(state_dir: &Path, session_id: Uuid, at: DateTime<Utc>) -> Result<()> {
    let Some(mut session) = load_session_metadata(state_dir, session_id)? else {
        return Ok(());
    };
    // Somebody noted it, or started the session again.
    if session.ended_at.is_some() || session.updated_at > at || is_running(state_dir, &session)? {
        return Ok(());
    }
    session.ended_at = Some(at);
    session.updated_at = at;
    session.process_id = None;
    session.process_group_id = None;
    save_session_metadata(state_dir, &session)
}

/// How much lists of sessions have to change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Change {
    Nothing,
    Text,
    State,
}

impl Change {
    /// A few percent more work done is no change. Lists ask again by themselves.
    fn between(shown: Option<&Activity>, now: Option<&Activity>) -> Self {
        let none = Activity::default();
        let (shown, now) = (shown.unwrap_or(&none), now.unwrap_or(&none));
        let state = |one: &Activity| (one.state, one.kind, one.needs_you, one.app.clone());
        let text = |one: &Activity| {
            (
                one.title.clone(),
                one.message.clone(),
                one.window_title.clone(),
            )
        };
        if state(shown) != state(now) {
            Self::State
        } else if text(shown) != text(now) {
            Self::Text
        } else {
            Self::Nothing
        }
    }
}

impl Followed {
    /// In doubt it is: then the next look decides.
    fn is_running(&mut self, state_dir: &Path, now: Now) -> bool {
        if !self.socket.exists() {
            return false;
        }
        if now.clock < self.knocked + KNOCK_EVERY {
            return true;
        }
        self.knocked = now.clock;
        is_running(state_dir, &self.session).unwrap_or(true)
    }
}

/// The recorded output of one session, and how far it has been read.
struct Log {
    path: PathBuf,
    parser: Parser,
    /// Everything before this place was read.
    at: u64,
    /// The last of it.
    known: Vec<u8>,
    /// What is in it was printed before this server started.
    is_past: bool,
    /// The length and the time of change at the last look.
    last: Option<(u64, SystemTime)>,
    /// For how many looks the place has been missing.
    lost: u32,
}

impl Log {
    fn new(path: PathBuf, is_past: bool) -> Self {
        Self {
            path,
            parser: Parser::default(),
            at: 0,
            known: Vec::new(),
            is_past,
            last: None,
            lost: 0,
        }
    }

    /// Hand everything that is new to `read`, in pieces.
    fn read_on(
        &mut self,
        buffer: &mut [u8],
        mut read: impl FnMut(&[u8], &mut Parser, bool),
    ) -> io::Result<()> {
        let metadata = match fs::metadata(&self.path) {
            // A session that keeps no output, or that printed nothing yet.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.is_past = false;
                return Ok(());
            }
            metadata => metadata?,
        };
        let now = (metadata.len(), metadata.modified()?);
        if self.last == Some(now) && self.lost == 0 {
            return Ok(());
        }
        let file = fs::File::open(&self.path)?;
        // What is written after this is for the next look.
        let end = now.0;
        if self.is_past && self.at == 0 {
            self.at = end.saturating_sub(MAX_PAST_BYTES);
        } else if !self.is_in_place(&file, end)? && !self.find_place(&file, end)? {
            return Ok(());
        }
        while self.at < end {
            let size = buffer
                .len()
                .min(usize::try_from(end - self.at).unwrap_or(usize::MAX));
            let size = file.read_at(&mut buffer[..size], self.at)?;
            if size == 0 {
                break; // It became shorter just now.
            }
            read(&buffer[..size], &mut self.parser, self.is_past);
            self.remember(&buffer[..size]);
            self.at += size as u64;
        }
        self.is_past = false;
        self.last = Some(now);
        Ok(())
    }

    fn remember(&mut self, bytes: &[u8]) {
        let bytes = &bytes[bytes.len().saturating_sub(KNOWN_BYTES)..];
        let keep = (self.known.len() + bytes.len()).saturating_sub(KNOWN_BYTES);
        self.known.drain(..keep);
        self.known.extend_from_slice(bytes);
    }

    /// The recorder shortens a log that gets too long, in place. After that other bytes are
    /// in front of where reading stopped, or none.
    fn is_in_place(&self, file: &fs::File, end: u64) -> io::Result<bool> {
        if self.at > end {
            return Ok(false);
        }
        let known = &self.known[self.known.len().saturating_sub(CHECK_BYTES)..];
        let mut there = vec![0; known.len()];
        match file.read_exact_at(&mut there, self.at - known.len() as u64) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(false),
            read => read.map(|()| there == known),
        }
    }

    /// Look for what was read last. `false` when it may still turn up.
    fn find_place(&mut self, file: &fs::File, end: u64) -> io::Result<bool> {
        self.lost += 1;
        if self.lost < SETTLE_LOOKS {
            return Ok(false);
        }
        let start = end.saturating_sub(MAX_PAST_BYTES);
        let mut log = vec![0; usize::try_from(end - start).unwrap_or_default()];
        match file.read_exact_at(&mut log, start) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(false),
            read => read?,
        }
        let is_last_try = self.lost >= LOST_LOOKS;
        // All of it, unless the log is hardly longer than that.
        let known = &self.known[self.known.len().saturating_sub(log.len() / 2)..];
        let place = match end_of(known, &log) {
            None if is_last_try => end_of_the_start(known, &log),
            place => place,
        };
        match place {
            Some(place) => self.at = start + place as u64,
            // More was printed than the log can hold, so all that is there is new.
            None if is_last_try => {
                self.at = start;
                self.known.clear();
                self.parser = Parser::default();
            }
            None => return Ok(false),
        }
        self.lost = 0;
        Ok(true)
    }
}

/// What is printed in the moment that the recorder shortens its log can get lost. Then only
/// the first part of the known output is there, and what follows it is new.
fn end_of_the_start(known: &[u8], log: &[u8]) -> Option<usize> {
    let mut size = known.len();
    while size > LEAST_KNOWN_BYTES {
        size = (size * 3 / 4).max(LEAST_KNOWN_BYTES);
        if let Some(end) = end_of(&known[..size], log) {
            let rest = known[size..].iter().zip(&log[end..]);
            return Some(end + rest.take_while(|(known, there)| known == there).count());
        }
    }
    None
}

/// Where the last copy of `known` in `log` ends. This is the method of Knuth, Morris and
/// Pratt from the back to the front: no output can make it slow.
fn end_of(known: &[u8], log: &[u8]) -> Option<usize> {
    if known.is_empty() || known.len() > log.len() {
        return None;
    }
    let known_from_end = |at: usize| known[known.len() - 1 - at];
    let mut borders = vec![0; known.len()];
    let mut size = 0;
    for at in 1..known.len() {
        while size > 0 && known_from_end(at) != known_from_end(size) {
            size = borders[size - 1];
        }
        size += usize::from(known_from_end(at) == known_from_end(size));
        borders[at] = size;
    }
    let mut size = 0;
    for (at, byte) in log.iter().enumerate().rev() {
        while size > 0 && *byte != known_from_end(size) {
            size = borders[size - 1];
        }
        size += usize::from(*byte == known_from_end(size));
        if size == known.len() {
            return Some(at + size);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::super::tests::test_state;
    use super::*;
    use std::os::unix::net::UnixListener;

    /// A log that is followed, and every line of it that was heard.
    struct Followed {
        log: Log,
        heard: String,
    }

    impl Followed {
        fn new(path: &Path, is_past: bool) -> Self {
            Self {
                log: Log::new(path.to_path_buf(), is_past),
                heard: String::new(),
            }
        }

        fn look(&mut self) {
            let heard = &mut self.heard;
            self.log
                .read_on(&mut vec![0; 1000], |bytes, _, _| {
                    heard.push_str(&String::from_utf8_lossy(bytes));
                })
                .unwrap();
        }

        fn lines(&self) -> Vec<usize> {
            let lines = self.heard.lines();
            lines
                .map(|line| line.trim_end_matches('.').parse().unwrap())
                .collect()
        }
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Every line has its number, so that nothing can be missed or read twice unseen.
    fn append(path: &Path, lines: std::ops::Range<usize>) {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        let text: String = lines
            .map(|line| format!("{line}{}\n", ".".repeat(line % 90)))
            .collect();
        file.write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn reads_everything_once_while_the_recorder_shortens_the_log() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        follower.look();
        let mut random = 11u64;
        let mut next = |below: usize| {
            random = random
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (random >> 33) as usize % below
        };
        let (mut line, mut cuts) = (0, 0);
        for round in 0..1500 {
            let more = 1 + next(120);
            append(&path, line..line + more);
            line += more;
            // It keeps half of this, which is more than is printed between a few looks.
            cuts += usize::from(
                crate::compact_live_log_window(&path, 200_000)
                    .unwrap()
                    .is_some(),
            );
            if next(3) == 0 || round % 5 == 0 {
                follower.look();
            }
        }
        for _ in 0..3 {
            follower.look();
        }
        assert!(cuts > 30, "{cuts} cuts");
        let lines = follower.lines();
        assert_eq!(lines.len(), line);
        assert!(lines.iter().copied().eq(0..line));
    }

    #[test]
    fn a_log_that_is_shortened_can_be_longer_again_by_the_next_look() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        append(&path, 0..2000);
        follower.look();
        let before = fs::metadata(&path).unwrap().len();
        // All of this between two looks. Its length says that nothing was taken away.
        append(&path, 2000..2100);
        crate::truncate_log_to_tail_in_place(&path, 60_000).unwrap();
        append(&path, 2100..4000);
        assert!(fs::metadata(&path).unwrap().len() > before);
        for _ in 0..SETTLE_LOOKS {
            follower.look();
        }
        assert!(follower.lines().into_iter().eq(0..4000));
    }

    #[test]
    fn a_very_small_log_is_followed_too() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        for line in 0..400 {
            append(&path, line..line + 1);
            follower.look();
            crate::compact_live_log_window(&path, 5000).unwrap();
            for _ in 0..SETTLE_LOOKS {
                follower.look();
            }
        }
        assert!(follower.lines().into_iter().eq(0..400));
    }

    #[test]
    fn waits_for_a_log_that_is_being_written() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        append(&path, 0..2000);
        follower.look();
        let all = fs::read(&path).unwrap();
        // Empty first, then a part, then the rest and something new.
        fs::write(&path, "").unwrap();
        follower.look();
        fs::write(&path, &all[all.len() - 60_000..all.len() - 30_000]).unwrap();
        follower.look();
        follower.look();
        fs::write(&path, &all[all.len() - 60_000..]).unwrap();
        append(&path, 2000..2010);
        follower.look();
        assert!(follower.lines().into_iter().eq(0..2010));
    }

    #[test]
    fn output_that_the_recorder_loses_brings_nothing_back() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        append(&path, 0..2000);
        follower.look();
        // The last kilobyte was printed while the log was cut, and is gone.
        let all = fs::read(&path).unwrap();
        fs::write(&path, &all[all.len() - 60_000..all.len() - 1000]).unwrap();
        append(&path, 2000..2010);
        for _ in 0..LOST_LOOKS {
            follower.look();
        }
        let lines = follower
            .heard
            .lines()
            .filter(|line| !line.is_empty())
            .count();
        assert!((2009..=2011).contains(&lines), "{lines}");
        assert!(
            follower
                .heard
                .ends_with("2009.............................\n")
        );
    }

    #[test]
    fn goes_on_after_more_output_than_the_log_can_hold() {
        let dir = TempDir::new();
        let path = dir.0.join("log");
        let mut follower = Followed::new(&path, false);
        append(&path, 0..2000);
        follower.look();
        fs::remove_file(&path).unwrap();
        append(&path, 5000..6000);
        for _ in 0..LOST_LOOKS {
            assert!(follower.lines().iter().all(|line| *line < 2000));
            follower.look();
        }
        assert!(follower.lines().into_iter().eq((0..2000).chain(5000..6000)));
        append(&path, 6000..6001);
        follower.look();
        assert_eq!(follower.lines().last(), Some(&6000));
    }

    #[test]
    fn the_end_of_known_output_is_found_whatever_it_is() {
        let slow = |known: &[u8], log: &[u8]| {
            (known.len()..=log.len())
                .rev()
                .find(|end| log[..*end].ends_with(known))
        };
        let mut random = 3u64;
        for round in 0..20_000usize {
            let mut text = |size: usize| -> Vec<u8> {
                (0..size)
                    .map(|_| {
                        random = random
                            .wrapping_mul(6364136223846793005)
                            .wrapping_add(1442695040888963407);
                        b'a' + (random >> 40) as u8 % 2
                    })
                    .collect()
            };
            let (known, log) = (text(1 + round % 7), text(round % 40));
            assert_eq!(
                end_of(&known, &log),
                slow(&known, &log),
                "{known:?} in {log:?}"
            );
        }
        assert_eq!(end_of(b"", b"abc"), None);
        // What would make a simple search compare everything with everything.
        let known = [&b"b"[..], &[b'a'; KNOWN_BYTES - 1]].concat();
        assert_eq!(end_of(&known, &vec![b'a'; 4 << 20]), None);
    }

    /// Sessions in a folder of their own. A socket stands for the process of a session.
    struct Sessions {
        state: AppState,
        live: broadcast::Receiver<LiveEvent>,
        watcher: Watcher,
        sockets: HashMap<Uuid, UnixListener>,
        clock: Duration,
    }

    impl Sessions {
        fn new() -> Self {
            let state = test_state();
            ensure_session_dirs(&state.state_dir).unwrap();
            state.activity.live.set(state.live.clone()).unwrap();
            Self {
                live: state.live.subscribe(),
                watcher: Watcher::new(&state.state_dir, state.activity.clone()),
                sockets: HashMap::new(),
                clock: Duration::ZERO,
                state,
            }
        }

        fn start(&mut self) -> Uuid {
            let id = Uuid::new_v4();
            let now = Utc::now();
            let session = SessionMetadata {
                schema_version: 2,
                session_id: id,
                session_name: format!("portal-{id}"),
                display_name: None,
                target_host: "web-1".into(),
                target_port: 22,
                target_user: "john".into(),
                created_at: now,
                updated_at: now,
                ended_at: None,
                process_group_id: None,
                process_id: None,
                runtime_generation: crate::runtime::generation(&self.state.state_dir).unwrap(),
            };
            save_session_metadata(&self.state.state_dir, &session).unwrap();
            let socket = sessions_socket_path(&self.state.state_dir, id);
            self.sockets.insert(id, UnixListener::bind(socket).unwrap());
            id
        }

        fn end(&mut self, id: Uuid) {
            self.sockets.remove(&id);
            fs::remove_file(sessions_socket_path(&self.state.state_dir, id)).unwrap();
        }

        fn print(&self, id: Uuid, output: &str) {
            let path = logs_dir(&self.state.state_dir).join(format!("{id}.typescript"));
            let mut log = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .unwrap();
            log.write_all(output.as_bytes()).unwrap();
        }

        /// The alerts of the next seconds: whose, the first line, and whether it is over.
        fn wait(&mut self, seconds: f64) -> Vec<(Uuid, String, bool)> {
            let mut alerts = Vec::new();
            for _ in 0..(seconds * 4.0) as usize {
                self.clock += LOOK_EVERY;
                let now = Now {
                    clock: self.clock,
                    at: Utc::now(),
                };
                for alert in self.watcher.look_at(now) {
                    alerts.push((alert.session_id, alert.news[0].text.clone(), alert.is_last));
                }
            }
            alerts
        }

        /// How often browsers were told to read the list again.
        fn announced(&mut self) -> usize {
            std::iter::from_fn(|| self.live.try_recv().ok()).count()
        }

        fn state_of(&self, id: Uuid) -> Option<ProgramState> {
            self.state.activity.of(id)?.state
        }
    }

    impl Drop for Sessions {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.state.state_dir);
        }
    }

    const ASK: &str = "\x1b]7501;state=blocked:kind=permission:app=claude-code\x1b\\";
    const WORK: &str = "\x1b]7501;state=working:app=claude-code\x1b\\";

    #[test]
    fn follows_a_session_that_nobody_has_open() {
        let mut sessions = Sessions::new();
        assert_eq!(sessions.wait(1.0), []);
        let (one, two) = (sessions.start(), sessions.start());
        sessions.print(one, "Script started on 2026-12-22\n$ claude\r\n");
        sessions.wait(2.0);
        assert_eq!(sessions.state.activity.of(one), None);
        assert_eq!(sessions.announced(), 0);

        let (start, end) = ASK.split_at(20);
        sessions.print(one, start);
        sessions.wait(0.5);
        sessions.print(one, end);
        sessions.wait(0.25);
        assert_eq!(sessions.state_of(one), Some(ProgramState::Blocked));
        assert_eq!(sessions.state_of(two), None);
        assert_eq!(sessions.state.activity.waiting(), [one]);
        assert_eq!(sessions.announced(), 1);
        assert_eq!(
            sessions.wait(10.0),
            [(one, "Claude Code needs permission".into(), false)]
        );
        assert_eq!(sessions.announced(), 0);
    }

    #[test]
    fn looking_ends_it_at_once_for_every_browser() {
        let mut sessions = Sessions::new();
        let id = sessions.start();
        let looker = Looker::new(sessions.state.activity.clone(), id);
        sessions.print(id, ASK);
        sessions.wait(3.0);
        sessions.announced();
        looker.set(true);
        looker.set(true);
        assert_eq!(sessions.announced(), 1);
        assert!(sessions.state.activity.waiting().is_empty());
        sessions.print(id, &format!("{WORK}\x07"));
        assert_eq!(sessions.wait(5.0), []);
        // The browser is gone without a word.
        drop(looker);
        sessions.print(id, ASK);
        assert_eq!(sessions.wait(3.0).len(), 1);

        // Typing counts too, but not what a terminal answers by itself.
        sessions.announced();
        let looker = Looker::new(sessions.state.activity.clone(), id);
        looker.typed(b"\x1b[?1;2c");
        looker.typed(b"");
        assert_eq!(sessions.state.activity.waiting(), [id]);
        looker.typed(b"y");
        assert!(sessions.state.activity.waiting().is_empty());
        assert_eq!(sessions.announced(), 1);
    }

    #[test]
    fn a_restart_of_the_server_brings_states_back_in_silence() {
        let mut sessions = Sessions::new();
        let (one, two) = (sessions.start(), sessions.start());
        sessions.print(one, &format!("{WORK}\x07\x1b]9;Old\x07{ASK}"));
        sessions.print(two, WORK);
        assert_eq!(sessions.wait(60.0), []);
        assert_eq!(sessions.state_of(one), Some(ProgramState::Blocked));
        assert_eq!(sessions.state_of(two), Some(ProgramState::Working));
        // What happens from now on is new.
        sessions.print(two, ASK);
        assert_eq!(sessions.wait(3.0).len(), 1);
        let three = sessions.start();
        sessions.print(three, ASK);
        assert_eq!(
            sessions.wait(4.0),
            [(three, "Claude Code needs permission".into(), false)]
        );
    }

    #[test]
    fn a_folder_comes_back_after_a_restart_when_the_log_is_whole() {
        let mut sessions = Sessions::new();
        let (whole, cut) = (sessions.start(), sessions.start());
        let folder = "\x1b]7;file://srv7/home/john/portal\x07";
        sessions.print(whole, &format!("Script started on 2026-12-22\n{folder}"));
        sessions.print(cut, folder);
        sessions.wait(1.0);
        let folder = |id| sessions.state.activity.folder(id);
        assert_eq!(folder(whole).as_deref(), Some("/home/john/portal"));
        assert_eq!(folder(cut), None);
    }

    #[test]
    fn notices_the_end_of_a_session_and_writes_it_down() {
        let mut sessions = Sessions::new();
        sessions.wait(1.0);
        let id = sessions.start();
        sessions.wait(2.0);
        sessions.announced();
        sessions.print(id, "\x1b]7501;state=done:app=codex\x07");
        sessions.end(id);
        assert_eq!(sessions.wait(0.25), [(id, "Codex is done".into(), true)]);
        assert_eq!(sessions.announced(), 1);
        assert_eq!(sessions.state.activity.of(id), None);
        let ended = |sessions: &Sessions| {
            let session = load_session_metadata(&sessions.state.state_dir, id)
                .unwrap()
                .unwrap();
            session.ended_at
        };
        // Whoever had it open gets the time to do that.
        assert_eq!(ended(&sessions), None);
        sessions.wait(6.0);
        assert!(ended(&sessions).is_some());

        // One whose process was killed leaves its socket.
        let id = sessions.start();
        sessions.wait(2.0);
        sessions.announced();
        sessions.sockets.remove(&id);
        sessions.wait(12.0);
        assert_eq!(sessions.announced(), 1);
    }

    #[test]
    fn browsers_hear_of_states_and_not_of_every_percent() {
        let mut sessions = Sessions::new();
        let id = sessions.start();
        sessions.wait(2.0);
        sessions.announced();
        for percent in 0..100 {
            sessions.print(
                id,
                &format!("\x1b]7501;state=working:progress={percent}\x07\x1b]0;⠋ make\x07"),
            );
            sessions.wait(0.25);
        }
        assert_eq!(sessions.announced(), 1);
        // A text that changes all the time.
        for file in 0..120 {
            sessions.print(id, &format!("\x1b]0;Compiling {file}\x07"));
            sessions.wait(0.25);
        }
        let texts = sessions.announced();
        assert!((9..=11).contains(&texts), "{texts} in 30 seconds");
        // A state that does.
        for round in 0..120 {
            sessions.print(id, if round % 2 == 0 { ASK } else { WORK });
            sessions.wait(0.25);
        }
        let states = sessions.announced();
        assert!(states <= 31, "{states} in 30 seconds");
    }

    #[test]
    fn a_file_that_is_no_session_stops_nothing() {
        let mut sessions = Sessions::new();
        let folder = sessions_dir(&sessions.state.state_dir);
        fs::write(folder.join(format!("{}.json", Uuid::new_v4())), "{").unwrap();
        fs::write(folder.join("notes.json"), "{}").unwrap();
        let id = sessions.start();
        sessions.print(id, ASK);
        sessions.wait(1.0);
        assert_eq!(sessions.state_of(id), Some(ProgramState::Blocked));
    }
}
