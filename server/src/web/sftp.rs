//! The SFTP protocol, version 3, over the SSH connection of a running session: just what it
//! takes to look into folders and to move files. A host decides itself what it answers, so
//! every length in an answer is checked, and nothing here waits without an end.
use super::*;
use axum::body::Bytes;
use futures_util::Stream;
use futures_util::stream::{self, FuturesOrdered};
use std::sync::{MutexGuard, PoisonError};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::time::Instant;

/// The most that every server takes or gives in one piece.
pub(super) const CHUNK: usize = 32 * 1024;
/// Small questions on their way at once, because the answer of a host far away takes a while.
pub(super) const AT_ONCE: usize = 32;
/// The same for a folder, of which each answer has about a hundred names.
const LISTS_AT_ONCE: usize = 4;
const MAX_PACKET: usize = 256 * 1024;
/// Linux allows 255 bytes, other systems 255 characters.
const MAX_NAME: usize = 1024;
const MAX_PATH: usize = 4096;
const MAX_HANDLE: usize = 256;
/// What the shell in front of the server may print, for example in `.bashrc`.
const MAX_GREETING: usize = 64 * 1024;
const START_PATIENCE: Duration = Duration::from_secs(20);
/// A host that owes an answer and says nothing for this long is gone.
const PATIENCE: Duration = Duration::from_secs(60);

const INIT: u8 = 1;
const VERSION: u8 = 2;
const OPEN: u8 = 3;
const CLOSE: u8 = 4;
const READ: u8 = 5;
const WRITE: u8 = 6;
const LSTAT: u8 = 7;
const FSTAT: u8 = 8;
const FSETSTAT: u8 = 10;
const OPENDIR: u8 = 11;
const READDIR: u8 = 12;
const REMOVE: u8 = 13;
const MKDIR: u8 = 14;
const REALPATH: u8 = 16;
const STAT: u8 = 17;
const RENAME: u8 = 18;
const STATUS: u8 = 101;
const HANDLE: u8 = 102;
const DATA: u8 = 103;
const NAME: u8 = 104;
const ATTRS: u8 = 105;
const EXTENDED: u8 = 200;

const FOR_READING: u32 = 0x01;
/// Write, create, and fail when something has the name already, also when that is a link.
const NEW_FILE: u32 = 0x02 | 0x08 | 0x20;
const POSIX_RENAME: &[u8] = b"posix-rename@openssh.com";

/// Why something did not work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Trouble {
    /// The end of a file or a list, which is not always a problem.
    End,
    Missing,
    Denied,
    /// This version of the protocol has no other reasons. Often it is a full disk.
    Failed,
    /// The host offers no SFTP.
    NoSftp,
    /// The host allows no more sessions over one connection.
    Crowded,
    /// The connection is gone.
    Lost,
    /// The host stopped answering.
    Silent,
    /// The host's answers make no sense.
    Nonsense,
}

pub(super) type Outcome<T> = std::result::Result<T, Trouble>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Folder,
    File,
    Link,
    /// A device, a socket or a pipe.
    Other,
}

/// What a server says about a file. All of it can be missing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Attributes {
    pub(super) size: Option<u64>,
    /// User and group.
    pub(super) owner: Option<(u32, u32)>,
    pub(super) permissions: Option<u32>,
    /// Last read and last changed, in seconds since 1970.
    pub(super) times: Option<(u32, u32)>,
}

impl Attributes {
    pub(super) fn kind(&self) -> Kind {
        match self.permissions.unwrap_or_default() & 0o170000 {
            0o040000 => Kind::Folder,
            0o100000 => Kind::File,
            0o120000 => Kind::Link,
            _ => Kind::Other,
        }
    }
}

#[derive(Debug)]
pub(super) struct Entry {
    /// Not always UTF-8.
    pub(super) name: Bytes,
    pub(super) attributes: Attributes,
}

/// An open file or folder. Only its server knows what it means.
#[derive(Debug)]
pub(super) struct Handle(Bytes);

/// An open connection. It ends, with the `ssh` behind it, when this is dropped.
pub(super) struct Sftp {
    requests: mpsc::Sender<Vec<u8>>,
    waiting: Arc<Waiting>,
    /// It can put a file in the place of another one in one step.
    replaces: bool,
}

impl Sftp {
    pub(super) async fn connect(connection: &HostConnection) -> Outcome<Self> {
        let mut ssh = connection
            .ssh_over_session()
            .args(["-s", "--", &connection.target_host, "sftp"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| {
                eprintln!("Portal could not start ssh for files: {error}");
                Trouble::Lost
            })?;
        let (Some(input), Some(output)) = (ssh.stdout.take(), ssh.stdin.take()) else {
            return Err(Trouble::Lost);
        };
        let mut input = BufReader::with_capacity(2 * CHUNK, input);
        let mut output = output;
        match timeout(START_PATIENCE, hello(&mut input, &mut output)).await {
            Ok(Ok(replaces)) => Ok(Self::start(input, output, replaces, ssh)),
            Ok(Err(_)) => Err(why_it_ended(ssh).await),
            Err(_) => Err(Trouble::Silent),
        }
    }

    /// `ssh` stays for as long as the connection does.
    fn start(
        input: impl AsyncRead + Send + Unpin + 'static,
        output: impl AsyncWrite + Send + Unpin + 'static,
        replaces: bool,
        ssh: impl Send + 'static,
    ) -> Self {
        let (requests, queue) = mpsc::channel(AT_ONCE);
        let waiting = Arc::new(Waiting::default());
        let ours = waiting.clone();
        tokio::spawn(async move {
            keep_talking(input, output, queue, &ours).await;
            drop(ssh);
        });
        Self {
            requests,
            waiting,
            replaces,
        }
    }

    async fn ask(&self, request: Request) -> Outcome<Answer> {
        // First a place in the queue: an ID that never leaves would be waited for in vain.
        let Ok(place) = self.requests.reserve().await else {
            return Err(self.waiting.why_over());
        };
        let (id, answer) = self.waiting.wait()?;
        place.send(request.finish(id));
        answer.await.map_err(|_| self.waiting.why_over())
    }

    /// The full path, without links. The server starts in the home folder.
    pub(super) async fn real_path(&self, path: &str) -> Outcome<String> {
        let mut answer = self
            .ask(Request::about(REALPATH, path))
            .await?
            .expect(NAME)?;
        if answer.number()? != 1 {
            return Err(Trouble::Nonsense);
        }
        let path = String::from_utf8(answer.text(MAX_PATH)?.to_vec());
        path.ok()
            .filter(|path| path.starts_with('/') && !path.contains('\0'))
            .ok_or(Trouble::Nonsense)
    }

    /// About a file or a folder, also when a link leads to it.
    pub(super) async fn stat(&self, path: &str) -> Outcome<Attributes> {
        let answer = self.ask(Request::about(STAT, path)).await?;
        answer.expect(ATTRS)?.attributes()
    }

    /// The same, but about a link itself.
    pub(super) async fn link_stat(&self, path: &str) -> Outcome<Attributes> {
        let answer = self.ask(Request::about(LSTAT, path)).await?;
        answer.expect(ATTRS)?.attributes()
    }

    pub(super) async fn file_stat(&self, file: &Handle) -> Outcome<Attributes> {
        let answer = self.ask(Request::new(FSTAT).text(&file.0)).await?;
        answer.expect(ATTRS)?.attributes()
    }

    pub(super) async fn open_folder(&self, path: &str) -> Outcome<Handle> {
        self.ask(Request::about(OPENDIR, path)).await?.handle()
    }

    /// What is in a folder, and whether there is more than `most`.
    pub(super) async fn entries(
        &self,
        folder: &Handle,
        most: usize,
    ) -> Outcome<(Vec<Entry>, bool)> {
        let mut found = Vec::new();
        let mut lists = stream::repeat(())
            .map(|()| self.some_entries(folder))
            .buffered(LISTS_AT_ONCE);
        while let Some(list) = lists.next().await {
            let list = match list {
                Err(Trouble::End) => break,
                list => list?,
            };
            for entry in list.into_iter().filter(|entry| is_name(&entry.name)) {
                if found.len() == most {
                    return Ok((found, true));
                }
                found.push(entry);
            }
        }
        Ok((found, false))
    }

    async fn some_entries(&self, folder: &Handle) -> Outcome<Vec<Entry>> {
        let answer = self.ask(Request::new(READDIR).text(&folder.0)).await?;
        let mut answer = answer.expect(NAME)?;
        let count = answer.number()?;
        if count == 0 {
            return Err(Trouble::End);
        }
        // The answer ends long before a count that is too high does.
        let mut entries = Vec::new();
        for _ in 0..count {
            // A copy. A piece of the answer would keep all of it in memory, and a host can send a
            // long answer for every name.
            let name = Bytes::copy_from_slice(&answer.text(MAX_NAME)?);
            // The same as a line of `ls -l`, made for people.
            answer.text(MAX_PACKET)?;
            let attributes = answer.attributes()?;
            entries.push(Entry { name, attributes });
        }
        Ok(entries)
    }

    pub(super) async fn open_file(&self, path: &str) -> Outcome<Handle> {
        let request = Request::about(OPEN, path)
            .number(FOR_READING)
            .attributes(&Attributes::default());
        self.ask(request).await?.handle()
    }

    /// A new file. Without permissions it gets those that new files get on that host.
    pub(super) async fn create(&self, path: &str, permissions: Option<u32>) -> Outcome<Handle> {
        let request = Request::about(OPEN, path)
            .number(NEW_FILE)
            .attributes(&Attributes {
                permissions,
                ..Attributes::default()
            });
        self.ask(request).await?.handle()
    }

    /// A piece of a file, or [`Trouble::End`].
    pub(super) async fn read(&self, file: &Handle, at: u64, most: usize) -> Outcome<Bytes> {
        let request = Request::new(READ)
            .text(&file.0)
            .long(at)
            .number(most as u32);
        let data = self.ask(request).await?.expect(DATA)?.text(most)?;
        if data.is_empty() {
            return Err(Trouble::End);
        }
        Ok(data)
    }

    /// A server may give less than it was asked for. Then the rest is asked for again.
    async fn read_all(&self, file: &Handle, at: u64, length: usize) -> Outcome<Bytes> {
        let first = self.read(file, at, length).await?;
        if first.len() == length {
            return Ok(first);
        }
        let mut data = first.to_vec();
        while data.len() < length {
            let more = self.read(file, at + data.len() as u64, length - data.len());
            data.extend_from_slice(&more.await?);
        }
        Ok(data.into())
    }

    /// The first `size` bytes of a file, in order. [`Trouble::End`] when it has less.
    pub(super) fn contents<'a>(
        &'a self,
        file: &'a Handle,
        size: u64,
    ) -> impl Stream<Item = Outcome<Bytes>> + 'a {
        let start = (FuturesOrdered::new(), 0);
        stream::unfold(start, move |(mut reads, mut at)| async move {
            while at < size && reads.len() < self.room() {
                let length = (size - at).min(CHUNK as u64);
                reads.push_back(self.read_all(file, at, length as usize));
                at += length;
            }
            let part = reads.next().await?;
            Some((part, (reads, at)))
        })
    }

    /// How many reads or writes may be on their way now.
    pub(super) fn room(&self) -> usize {
        self.waiting.lock().window.size as usize
    }

    pub(super) async fn write(&self, file: &Handle, at: u64, data: Bytes) -> Outcome<()> {
        let request = Request::new(WRITE).text(&file.0).long(at).text(&data);
        self.ask(request).await?.done()
    }

    pub(super) async fn change(&self, file: &Handle, to: &Attributes) -> Outcome<()> {
        let request = Request::new(FSETSTAT).text(&file.0).attributes(to);
        self.ask(request).await?.done()
    }

    pub(super) async fn close(&self, file: &Handle) -> Outcome<()> {
        self.ask(Request::new(CLOSE).text(&file.0)).await?.done()
    }

    pub(super) async fn remove(&self, path: &str) -> Outcome<()> {
        self.ask(Request::about(REMOVE, path)).await?.done()
    }

    pub(super) async fn make_folder(&self, path: &str) -> Outcome<()> {
        let request = Request::about(MKDIR, path).attributes(&Attributes::default());
        self.ask(request).await?.done()
    }

    /// Fails when something has the new name already.
    pub(super) async fn rename(&self, from: &str, to: &str) -> Outcome<()> {
        let request = Request::about(RENAME, from).text(to.as_bytes());
        self.ask(request).await?.done()
    }

    /// Put a file in the place of another one. `spare` is a free name in the same folder,
    /// for servers that need two steps: then the old file is only gone when the new one is there.
    pub(super) async fn replace(&self, from: &str, to: &str, spare: &str) -> Outcome<()> {
        if self.replaces {
            let request = Request::new(EXTENDED).text(POSIX_RENAME);
            let request = request.text(from.as_bytes()).text(to.as_bytes());
            return self.ask(request).await?.done();
        }
        self.rename(to, spare).await?;
        if let Err(trouble) = self.rename(from, to).await {
            let _ = self.rename(spare, to).await;
            return Err(trouble);
        }
        let _ = self.remove(spare).await;
        Ok(())
    }
}

/// Something that can be in a folder. A path for a name would lead out of it.
fn is_name(name: &[u8]) -> bool {
    !matches!(name, b"" | b"." | b"..") && !name.contains(&b'/') && !name.contains(&0)
}

/// Greet the server and find its answer behind everything that the shell in front of it
/// prints. Tells whether it can put a file in the place of another one.
async fn hello(
    input: &mut (impl AsyncRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> io::Result<bool> {
    let version = [VERSION, 0, 0, 0, 3];
    output.write_all(&[0, 0, 0, 5, INIT, 0, 0, 0, 3]).await?;
    let mut last = [0xff; 9];
    for _ in 0..MAX_GREETING {
        last.rotate_left(1);
        last[8] = input.read_u8().await?;
        let [_, _, high, low, ..] = last;
        let length = usize::from(u16::from_be_bytes([high, low]));
        // No text looks like this.
        if last[..2] == [0, 0] && last[4..] == version && length >= version.len() {
            let mut rest = vec![0; length - version.len()];
            input.read_exact(&mut rest).await?;
            return Ok(extensions(rest).any(|name| name == POSIX_RENAME));
        }
    }
    Err(io::ErrorKind::InvalidData.into())
}

fn extensions(list: Vec<u8>) -> impl Iterator<Item = Bytes> {
    let mut rest = Answer {
        kind: VERSION,
        rest: list.into(),
    };
    std::iter::from_fn(move || {
        let name = rest.text(MAX_NAME).ok()?;
        rest.text(MAX_NAME).ok()?;
        Some(name)
    })
}

/// `ssh` ended before the server on the host said anything.
async fn why_it_ended(ssh: tokio::process::Child) -> Trouble {
    let Ok(Ok(output)) = timeout(Duration::from_secs(2), limited_output(ssh)).await else {
        return Trouble::NoSftp;
    };
    let said = String::from_utf8_lossy(&output.stderr);
    // With this code `ssh` speaks for itself. Without words the host just has no such server.
    let failed = output.status.code() == Some(255) && !said.trim().is_empty();
    if said.contains("refused by peer") {
        Trouble::Crowded
    } else if failed && !said.contains("subsystem request failed") {
        // It is not allowed to make a connection of its own, see `ssh_over_session`.
        Trouble::Lost
    } else {
        Trouble::NoSftp
    }
}

/// Pass requests on and hand out the answers, until nobody needs them any more, the
/// connection breaks or the host stops answering.
async fn keep_talking(
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
    mut requests: mpsc::Receiver<Vec<u8>>,
    waiting: &Waiting,
) {
    let send = async {
        while let Some(request) = requests.recv().await {
            if output.write_all(&request).await.is_err() {
                break;
            }
        }
        Trouble::Lost
    };
    let receive = async {
        loop {
            let handed_out = match read_packet(&mut input).await {
                Ok(packet) => waiting.hand_out(packet),
                Err(error) if error.kind() == io::ErrorKind::InvalidData => Err(Trouble::Nonsense),
                Err(_) => Err(Trouble::Lost),
            };
            if let Err(trouble) = handed_out {
                return trouble;
            }
        }
    };
    let why = tokio::select! {
        why = send => why,
        why = receive => why,
        () = waiting.silence() => Trouble::Silent,
    };
    let mut waiting = waiting.lock();
    waiting.over = Some(why);
    waiting.answers.clear();
}

async fn read_packet(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<u8>> {
    let length = input.read_u32().await? as usize;
    // At least the kind and the ID.
    if !(5..=MAX_PACKET).contains(&length) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut packet = vec![0; length];
    input.read_exact(&mut packet).await?;
    Ok(packet)
}

/// Who waits for which answer.
#[derive(Default)]
struct Waiting(Mutex<Waiters>);

struct Waiters {
    last_id: u32,
    /// By ID, and since when.
    answers: HashMap<u32, (oneshot::Sender<Answer>, Instant)>,
    window: Window,
    /// When the host last gave an answer, or began to owe one.
    since: Instant,
    /// Why there will be no more answers.
    over: Option<Trouble>,
}

impl Default for Waiters {
    fn default() -> Self {
        Self {
            last_id: 0,
            answers: HashMap::new(),
            window: Window::new(),
            since: Instant::now(),
            over: None,
        }
    }
}

impl Waiting {
    fn lock(&self) -> MutexGuard<'_, Waiters> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn why_over(&self) -> Trouble {
        self.lock().over.unwrap_or(Trouble::Lost)
    }

    fn wait(&self) -> Outcome<(u32, oneshot::Receiver<Answer>)> {
        let mut waiters = self.lock();
        if let Some(why) = waiters.over {
            return Err(why);
        }
        if waiters.answers.is_empty() {
            waiters.since = Instant::now();
        }
        let (sender, answer) = oneshot::channel();
        waiters.last_id = waiters.last_id.wrapping_add(1);
        let id = waiters.last_id;
        waiters.answers.insert(id, (sender, Instant::now()));
        Ok((id, answer))
    }

    fn hand_out(&self, packet: Vec<u8>) -> Outcome<()> {
        let kind = packet[0];
        let mut answer = Answer {
            kind,
            rest: Bytes::from(packet).slice(1..),
        };
        let id = answer.number()?;
        let mut waiters = self.lock();
        waiters.since = Instant::now();
        let (sender, asked) = waiters.answers.remove(&id).ok_or(Trouble::Nonsense)?;
        waiters.window.answered(asked.elapsed());
        // Whoever asked may have given up.
        let _ = sender.send(answer);
        Ok(())
    }

    /// Returns when the host has owed an answer for too long.
    async fn silence(&self) {
        loop {
            let (owes, since) = {
                let waiters = self.lock();
                (!waiters.answers.is_empty(), waiters.since)
            };
            let since = if owes { since } else { Instant::now() };
            if since.elapsed() >= PATIENCE {
                return;
            }
            tokio::time::sleep_until(since + PATIENCE).await;
        }
    }
}

/// How many reads or writes are on their way at once. A host far away needs many, or it waits
/// for the next one most of the time. On a slow line they only make a queue, and what
/// somebody types in the terminal waits in that too, because it goes over the same
/// connection. So there may be more for as long as the answers do not get slower.
struct Window {
    size: f64,
    /// The quickest answer so far: hardly anything was in front of that one.
    quickest: Duration,
    /// Until the first queue it grows quickly.
    starting: bool,
}

impl Window {
    const LEAST: f64 = 2.0;
    const START: f64 = 8.0;
    /// 2 MiB, as much as `ssh` lets through before the other side has to answer.
    const MOST: f64 = 64.0;
    /// Somebody who types hardly notices this.
    const QUEUE: Duration = Duration::from_millis(80);

    fn new() -> Self {
        Self {
            size: Self::START,
            quickest: Duration::MAX,
            starting: true,
        }
    }

    fn answered(&mut self, after: Duration) {
        self.quickest = self.quickest.min(after);
        let queued = after - self.quickest > Self::QUEUE;
        self.size = match (queued, self.starting) {
            (false, true) => self.size + 1.0,
            (true, true) => self.size / 2.0,
            // One more or less for every round.
            (false, false) => self.size + 1.0 / self.size,
            (true, false) => self.size - 1.0 / self.size,
        }
        .clamp(Self::LEAST, Self::MOST);
        self.starting &= !queued;
    }
}

/// A request in the making. In front is room for its length and its ID.
struct Request(Vec<u8>);

impl Request {
    fn new(kind: u8) -> Self {
        Self(vec![0, 0, 0, 0, kind, 0, 0, 0, 0])
    }

    fn about(kind: u8, path: &str) -> Self {
        Self::new(kind).text(path.as_bytes())
    }

    fn number(mut self, value: u32) -> Self {
        self.0.extend(value.to_be_bytes());
        self
    }

    fn long(mut self, value: u64) -> Self {
        self.0.extend(value.to_be_bytes());
        self
    }

    fn text(self, value: &[u8]) -> Self {
        let mut request = self.number(value.len() as u32);
        request.0.extend_from_slice(value);
        request
    }

    fn attributes(self, attributes: &Attributes) -> Self {
        let Attributes {
            size,
            owner,
            permissions,
            times,
        } = attributes;
        let flags = u32::from(size.is_some())
            | (u32::from(owner.is_some()) << 1)
            | (u32::from(permissions.is_some()) << 2)
            | (u32::from(times.is_some()) << 3);
        let mut request = self.number(flags);
        if let Some(size) = size {
            request = request.long(*size);
        }
        if let Some((user, group)) = owner {
            request = request.number(*user).number(*group);
        }
        if let Some(permissions) = permissions {
            request = request.number(*permissions);
        }
        if let Some((read, changed)) = times {
            request = request.number(*read).number(*changed);
        }
        request
    }

    fn finish(self, id: u32) -> Vec<u8> {
        let mut packet = self.0;
        let length = packet.len() as u32 - 4;
        packet[..4].copy_from_slice(&length.to_be_bytes());
        packet[5..9].copy_from_slice(&id.to_be_bytes());
        packet
    }
}

/// An answer, read from front to back.
#[derive(Debug)]
struct Answer {
    kind: u8,
    rest: Bytes,
}

impl Answer {
    fn bytes(&mut self, length: usize) -> Outcome<Bytes> {
        if length > self.rest.len() {
            return Err(Trouble::Nonsense);
        }
        Ok(self.rest.split_to(length))
    }

    fn number(&mut self) -> Outcome<u32> {
        let bytes = self.bytes(4)?;
        Ok(bytes
            .iter()
            .fold(0, |value, byte| value << 8 | u32::from(*byte)))
    }

    fn long(&mut self) -> Outcome<u64> {
        let (high, low) = (self.number()?, self.number()?);
        Ok(u64::from(high) << 32 | u64::from(low))
    }

    fn text(&mut self, most: usize) -> Outcome<Bytes> {
        let length = self.number()? as usize;
        if length > most {
            return Err(Trouble::Nonsense);
        }
        self.bytes(length)
    }

    fn attributes(&mut self) -> Outcome<Attributes> {
        let flags = self.number()?;
        let has = |bit: u32| flags & (1 << bit) != 0;
        let attributes = Attributes {
            size: has(0).then(|| self.long()).transpose()?,
            owner: has(1)
                .then(|| Ok((self.number()?, self.number()?)))
                .transpose()?,
            permissions: has(2).then(|| self.number()).transpose()?,
            times: has(3)
                .then(|| Ok((self.number()?, self.number()?)))
                .transpose()?,
        };
        if has(31) {
            for _ in 0..self.number()? {
                self.text(MAX_PACKET)?;
                self.text(MAX_PACKET)?;
            }
        }
        Ok(attributes)
    }

    /// This kind of answer, or what the server says instead.
    fn expect(self, kind: u8) -> Outcome<Self> {
        if self.kind == kind {
            return Ok(self);
        }
        self.done()?;
        // It is done, but we asked for something.
        Err(Trouble::Nonsense)
    }

    fn handle(self) -> Outcome<Handle> {
        Ok(Handle(self.expect(HANDLE)?.text(MAX_HANDLE)?))
    }

    fn done(mut self) -> Outcome<()> {
        if self.kind != STATUS {
            return Err(Trouble::Nonsense);
        }
        match self.number()? {
            0 => Ok(()),
            1 => Err(Trouble::End),
            2 => Err(Trouble::Missing),
            3 => Err(Trouble::Denied),
            _ => Err(Trouble::Failed),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::time::Duration;

    /// The host's side of a connection, played by a test.
    struct Host(tokio::io::DuplexStream);

    impl Host {
        /// The kind and the ID of the next request, and what it asks.
        async fn hear(&mut self) -> (u8, u32, Answer) {
            let packet = read_packet(&mut self.0).await.unwrap();
            let mut request = Answer {
                kind: packet[0],
                rest: Bytes::from(packet).slice(1..),
            };
            let id = request.number().unwrap();
            (request.kind, id, request)
        }

        async fn say(&mut self, id: u32, answer: Request) {
            self.0.write_all(&answer.finish(id)).await.unwrap();
        }

        async fn status(&mut self, id: u32, code: u32) {
            let status = Request::new(STATUS).number(code);
            self.say(id, status.text(b"any words").text(b"en")).await;
        }
    }

    fn connected() -> (Sftp, Host) {
        connected_to(true)
    }

    fn connected_to(replaces: bool) -> (Sftp, Host) {
        let (ours, theirs) = tokio::io::duplex(4 << 20);
        let (input, output) = tokio::io::split(ours);
        (Sftp::start(input, output, replaces, ()), Host(theirs))
    }

    pub(in crate::web) fn file() -> Handle {
        Handle(Bytes::from_static(b"\0file"))
    }

    /// What a pretend host is asked, for tests that look at more than the protocol.
    #[derive(Debug)]
    pub(in crate::web) enum Asked {
        Stat,
        LinkStat,
        RealPath(String),
        Read { most: u32 },
        Other,
    }

    pub(in crate::web) enum Said {
        About(Attributes),
        Path(&'static str),
        Data(Vec<u8>),
        Status(u32),
    }

    pub(in crate::web) fn pretend(answer: impl Fn(Asked) -> Said + Send + 'static) -> Sftp {
        let (sftp, mut host) = connected();
        tokio::spawn(async move {
            while let Ok(packet) = read_packet(&mut host.0).await {
                let mut request = Answer {
                    kind: packet[0],
                    rest: Bytes::from(packet).slice(1..),
                };
                let id = request.number().unwrap();
                let subject = request.text(MAX_PATH).unwrap_or_default();
                let path = String::from_utf8_lossy(&subject).into_owned();
                let asked = match request.kind {
                    STAT => Asked::Stat,
                    LSTAT => Asked::LinkStat,
                    REALPATH => Asked::RealPath(path),
                    READ => {
                        request.long().unwrap();
                        let most = request.number().unwrap();
                        Asked::Read { most }
                    }
                    _ => Asked::Other,
                };
                match answer(asked) {
                    Said::About(about) => host.say(id, Request::new(ATTRS).attributes(&about)),
                    Said::Path(path) => {
                        host.say(id, list(&[(path.as_bytes(), Attributes::default())]))
                    }
                    Said::Data(data) => host.say(id, Request::new(DATA).text(&data)),
                    Said::Status(code) => {
                        host.say(id, Request::new(STATUS).number(code).text(b"").text(b""))
                    }
                }
                .await;
            }
        });
        sftp
    }

    fn list(entries: &[(&[u8], Attributes)]) -> Request {
        let list = Request::new(NAME).number(entries.len() as u32);
        entries.iter().fold(list, |list, (name, attributes)| {
            list.text(name)
                .text(b"-rw-r--r-- 1 john")
                .attributes(attributes)
        })
    }

    #[tokio::test]
    async fn the_server_is_found_behind_what_its_shell_prints() {
        let greet = async |text: &[u8]| {
            let (mut ours, mut theirs) = tokio::io::duplex(1 << 20);
            theirs.write_all(text).await.unwrap();
            let mut hello_sent = [0; 9];
            let (greeting, _) = tokio::join!(
                async {
                    let (mut input, mut output) = tokio::io::split(&mut ours);
                    hello(&mut input, &mut output).await
                },
                async {
                    theirs.read_exact(&mut hello_sent).await.unwrap();
                    drop(theirs);
                }
            );
            assert_eq!(hello_sent, [0, 0, 0, 5, INIT, 0, 0, 0, 3]);
            greeting.ok()
        };
        let plain = b"\0\0\0\x05\x02\0\0\0\x03";
        let mut able = Request(vec![0, 0, 0, 0, VERSION, 0, 0, 0, 3])
            .text(b"copy-data")
            .text(b"1")
            .text(POSIX_RENAME)
            .text(b"1")
            .0;
        able[3] = able.len() as u8 - 4;
        assert_eq!(greet(plain).await, Some(false));
        assert_eq!(greet(&able).await, Some(true));
        let motd = [&b"Welcome!\r\n\0\0\x1b[1mDisk 80% full\n"[..], &able].concat();
        assert_eq!(greet(&motd).await, Some(true));
        // Half an extension is none.
        assert_eq!(greet(b"\0\0\0\x07\x02\0\0\0\x03\0\0").await, Some(false));

        assert_eq!(greet(b"").await, None);
        assert_eq!(greet(b"/usr/lib/sftp-server: not found\n").await, None);
        assert_eq!(greet(&plain[..8]).await, None);
        assert_eq!(greet(b"\0\0\0\x04\x02\0\0\0\x03").await, None);
        let endless = [&vec![b'y'; MAX_GREETING][..], plain].concat();
        assert_eq!(greet(&endless).await, None);
    }

    #[tokio::test]
    async fn requests_have_the_form_of_the_protocol() {
        let (sftp, mut host) = connected();
        let ask = async {
            sftp.create("/tmp/ü", Some(0o600)).await.unwrap();
            sftp.write(&file(), 1 << 40, Bytes::from_static(b"data"))
                .await
                .unwrap();
            sftp.replace("/a", "/b", "/spare").await.unwrap();
            let owner = Attributes {
                owner: Some((1000, 33)),
                times: Some((1, 2)),
                ..Attributes::default()
            };
            sftp.change(&file(), &owner).await.unwrap();
        };
        let answer = async {
            let (kind, id, mut open) = host.hear().await;
            assert_eq!((kind, id), (OPEN, 1));
            assert_eq!(&open.text(MAX_PATH).unwrap()[..], "/tmp/ü".as_bytes());
            assert_eq!(open.number().unwrap(), 0x2a);
            assert_eq!(&open.rest[..], [0, 0, 0, 4, 0, 0, 1, 0x80]);
            host.say(id, Request::new(HANDLE).text(b"h")).await;

            let (kind, id, mut write) = host.hear().await;
            assert_eq!((kind, id), (WRITE, 2));
            assert_eq!(write.text(MAX_HANDLE).unwrap(), file().0);
            assert_eq!(write.long().unwrap(), 1 << 40);
            assert_eq!(&write.rest[..], b"\0\0\0\x04data");
            host.status(id, 0).await;

            let (kind, id, mut rename) = host.hear().await;
            assert_eq!(kind, EXTENDED);
            assert_eq!(&rename.text(MAX_NAME).unwrap()[..], POSIX_RENAME);
            assert_eq!(&rename.rest[..], b"\0\0\0\x02/a\0\0\0\x02/b");
            host.status(id, 0).await;

            let (kind, id, mut change) = host.hear().await;
            assert_eq!(kind, FSETSTAT);
            change.text(MAX_HANDLE).unwrap();
            let numbers: Vec<u32> = (0..5).map(|_| change.number().unwrap()).collect();
            assert_eq!(numbers, [0x0a, 1000, 33, 1, 2]);
            assert!(change.rest.is_empty());
            host.status(id, 0).await;
        };
        tokio::join!(ask, answer);
    }

    // Time only passes here when everybody waits, so a host that hears nothing for a moment
    // has heard everything.
    #[tokio::test(start_paused = true)]
    async fn a_file_arrives_in_order_whatever_the_order_of_the_answers() {
        let size = CHUNK as u64 * 40 + 77;
        let byte = |at: u64| (at % 251) as u8;
        let (sftp, mut host) = connected();
        let handle = file();
        let read = async {
            let parts: Vec<_> = sftp.contents(&handle, size).collect().await;
            let parts: Vec<Bytes> = parts.into_iter().map(Outcome::unwrap).collect();
            parts.concat()
        };
        let answer = async {
            let (mut sent, mut most_waiting) = (0, 0);
            let mut waiting = Vec::new();
            while sent < size {
                while let Ok((kind, id, mut read)) =
                    timeout(Duration::from_millis(1), host.hear()).await
                {
                    assert_eq!(kind, READ);
                    read.text(MAX_HANDLE).unwrap();
                    waiting.push((id, read.long().unwrap(), read.number().unwrap()));
                }
                most_waiting = most_waiting.max(waiting.len());
                // The last one first, and every third one in pieces.
                let (id, at, most) = waiting.pop().unwrap();
                let length = if id % 3 == 0 { most.div_ceil(2) } else { most };
                let data: Vec<u8> = (at..at + u64::from(length)).map(byte).collect();
                sent += data.len() as u64;
                host.say(id, Request::new(DATA).text(&data)).await;
            }
            assert!(most_waiting > 8, "{most_waiting} at once");
        };
        let (found, ()) = tokio::join!(read, answer);
        assert_eq!(found.len() as u64, size);
        assert!((0..size).zip(&found).all(|(at, found)| byte(at) == *found));
    }

    /// How many are on their way, and how long each takes, once a transfer over such a line
    /// has settled: seconds for the way there and back, and requests per second.
    fn settled(round_trip: f64, per_second: f64) -> (usize, f64) {
        let mut window = Window::new();
        let mut sent = std::collections::VecDeque::new();
        let (mut now, mut free, mut took) = (0.0_f64, 0.0_f64, 0.0);
        for _ in 0..3000 {
            while sent.len() < window.size as usize {
                free = free.max(now + round_trip / 2.0) + 1.0 / per_second;
                sent.push_back((now, free + round_trip / 2.0));
            }
            let (asked, answered) = sent.pop_front().unwrap();
            now = answered;
            took = answered - asked;
            window.answered(Duration::from_secs_f64(took));
        }
        (window.size as usize, took)
    }

    #[test]
    fn a_far_host_gets_much_at_once_and_a_slow_line_no_long_queue() {
        // 300 MB/s next door, and 100 MB/s on the other side of the world.
        for (round_trip, per_second) in [(0.0002, 10_000.0), (0.2, 3000.0)] {
            assert_eq!(settled(round_trip, per_second).0, 64);
        }
        // 3 MB/s and 300 KB/s: always something to do, but no more than a tenth of a second of it.
        for (round_trip, per_second) in [(0.05, 100.0), (0.1, 100.0), (0.03, 10.0)] {
            let (size, took) = settled(round_trip, per_second);
            assert!(
                size as f64 >= round_trip * per_second,
                "{size}: the line stands still"
            );
            let queue = took - round_trip - 1.0 / per_second;
            assert!(queue < 0.11, "{queue} seconds behind {size} others");
        }
        // Slower than that, two are enough to keep it busy.
        assert_eq!(settled(0.05, 1.0).0, 2);
    }

    #[tokio::test]
    async fn a_file_that_got_shorter_is_not_taken_for_whole() {
        let (sftp, mut host) = connected();
        let handle = file();
        let read = async {
            let mut parts = std::pin::pin!(sftp.contents(&handle, 100));
            assert_eq!(parts.next().await, Some(Err(Trouble::End)));
        };
        let answer = async {
            let (_, id, _) = host.hear().await;
            host.say(id, Request::new(DATA).text(&[1; 60])).await;
            let (_, id, mut read) = host.hear().await;
            read.text(MAX_HANDLE).unwrap();
            assert_eq!((read.long(), read.number()), (Ok(60), Ok(40)));
            host.status(id, 1).await;
        };
        tokio::join!(read, answer);
    }

    /// What a request says to one answer of the host.
    async fn after<T>(
        ask: impl AsyncFnOnce(&Sftp) -> Outcome<T>,
        answer: impl FnOnce(u32) -> Vec<u8>,
    ) -> Outcome<T> {
        let (sftp, mut host) = connected();
        let answer = async {
            let (_, id, _) = host.hear().await;
            host.0.write_all(&answer(id)).await.unwrap();
        };
        tokio::join!(ask(&sftp), answer).0
    }

    #[tokio::test]
    async fn a_refusal_says_which_one_it_is() {
        for (code, trouble) in [
            (1, Trouble::End),
            (2, Trouble::Missing),
            (3, Trouble::Denied),
            (4, Trouble::Failed),
            (8, Trouble::Failed),
            (999, Trouble::Failed),
        ] {
            let status = |id| Request::new(STATUS).number(code).finish(id);
            let found = after(async |sftp| sftp.stat("/x").await, status).await;
            assert_eq!(found, Err(trouble));
            let found = after(async |sftp| sftp.remove("/x").await, status).await;
            assert_eq!(found, Err(trouble));
        }
    }

    #[tokio::test]
    async fn answers_that_make_no_sense_are_refused() {
        let real_path = async |sftp: &Sftp| sftp.real_path(".").await;
        let read = async |sftp: &Sftp| sftp.read(&file(), 0, 10).await;
        let open = async |sftp: &Sftp| sftp.open_file("/x").await.map(|handle| handle.0);
        let nothing = Attributes::default();

        let home = |id| list(&[(b"/home/john", nothing.clone())]).finish(id);
        assert_eq!(after(real_path, home).await, Ok("/home/john".to_string()));
        for path in [&b"home"[..], b"", b"/a\0b", b"/\xff", &[b'/'; MAX_PATH + 1]] {
            let answer = |id| list(&[(path, nothing.clone())]).finish(id);
            assert_eq!(after(real_path, answer).await, Err(Trouble::Nonsense));
        }
        let two = |id| list(&[(b"/a", nothing.clone()), (b"/b", nothing.clone())]).finish(id);
        assert_eq!(after(real_path, two).await, Err(Trouble::Nonsense));

        // More than was asked for would end up in the place of the next part.
        let data = |length| move |id| Request::new(DATA).text(&vec![0; length]).finish(id);
        assert_eq!(after(read, data(10)).await.map(|data| data.len()), Ok(10));
        assert_eq!(after(read, data(11)).await, Err(Trouble::Nonsense));
        // Without this a file would never end.
        assert_eq!(after(read, data(0)).await, Err(Trouble::End));

        let handle = |length| move |id| Request::new(HANDLE).text(&vec![7; length]).finish(id);
        assert!(after(open, handle(MAX_HANDLE)).await.is_ok());
        assert_eq!(
            after(open, handle(MAX_HANDLE + 1)).await,
            Err(Trouble::Nonsense)
        );
        // An answer to another question, or "done" without what was asked for.
        assert_eq!(after(open, data(3)).await, Err(Trouble::Nonsense));
        let done = |id| Request::new(STATUS).number(0).finish(id);
        assert_eq!(after(open, done).await, Err(Trouble::Nonsense));
        assert_eq!(after(read, done).await, Err(Trouble::Nonsense));

        // An answer that nobody asked for, and lengths that cannot be.
        let other = |id| Request::new(STATUS).number(0).finish(id + 1);
        assert_eq!(after(read, other).await, Err(Trouble::Nonsense));
        for length in [0, 4, MAX_PACKET as u32 + 1, u32::MAX] {
            let answer = |_| length.to_be_bytes().to_vec();
            assert_eq!(after(read, answer).await, Err(Trouble::Nonsense));
        }
    }

    #[tokio::test]
    async fn an_answer_may_stop_anywhere() {
        let attributes = Attributes {
            size: Some(u64::MAX),
            owner: Some((1000, 100)),
            permissions: Some(0o100644),
            times: Some((1, u32::MAX)),
        };
        let mut whole = list(&[(b"notes.md", attributes.clone())]);
        // The server may add what we don't know.
        let extended = b"\0\0\0\x01\0\0\0\x03acl\0\0\0\x01x";
        whole.0.extend_from_slice(extended);
        let flags = whole.0.len() - extended.len() - 32;
        whole.0[flags] |= 0x80;
        let whole = whole.0;
        let ask = async |sftp: &Sftp| sftp.some_entries(&file()).await;
        let entries = after(ask, |id| Request(whole.clone()).finish(id))
            .await
            .unwrap();
        assert_eq!(&entries[0].name[..], b"notes.md");
        assert_eq!(entries[0].attributes, attributes);
        for end in 9..whole.len() {
            let cut = |id| Request(whole[..end].to_vec()).finish(id);
            assert_eq!(
                after(ask, cut).await.err(),
                Some(Trouble::Nonsense),
                "{end}"
            );
        }
        // A count is only a promise, and costs nothing.
        let many = |id| Request::new(NAME).number(u32::MAX).text(b"a").finish(id);
        assert_eq!(after(ask, many).await.err(), Some(Trouble::Nonsense));
        let long = |id| list(&[(&[b'n'; MAX_NAME + 1], attributes.clone())]).finish(id);
        assert_eq!(after(ask, long).await.err(), Some(Trouble::Nonsense));
    }

    /// A host can send a long answer for every name, ten thousand times.
    #[tokio::test]
    async fn a_name_does_not_keep_the_answer_that_it_came_in() {
        let (sftp, mut host) = connected();
        let folder = file();
        let (entries, ()) = tokio::join!(sftp.some_entries(&folder), async {
            let (_, id, _) = host.hear().await;
            let long = Request::new(NAME).number(1).text(b"notes.md");
            let long = long.text(&[b'x'; 200 * 1024]);
            host.say(id, long.attributes(&Attributes::default())).await;
        });
        let name = entries.unwrap().remove(0).name;
        assert_eq!(name, "notes.md");
        assert!(name.try_into_mut().unwrap().capacity() < 1024);
    }

    #[tokio::test]
    async fn a_folder_has_names_only_and_not_too_many() {
        let nothing = Attributes::default();
        let look = async |answers: &[Request], most| {
            let (sftp, mut host) = connected();
            let folder = file();
            let play = async {
                for at in 0.. {
                    let (kind, id, _) = host.hear().await;
                    assert_eq!(kind, READDIR);
                    match answers.get(at) {
                        Some(answer) => host.say(id, Request(answer.0.clone())).await,
                        None => host.status(id, 1).await,
                    }
                }
            };
            let (entries, more) = tokio::select! {
                found = sftp.entries(&folder, most) => found.unwrap(),
                () = play => unreachable!(),
            };
            let names = entries.iter().map(|entry| entry.name.to_vec());
            (names.collect::<Vec<_>>(), more)
        };
        let names = |names: &[&[u8]]| {
            let entries: Vec<_> = names.iter().map(|name| (*name, nothing.clone())).collect();
            list(&entries)
        };
        let answers = [
            names(&[
                b".",
                b"..",
                b"a",
                b"../../etc/passwd",
                b"a/b",
                b"",
                b"nul\0",
            ]),
            names(&[b"\xff\xfe", b"...", b"-rf"]),
        ];
        let expected: [&[u8]; 4] = [b"a", b"\xff\xfe", b"...", b"-rf"];
        assert_eq!(
            look(&answers, 4).await,
            (expected.map(<[u8]>::to_vec).to_vec(), false)
        );
        assert_eq!(
            look(&answers, 3).await,
            (
                expected[..3].iter().map(|name| name.to_vec()).collect(),
                true
            )
        );
        assert_eq!(look(&[], 3).await, (vec![], false));
        // An empty answer that is no end would be asked for again and again.
        assert_eq!(look(&[names(&[])], 3).await, (vec![], false));
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_host_that_owes_an_answer_can_be_too_late() {
        let (sftp, mut host) = connected();
        let minute = Duration::from_secs(60);
        // Nobody asked anything for an hour.
        tokio::time::sleep(60 * minute).await;
        let slow = async {
            let (first, second) = tokio::join!(sftp.remove("/a"), sftp.remove("/b"));
            assert_eq!((first, second), (Ok(()), Ok(())));
        };
        let answer = async {
            let ((_, first, _), (_, second, _)) = (host.hear().await, host.hear().await);
            // The second one takes long, but something moved in the meantime.
            tokio::time::sleep(minute - Duration::from_secs(1)).await;
            host.status(second, 0).await;
            tokio::time::sleep(minute - Duration::from_secs(1)).await;
            host.status(first, 0).await;
        };
        tokio::join!(slow, answer);

        let asked = Instant::now();
        let handle = file();
        let read = sftp.read(&handle, 0, 1);
        assert_eq!(
            tokio::join!(read, sftp.stat("/")),
            (Err(Trouble::Silent), Err(Trouble::Silent))
        );
        assert!(asked.elapsed() >= minute && asked.elapsed() < minute + Duration::from_secs(2));
        // It stays over, without another minute.
        assert_eq!(sftp.stat("/").await, Err(Trouble::Silent));
        assert!(asked.elapsed() < minute + Duration::from_secs(2));
    }

    #[tokio::test]
    async fn giving_up_on_a_request_leaves_the_connection_as_it_was() {
        let (sftp, mut host) = connected();
        let given_up = timeout(Duration::from_millis(20), sftp.stat("/slow")).await;
        assert!(given_up.is_err());
        let answer = async {
            let (_, id, _) = host.hear().await;
            host.say(id, Request::new(ATTRS).number(0)).await;
            let (kind, id, _) = host.hear().await;
            assert_eq!(kind, REMOVE);
            host.status(id, 0).await;
        };
        assert_eq!(tokio::join!(sftp.remove("/x"), answer).0, Ok(()));
        // And the connection goes when nobody needs it.
        drop(sftp);
        assert!(host.0.read_u8().await.is_err());
    }

    #[tokio::test]
    async fn a_connection_that_breaks_is_not_waited_for() {
        let (sftp, mut host) = connected();
        let end = async {
            host.hear().await;
            drop(host);
        };
        assert_eq!(tokio::join!(sftp.stat("/"), end).0, Err(Trouble::Lost));
        assert_eq!(sftp.stat("/").await, Err(Trouble::Lost));
    }

    #[tokio::test]
    async fn a_server_that_needs_two_steps_never_loses_the_old_file() {
        for works in [true, false] {
            let (sftp, mut host) = connected_to(false);
            let answer = async {
                let mut steps = Vec::new();
                for code in [0, if works { 0 } else { 4 }, 0] {
                    let (kind, id, mut step) = host.hear().await;
                    let from = step.text(MAX_PATH).unwrap();
                    let to = step.text(MAX_PATH).unwrap_or_default();
                    steps.push((
                        kind,
                        [from, to].map(|path| String::from_utf8_lossy(&path).into_owned()),
                    ));
                    host.status(id, code).await;
                }
                steps
            };
            let (result, steps) = tokio::join!(sftp.replace("new", "file", "spare"), answer);
            let step = |kind, from: &str, to: &str| (kind, [from.to_string(), to.to_string()]);
            let last = if works {
                step(REMOVE, "spare", "")
            } else {
                step(RENAME, "spare", "file")
            };
            assert_eq!(
                steps,
                [
                    step(RENAME, "file", "spare"),
                    step(RENAME, "new", "file"),
                    last
                ]
            );
            assert_eq!(result, if works { Ok(()) } else { Err(Trouble::Failed) });
        }
    }
}
