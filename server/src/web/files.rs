//! Files on the host of a running session: look into folders, upload, download. It all goes
//! over the SSH connection of the terminal, so nobody signs in again, and with the rights
//! that the owner has in that terminal anyway.
use super::sftp::{AT_ONCE, Attributes, CHUNK, Handle, Kind, Outcome, Sftp, Trouble};
use super::*;
use axum::body::{Body, BodyDataStream, Bytes, HttpBody};
use axum::http::{HeaderName, HeaderValue, header};
use futures_util::stream::{self, FuturesUnordered};
use std::sync::{MutexGuard, PoisonError};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

const MAX_PATH: usize = 4096;
/// More would only be slow to look at.
const MAX_ENTRIES: usize = 10_000;
const MAX_NEW_NAME: usize = 255;
/// For everything except the contents of files.
const PATIENCE: Duration = Duration::from_secs(30);
/// A link can lead to a disk that is away, and then the host says nothing for a long time.
const LINK_PATIENCE: Duration = Duration::from_secs(5);
/// A transfer may take days, but it may not stand still for this long.
const STALL: Duration = Duration::from_secs(60);
/// A browser reads why an upload was refused when it is done sending. Small files are by then.
const LISTEN_ON: Duration = Duration::from_secs(3);
const TICKET_LIFE: Duration = Duration::from_secs(60);
/// `sshd` allows ten sessions over one connection. The terminal is one of those, and
/// looking into a folder has to go on during the transfers.
const TRANSFERS_AT_ONCE: usize = 5;

/// A download can never run as a page of this server, whatever is in it.
const DOWNLOAD_HEADERS: [(HeaderName, &str); 7] = [
    (header::CONTENT_TYPE, "application/octet-stream"),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; frame-ancestors 'none'; sandbox",
    ),
    (header::CACHE_CONTROL, "private, no-store"),
    (header::REFERRER_POLICY, "no-referrer"),
    (header::ACCEPT_RANGES, "none"),
    (
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    ),
];

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/:id/files", get(look).put(upload))
        .route("/api/sessions/:id/files/folder", post(make_folder))
        .route("/api/sessions/:id/files/download", post(ask_download))
        // Asking about a ticket would use it up.
        .route(
            "/api/files/:ticket",
            get(download).head(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
}

type Result<T, E = Problem> = std::result::Result<T, E>;

/// Why something did not work: a code for the web client and words for the owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Problem {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
}

impl Problem {
    const fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }
}

const NO_SESSION: Problem = Problem::new(
    StatusCode::NOT_FOUND,
    "session",
    "This session has ended, so its files are out of reach.",
);
const NO_SIGN_IN: Problem = Problem::new(
    StatusCode::CONFLICT,
    "sign-in",
    "Nobody has signed in to the host in this terminal yet.",
);
const NO_FOLDER: Problem = Problem::new(
    StatusCode::CONFLICT,
    "folder",
    "Portal does not know in which folder the shell is.",
);
const BAD_PATH: Problem = Problem::new(
    StatusCode::BAD_REQUEST,
    "path",
    "This can't be the path of a file.",
);
const LONG_NAME: Problem = Problem::new(
    StatusCode::BAD_REQUEST,
    "path",
    "This name is too long for a file.",
);
const EXISTS: Problem = Problem::new(
    StatusCode::CONFLICT,
    "exists",
    "Something with this name is there already.",
);
const NOT_A_FILE: Problem = Problem::new(
    StatusCode::CONFLICT,
    "not-a-file",
    "This is not a file that can be downloaded or replaced.",
);
const LINK: Problem = Problem::new(
    StatusCode::CONFLICT,
    "link",
    "This name is a link on the host, and Portal does not replace links. Upload to the folder that it leads to, or use another name.",
);
const NOT_SAVED: Problem = Problem::new(
    StatusCode::INSUFFICIENT_STORAGE,
    "failed",
    "The host could not save the file. Its disk may be full.",
);
const NO_LENGTH: Problem = Problem::new(
    StatusCode::LENGTH_REQUIRED,
    "length",
    "The size of the file is missing.",
);
const HALF_A_FILE: Problem = Problem::new(
    StatusCode::BAD_REQUEST,
    "stopped",
    "The upload stopped halfway, so nothing was saved.",
);
const STOOD_STILL: Problem = Problem::new(
    StatusCode::REQUEST_TIMEOUT,
    "stopped",
    "The upload stood still for a minute, so nothing was saved.",
);
const RESTARTING: Problem = Problem::new(
    StatusCode::SERVICE_UNAVAILABLE,
    "stopped",
    "Portal is restarting. Try again in a moment.",
);
const NO_TICKET: Problem = Problem::new(
    StatusCode::NOT_FOUND,
    "ticket",
    "This download link works once and only for a minute. Click the file again.",
);

impl From<Trouble> for Problem {
    fn from(trouble: Trouble) -> Self {
        let (status, code, message) = match trouble {
            Trouble::Missing => (
                StatusCode::NOT_FOUND,
                "missing",
                "There is no such file or folder on the host.",
            ),
            Trouble::Denied => (
                StatusCode::FORBIDDEN,
                "denied",
                "You have no permission for this on the host.",
            ),
            Trouble::Failed | Trouble::End => (
                StatusCode::BAD_GATEWAY,
                "failed",
                "The host could not do this, and does not say why.",
            ),
            Trouble::NoSftp => (
                StatusCode::BAD_GATEWAY,
                "no-sftp",
                "This host has no SFTP server, and Portal needs one for files.",
            ),
            Trouble::Crowded => (
                StatusCode::BAD_GATEWAY,
                "crowded",
                "This host allows no more sessions over one connection. MaxSessions in its sshd_config sets how many.",
            ),
            Trouble::Lost => (
                StatusCode::BAD_GATEWAY,
                "lost",
                "The connection to the host is gone.",
            ),
            Trouble::Silent => (
                StatusCode::GATEWAY_TIMEOUT,
                "silent",
                "The host does not answer.",
            ),
            Trouble::Nonsense => (
                StatusCode::BAD_GATEWAY,
                "nonsense",
                "The SFTP server of this host gives answers that make no sense.",
            ),
        };
        Self::new(status, code, message)
    }
}

impl From<Problem> for Response {
    fn from(problem: Problem) -> Self {
        let answer = json!({"error": problem.message, "code": problem.code});
        (problem.status, Json(answer)).into_response()
    }
}

/// The host of a running session and a way to its files.
async fn reach(state: &AppState, session_id: Uuid) -> Result<(HostConnection, Sftp)> {
    let host = match HostConnection::of_session(&state.state_dir, session_id) {
        Ok(Some(host)) => host,
        Ok(None) => return Err(NO_SESSION),
        Err(error) => {
            eprintln!("Portal could not read session {session_id}: {error:#}");
            return Err(NO_SESSION);
        }
    };
    // Not a moment of patience: the owner is told to sign in first.
    if host.signed_in(Duration::ZERO).await.is_err() {
        return Err(NO_SIGN_IN);
    }
    let sftp = Sftp::connect(&host).await?;
    Ok((host, sftp))
}

async fn patiently<T>(work: impl Future<Output = Result<T>>) -> Result<T> {
    timeout(PATIENCE, work)
        .await
        .unwrap_or_else(|_| Err(Trouble::Silent.into()))
}

/// Where the shell is, when its session tells, or else where the browser thinks that it is.
/// Both come from what a program printed, so this is only a place to start looking.
fn shell_folder(state: &AppState, session_id: Uuid, guess: Option<String>) -> Option<String> {
    let folder = state.activity.folder(session_id).or(guess)?;
    folder.starts_with(['/', '~']).then_some(folder)
}

/// The whole path for one that a person or a program wrote. An empty one is the folder of
/// the shell, or else the home folder. `~` is always the home folder.
async fn whole_path(sftp: &Sftp, path: &str, shell: Option<String>) -> Result<String> {
    let path = match (path, shell) {
        ("", shell) => shell.unwrap_or_else(|| "~".to_string()),
        (path, _) if path.starts_with('/') || path == "~" || path.starts_with("~/") => {
            path.to_string()
        }
        (_, None) => return Err(NO_FOLDER),
        (path, Some(shell)) => join(&shell, path),
    };
    if path.len() > MAX_PATH || path.contains('\0') {
        return Err(BAD_PATH);
    }
    Ok(match path.strip_prefix('~') {
        Some(rest) => tidy(&format!("{}/{rest}", sftp.real_path(".").await?)),
        None => tidy(&path),
    })
}

/// Without "." and "..", by the text alone: the way up from a link is the way it came.
fn tidy(path: &str) -> String {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

fn join(folder: &str, name: &str) -> String {
    format!("{}/{name}", folder.trim_end_matches('/'))
}

/// The folder around a tidy path and the name in it. The root has neither.
fn split(path: &str) -> Option<(&str, &str)> {
    let (folder, name) = path.rsplit_once('/')?;
    let folder = if folder.is_empty() { "/" } else { folder };
    (!name.is_empty()).then_some((folder, name))
}

/// A path that a new file or folder can get.
fn new_place(path: &str) -> Result<(&str, &str)> {
    let (folder, name) = split(path).ok_or(BAD_PATH)?;
    if name.len() > MAX_NEW_NAME {
        return Err(LONG_NAME);
    }
    Ok((folder, name))
}

/// One file or folder, as the web client gets it.
#[derive(Debug, PartialEq, Eq, Serialize)]
struct Item {
    name: String,
    kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<DateTime<Utc>>,
    /// A link that leads to a folder.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    folder: bool,
}

impl Item {
    fn new(name: &[u8], attributes: &Attributes) -> Self {
        let (name, kind) = match std::str::from_utf8(name) {
            Ok(name) => (name.to_string(), attributes.kind()),
            // Nobody can ask for it, because paths are UTF-8 here. It is shown all the same.
            Err(_) => (String::from_utf8_lossy(name).into_owned(), Kind::Other),
        };
        let mut item = Self {
            name,
            kind,
            size: None,
            modified: None,
            folder: false,
        };
        // Of a link they only say how long the path in it is, and when it was made.
        if kind != Kind::Link {
            item.describe(attributes);
        }
        item
    }

    fn describe(&mut self, attributes: &Attributes) {
        let changed = attributes.times.map(|(_, changed)| i64::from(changed));
        self.modified = changed.and_then(|changed| DateTime::from_timestamp(changed, 0));
        self.folder = self.kind == Kind::Link && attributes.kind() == Kind::Folder;
        self.size = attributes.size.filter(|_| attributes.kind() == Kind::File);
    }
}

#[derive(Debug, Serialize)]
struct Look {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    home: String,
    #[serde(flatten)]
    found: Found,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum Found {
    Folder { entries: Vec<Item>, truncated: bool },
    File { file: Item },
}

#[derive(Debug, Deserialize)]
struct LookQuery {
    #[serde(default)]
    path: String,
    /// Where the browser thinks that the shell is. Many shells only say it in the title of
    /// the window.
    shell: Option<String>,
}

async fn look(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Query(query): Query<LookQuery>,
) -> Result<Response, Response> {
    authenticated_user(&state, &headers)?;
    let look = patiently(async {
        let (_, sftp) = reach(&state, session_id).await?;
        let shell = shell_folder(&state, session_id, query.shell);
        let path = whole_path(&sftp, &query.path, shell).await?;
        match look_at(&sftp, path).await {
            // The folder can be gone since the shell went there.
            Err(problem) if query.path.is_empty() && problem == Trouble::Missing.into() => {
                look_at(&sftp, whole_path(&sftp, "~", None).await?).await
            }
            look => look,
        }
    });
    Ok(browser::private(Json(look.await?)))
}

async fn look_at(sftp: &Sftp, path: String) -> Result<Look> {
    // All at once, because the host can be far away.
    let (home, about, folder) = tokio::join!(
        sftp.real_path("."),
        sftp.stat(&path),
        sftp.open_folder(&path)
    );
    let about = about?;
    let found = if about.kind() == Kind::Folder {
        let (entries, truncated) = sftp.entries(&folder?, MAX_ENTRIES).await?;
        let mut entries: Vec<_> = entries
            .iter()
            .map(|entry| Item::new(&entry.name, &entry.attributes))
            .collect();
        follow_links(sftp, &path, &mut entries).await;
        Found::Folder { entries, truncated }
    } else {
        let (_, name) = split(&path).ok_or(BAD_PATH)?;
        let file = Item::new(name.as_bytes(), &about);
        Found::File { file }
    };
    Ok(Look {
        parent: split(&path).map(|(folder, _)| folder.to_string()),
        home: home?,
        path,
        found,
    })
}

/// Say of every link what it leads to. One that leads nowhere stays without a size and a date.
async fn follow_links(sftp: &Sftp, folder: &str, items: &mut [Item]) {
    let links: Vec<_> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.kind == Kind::Link)
        .map(|(at, item)| (at, join(folder, &item.name)))
        .collect();
    let mut targets = stream::iter(links)
        .map(|(at, link)| async move { (at, sftp.stat(&link).await) })
        .buffer_unordered(AT_ONCE);
    let follow = async {
        while let Some((at, target)) = targets.next().await {
            if let Ok(target) = target {
                items[at].describe(&target);
            }
        }
    };
    let _ = timeout(LINK_PATIENCE, follow).await;
}

#[derive(Debug, Deserialize)]
struct PathRequest {
    path: String,
}

async fn make_folder(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Json(request): Json<PathRequest>,
) -> Result<Response, Response> {
    let login = authenticated_login(&state, &headers)?;
    let made = patiently(async {
        let (host, sftp) = reach(&state, session_id).await?;
        let shell = shell_folder(&state, session_id, None);
        let path = whole_path(&sftp, &request.path, shell).await?;
        new_place(&path)?;
        match sftp.make_folder(&path).await {
            Ok(()) => Ok((host, path)),
            // The protocol has no word for this.
            Err(Trouble::Failed) if sftp.link_stat(&path).await.is_ok() => Err(EXISTS),
            Err(trouble) => Err(trouble.into()),
        }
    });
    let (host, path) = made.await?;
    let detail = about(session_id, &host, &path);
    audit(&state, "folder_create", &login.user_id, detail);
    Ok(browser::private(Json(json!({"path": path}))))
}

/// What the audit log keeps of an event: never what is in a file.
fn about(session_id: Uuid, host: &HostConnection, path: &str) -> Value {
    json!({
        "session_id": session_id,
        "target": format!("{}@{}:{}", host.target_user, host.target_host, host.target_port),
        "path": path,
    })
}

// Uploads

#[derive(Debug, Deserialize)]
struct UploadQuery {
    path: String,
    #[serde(default)]
    replace: bool,
}

#[derive(Debug, Serialize)]
struct Uploaded {
    path: String,
    size: u64,
}

async fn upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Query(query): Query<UploadQuery>,
    body: Body,
) -> Result<Response, Response> {
    let login = authenticated_login(&state, &headers)?;
    // A body that breaks off can look like one that is complete. Its length tells.
    let size = body.size_hint().exact().ok_or(NO_LENGTH)?;
    // This handler stops wherever it is when the browser goes away. The task still cleans up.
    let receiving = tokio::spawn(receive(
        state.clone(),
        login,
        session_id,
        query,
        size,
        body.into_data_stream(),
    ));
    match receiving.await {
        Ok(Ok(uploaded)) => Ok(browser::private(Json(uploaded))),
        Ok(Err(problem)) => {
            // When its login ended in the meantime, that is what the browser has to hear.
            authenticated_user(&state, &headers)?;
            Err(problem.into())
        }
        Err(error) => Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, error.into())),
    }
}

/// A file on the host that is not complete yet, under a name that nobody looks at.
struct Unfinished {
    sftp: Arc<Sftp>,
    path: String,
    file: Option<Handle>,
}

impl Unfinished {
    async fn remove(self) {
        // Windows removes no file that is open.
        if let Some(file) = &self.file {
            let _ = self.sftp.close(file).await;
        }
        let _ = self.sftp.remove(&self.path).await;
    }
}

async fn receive(
    state: AppState,
    login: Login,
    session_id: Uuid,
    query: UploadQuery,
    size: u64,
    mut body: BodyDataStream,
) -> Result<Uploaded> {
    let mut unfinished = None;
    let result = tokio::select! {
        biased;
        () = login.ended(&state) => Err(HALF_A_FILE),
        () = stopping(&state) => Err(RESTARTING),
        result = store(&state, &login, session_id, &query, size, &mut body, &mut unfinished) => result,
    };
    if result.is_err() {
        if let Some(unfinished) = unfinished {
            let _ = timeout(PATIENCE, unfinished.remove()).await;
        }
        let rest = async { while let Some(Ok(_)) = body.next().await {} };
        let _ = timeout(LISTEN_ON, rest).await;
    }
    result
}

/// Returns when the server stops. A transfer has a moment to clean up then.
async fn stopping(state: &AppState) {
    while !state.stopping.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn store(
    state: &AppState,
    login: &Login,
    session_id: Uuid,
    query: &UploadQuery,
    size: u64,
    body: &mut BodyDataStream,
    unfinished: &mut Option<Unfinished>,
) -> Result<Uploaded> {
    let _place = state.downloads.place(session_id).await;
    let (host, sftp) = reach(state, session_id).await?;
    let sftp = Arc::new(sftp);
    let shell = shell_folder(state, session_id, None);
    let path = whole_path(&sftp, &query.path, shell).await?;
    let place = Place::find(&sftp, &path, query.replace).await?;
    let hidden = unfinished.insert(Unfinished {
        path: place.beside("upload")?,
        sftp: sftp.clone(),
        file: None,
    });
    write_file(hidden, &place, size, body).await?;
    place.fill(&sftp, &hidden.path).await?;
    *unfinished = None;

    let mut detail = about(session_id, &host, &place.path);
    detail["size"] = size.into();
    detail["replaced"] = place.old.is_some().into();
    audit(state, "file_upload", &login.user_id, detail);
    Ok(Uploaded { path, size })
}

/// Where an upload goes.
#[derive(Debug, PartialEq, Eq)]
struct Place {
    path: String,
    /// The file that is there now, and that makes room.
    old: Option<Attributes>,
}

impl Place {
    async fn find(sftp: &Sftp, path: &str, replace: bool) -> Result<Self> {
        new_place(path)?;
        let old = match sftp.link_stat(path).await {
            Err(Trouble::Missing) => None,
            about => Some(about?),
        };
        match old.as_ref().map(Attributes::kind) {
            Some(_) if !replace => return Err(EXISTS),
            // Never to where a link leads. In a folder like /tmp somebody else can have made it,
            // and turn it to any file of the owner between two looks at it.
            Some(Kind::Link) => return Err(LINK),
            None | Some(Kind::File) => {}
            Some(_) => return Err(NOT_A_FILE),
        }
        let path = path.to_string();
        Ok(Self { path, old })
    }

    /// A free name in the same folder that no list shows.
    fn beside(&self, what: &str) -> Result<String> {
        let (folder, _) = split(&self.path).ok_or(BAD_PATH)?;
        let name = format!(".portal-{what}-{}", Uuid::new_v4().simple());
        Ok(join(folder, &name))
    }

    /// Give the complete file its name.
    async fn fill(&self, sftp: &Sftp, hidden: &str) -> Result<()> {
        if self.old.is_some() {
            let spare = self.beside("replaced")?;
            return Ok(sftp.replace(hidden, &self.path, &spare).await?);
        }
        match sftp.rename(hidden, &self.path).await {
            // Somebody was faster.
            Err(Trouble::Failed) if sftp.link_stat(&self.path).await.is_ok() => Err(EXISTS),
            result => Ok(result?),
        }
    }
}

async fn write_file(
    hidden: &mut Unfinished,
    place: &Place,
    size: u64,
    body: &mut BodyDataStream,
) -> Result<()> {
    let sftp = &hidden.sftp;
    // While it is being written it is for its owner only, when it takes the place of another
    // file. That one tells afterwards who else may read it.
    let old = place.old.as_ref();
    let private = old.and_then(|old| Some(old.permissions? & 0o700));
    let created = sftp.create(&hidden.path, private).await;
    let file = hidden.file.insert(created.map_err(saving)?);
    if pour(sftp, file, body).await? != size {
        return Err(HALF_A_FILE);
    }
    if let Some(old) = old {
        let keep = |owner, permissions| Attributes {
            owner,
            permissions,
            ..Attributes::default()
        };
        // Only root can give a file to somebody else, and others only to their own groups.
        let _ = sftp.change(file, &keep(old.owner, None)).await;
        let new = sftp.file_stat(file).await.unwrap_or_default();
        let _ = sftp.change(file, &keep(None, rights(old, &new))).await;
    }
    // Some servers only say here that not everything was written.
    sftp.close(file).await.map_err(saving)
}

/// What others may do with a new file that takes the place of `old`: never more than before.
/// Bits that lend the rights of the owner were for the old contents. The rights of a group
/// were for that group, and the new file can be in another one.
fn rights(old: &Attributes, new: &Attributes) -> Option<u32> {
    let group = |file: &Attributes| file.owner.map(|(_, group)| group);
    let others = if group(old) == group(new) {
        0o777
    } else {
        0o707
    };
    Some(old.permissions? & others)
}

/// The protocol has no word for a full disk.
fn saving(trouble: Trouble) -> Problem {
    match trouble {
        Trouble::Failed => NOT_SAVED,
        trouble => trouble.into(),
    }
}

/// Write a body to a file with several writes on their way. Returns how much it was.
async fn pour(sftp: &Sftp, file: &Handle, body: &mut BodyDataStream) -> Result<u64> {
    let mut writes = FuturesUnordered::new();
    // What arrived and is not on its way to the host yet.
    let mut rest = Bytes::new();
    let mut written = 0;
    let mut more = true;
    while more || !rest.is_empty() || !writes.is_empty() {
        while writes.len() < sftp.room() && (rest.len() >= CHUNK || !more && !rest.is_empty()) {
            let chunk = rest.split_to(rest.len().min(CHUNK));
            let at = written;
            written += chunk.len() as u64;
            writes.push(sftp.write(file, at, chunk));
        }
        tokio::select! {
            part = timeout(STALL, body.next()), if more && rest.len() < CHUNK => match part {
                Ok(Some(Ok(part))) if rest.is_empty() => rest = part,
                Ok(Some(Ok(part))) => rest = [rest, part].concat().into(),
                Ok(Some(Err(_))) => return Err(HALF_A_FILE),
                Ok(None) => more = false,
                Err(_) => return Err(STOOD_STILL),
            },
            Some(done) = writes.next(), if !writes.is_empty() => {
                done.map_err(saving)?;
            }
        }
    }
    Ok(written)
}

// Downloads

/// Downloads that were asked for. A link cannot send the session key, so each
/// download starts with a request that can, and gets an address that works once.
#[derive(Default)]
pub(super) struct Tickets {
    orders: Mutex<HashMap<String, Order>>,
    /// Room for the transfers of each session, in both directions.
    places: Mutex<HashMap<Uuid, Arc<Semaphore>>>,
}

/// One file for one browser.
struct Order {
    login: Login,
    session_id: Uuid,
    path: String,
    until: Instant,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Tickets {
    fn give(&self, login: Login, session_id: Uuid, path: String) -> String {
        let ticket = random_token();
        let now = Instant::now();
        let order = Order {
            login,
            session_id,
            path,
            until: now + TICKET_LIFE,
        };
        let mut orders = locked(&self.orders);
        orders.retain(|_, order| order.until > now);
        orders.insert(token_hash(&ticket), order);
        ticket
    }

    /// A ticket is worth nothing without the cookie of the login that it was made for. One
    /// that turns up with another cookie is no secret any more, so it is gone after that too.
    fn take(&self, ticket: &str, login: &str) -> Option<Order> {
        let order = locked(&self.orders).remove(&token_hash(ticket))?;
        (order.login.token_hash == login && order.until > Instant::now()).then_some(order)
    }

    /// Wait for room for one more transfer.
    async fn place(&self, session_id: Uuid) -> OwnedSemaphorePermit {
        let places = {
            let mut all = locked(&self.places);
            all.retain(|_, places| Arc::strong_count(places) > 1);
            all.entry(session_id)
                .or_insert_with(|| Arc::new(Semaphore::new(TRANSFERS_AT_ONCE)))
                .clone()
        };
        places
            .acquire_owned()
            .await
            .expect("nobody closes this semaphore")
    }
}

async fn ask_download(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(session_id): AxumPath<Uuid>,
    Json(request): Json<PathRequest>,
) -> Result<Response, Response> {
    let login = authenticated_login(&state, &headers)?;
    let found = patiently(async {
        let (_, sftp) = reach(&state, session_id).await?;
        let shell = shell_folder(&state, session_id, None);
        let path = whole_path(&sftp, &request.path, shell).await?;
        let about = sftp.stat(&path).await?;
        // Opening a pipe would wait for somebody who writes to it.
        if about.kind() != Kind::File {
            return Err(NOT_A_FILE);
        }
        Ok((path, about.size))
    });
    let (path, size) = found.await?;
    let name = split(&path).map(|(_, name)| name.to_string());
    let ticket = state.downloads.give(login, session_id, path);
    let answer = json!({"url": format!("/api/files/{ticket}"), "name": name, "size": size});
    Ok(browser::private(Json(answer)))
}

async fn download(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(ticket): AxumPath<String>,
) -> Result<Response, Response> {
    let login = browser::linked_from_page(&state, &headers)?;
    let order = state.downloads.take(&ticket, &login).ok_or(NO_TICKET)?;
    if !order.login.is_open(&state) {
        return Err(browser::signed_out());
    }
    // It can wait for others for a long time, and nobody touches a phone meanwhile.
    let opened = tokio::select! {
        biased;
        () = order.login.ended(&state) => return Err(browser::signed_out()),
        opened = open(&state, &order) => opened?,
    };
    let size = opened.size;
    let (_, name) = split(&order.path).ok_or(BAD_PATH)?;
    let name = attachment(name);

    let mut detail = about(order.session_id, &opened.host, &order.path);
    detail["size"] = size.into();
    audit(&state, "file_download", &order.login.user_id, detail);

    // The task goes on when the browser takes nothing, so it can notice that.
    let (parts, contents) = mpsc::channel(4);
    tokio::spawn(async move {
        tokio::select! {
            biased;
            () = order.login.ended(&state) => {}
            () = stopping(&state) => {}
            () = parts.closed() => {}
            _ = send(&opened, &parts) => {}
        }
    });
    let mut response = Body::from_stream(whole(contents)).into_response();
    let headers = response.headers_mut();
    for (name, value) in DOWNLOAD_HEADERS {
        headers.insert(name, HeaderValue::from_static(value));
    }
    headers.insert(header::CONTENT_DISPOSITION, name);
    if size > 0 {
        headers.insert(header::CONTENT_LENGTH, size.into());
    }
    Ok(response)
}

struct Opened {
    _place: OwnedSemaphorePermit,
    host: HostConnection,
    sftp: Sftp,
    file: Handle,
    /// 0 when the host does not say it.
    size: u64,
}

async fn open(state: &AppState, order: &Order) -> Result<Opened> {
    let place = state.downloads.place(order.session_id).await;
    let (host, sftp) = reach(state, order.session_id).await?;
    let file = sftp.open_file(&order.path).await?;
    let about = sftp.file_stat(&file).await?;
    if about.kind() != Kind::File {
        return Err(NOT_A_FILE);
    }
    Ok(Opened {
        _place: place,
        host,
        sftp,
        file,
        size: about.size.unwrap_or_default(),
    })
}

/// Read a file into `parts`, as long as it was when it was opened: a log can grow in the
/// meantime. `None` at the end says that it is complete.
async fn send(opened: &Opened, parts: &mpsc::Sender<Option<Bytes>>) -> Outcome<()> {
    let Opened {
        sftp, file, size, ..
    } = opened;
    let pass = async |part| match timeout(STALL, parts.send(part)).await {
        Ok(Ok(())) => Ok(()),
        // The browser is gone, or it took nothing for a while.
        _ => Err(Trouble::Lost),
    };
    let mut contents = std::pin::pin!(sftp.contents(file, *size));
    while let Some(part) = contents.next().await {
        pass(Some(part?)).await?;
    }
    if *size == 0 {
        // Files that the system makes up, such as those in /proc, say that they are empty.
        let mut at = 0;
        loop {
            match sftp.read(file, at, CHUNK).await {
                Err(Trouble::End) => break,
                part => {
                    let part = part?;
                    at += part.len() as u64;
                    pass(Some(part)).await?;
                }
            }
        }
    }
    pass(None).await
}

/// The parts as a body, which fails when the last one is missing. A browser must not take
/// half a file for a whole one.
fn whole(
    parts: mpsc::Receiver<Option<Bytes>>,
) -> impl futures_util::Stream<Item = io::Result<Bytes>> {
    stream::unfold(parts, |mut parts| async move {
        match parts.recv().await {
            Some(Some(part)) => Some((Ok(part), parts)),
            Some(None) => None,
            None => Some((Err(io::Error::other("the download stopped halfway")), parts)),
        }
    })
}

/// Save it under this name. The second form can hold any name; the first is for programs
/// that don't know the second.
fn attachment(name: &str) -> HeaderValue {
    let plain: String = name
        .chars()
        .map(|char| match char {
            '"' | '\\' | '%' => '_',
            ' '..='~' => char,
            _ => '_',
        })
        .collect();
    let mut encoded = String::new();
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").expect("writing to a string should not fail");
        }
    }
    let value = format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{encoded}");
    HeaderValue::from_str(&value).expect("the name is plain ASCII now")
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::sftp::tests::{Asked, Said, file, pretend};
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn a_folder_that_a_program_made_up_is_only_used_as_one() {
        let folder = |guess: &str| shell_folder(&test_state(), Uuid::nil(), Some(guess.into()));
        assert_eq!(folder("~/src").as_deref(), Some("~/src"));
        assert_eq!(folder("/srv").as_deref(), Some("/srv"));
        assert_eq!(folder("src"), None);
        assert_eq!(folder(""), None);
    }

    fn login(token_hash: &str) -> Login {
        Login {
            user_id: "owner".into(),
            username: "owner".into(),
            token_hash: token_hash.into(),
        }
    }

    #[test]
    fn paths_are_tidied_by_their_text() {
        for (path, tidied) in [
            ("/", "/"),
            ("", "/"),
            ("/var//log/./", "/var/log"),
            ("/var/../../etc", "/etc"),
            ("/a/b/../c d", "/a/c d"),
            ("/...", "/..."),
        ] {
            assert_eq!(tidy(path), tidied, "{path}");
        }
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/etc", "x"), "/etc/x");
        assert_eq!(split("/"), None);
        assert_eq!(split("/etc"), Some(("/", "etc")));
        assert_eq!(split("/etc/x"), Some(("/etc", "x")));
        assert_eq!(new_place(&join("/", &"x".repeat(255))).unwrap().0, "/");
        assert_eq!(new_place(&join("/", &"x".repeat(256))), Err(LONG_NAME));
        assert_eq!(new_place("/"), Err(BAD_PATH));
    }

    #[tokio::test]
    async fn a_path_starts_where_the_person_who_wrote_it_thinks_it_does() {
        let sftp = pretend(|asked| match asked {
            Asked::RealPath(path) if path == "." => Said::Path("/home/john"),
            _ => Said::Status(4),
        });
        for (path, shell, whole) in [
            ("/etc//hosts", None, Ok("/etc/hosts")),
            ("", None, Ok("/home/john")),
            ("", Some("/srv/app"), Ok("/srv/app")),
            ("", Some("~/src"), Ok("/home/john/src")),
            ("~", Some("/srv/app"), Ok("/home/john")),
            ("~/notes.md", Some("/srv/app"), Ok("/home/john/notes.md")),
            ("src/main.rs", Some("/srv/app"), Ok("/srv/app/src/main.rs")),
            ("../x", Some("/srv/app"), Ok("/srv/x")),
            ("~john/x", Some("/srv/app"), Ok("/srv/app/~john/x")),
            ("./x", Some("~"), Ok("/home/john/x")),
            ("src/main.rs", None, Err(NO_FOLDER)),
            ("/a\0b", None, Err(BAD_PATH)),
        ] {
            let found = whole_path(&sftp, path, shell.map(String::from)).await;
            assert_eq!(found.as_deref(), whole.as_deref(), "{path} {shell:?}");
        }
        let long = "/x".repeat(MAX_PATH);
        assert_eq!(whole_path(&sftp, &long, None).await, Err(BAD_PATH));
        let far = whole_path(&sftp, "x", Some(long)).await;
        assert_eq!(far, Err(BAD_PATH));
    }

    #[test]
    fn a_name_that_is_no_text_is_shown_but_leads_nowhere() {
        let about = Attributes {
            size: Some(5),
            permissions: Some(0o100644),
            ..Attributes::default()
        };
        let item = Item::new(b"caf\xe9.txt", &about);
        assert_eq!(item.name, "caf\u{fffd}.txt");
        assert_eq!(item.kind, Kind::Other);
        assert_eq!(Item::new("café.txt".as_bytes(), &about).kind, Kind::File);
    }

    #[test]
    fn any_name_fits_in_the_header_and_none_breaks_out_of_it() {
        let header = |name| attachment(name).to_str().unwrap().to_string();
        assert_eq!(
            header("notes v2.md"),
            "attachment; filename=\"notes v2.md\"; filename*=UTF-8''notes%20v2.md"
        );
        assert_eq!(
            header("a\"; filename=evil.exe\r\nX: y"),
            "attachment; filename=\"a_; filename=evil.exe__X: y\"; \
             filename*=UTF-8''a%22%3B%20filename%3Devil.exe%0D%0AX%3A%20y"
        );
        assert_eq!(
            header("日本.txt"),
            "attachment; filename=\"__.txt\"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_ticket_works_once_for_its_own_login_and_for_a_minute() {
        let tickets = Tickets::default();
        let session = Uuid::new_v4();
        let give = || tickets.give(login("mine"), session, "/x".into());
        let (used, stolen, late) = (give(), give(), give());
        assert_eq!(used.len(), 43);
        assert_eq!(tickets.take(&used, "mine").unwrap().path, "/x");
        assert!(tickets.take(&used, "mine").is_none());
        assert!(tickets.take(&stolen, "theirs").is_none());
        assert!(tickets.take(&stolen, "mine").is_none());
        // Memory holds no ticket that somebody could read there.
        assert!(!locked(&tickets.orders).contains_key(&late));

        tokio::time::advance(MINUTE - Duration::from_secs(1)).await;
        let in_time = give();
        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(tickets.take(&late, "mine").is_none());
        assert!(tickets.take(&in_time, "mine").is_some());
        // Those that nobody fetched go when the next one is made.
        give();
        tokio::time::advance(MINUTE).await;
        give();
        assert_eq!(locked(&tickets.orders).len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn transfers_of_one_session_wait_for_each_other() {
        let tickets = Tickets::default();
        let (busy, other) = (Uuid::new_v4(), Uuid::new_v4());
        let mut places = Vec::new();
        for _ in 0..TRANSFERS_AT_ONCE {
            places.push(tickets.place(busy).await);
        }
        assert!(timeout(MINUTE, tickets.place(busy)).await.is_err());
        drop(tickets.place(other).await);
        places.pop();
        assert!(timeout(MINUTE, tickets.place(busy)).await.is_ok());
        // Sessions without transfers are forgotten.
        drop(places);
        let _place = tickets.place(other).await;
        assert_eq!(locked(&tickets.places).len(), 1);
    }

    /// Something of this user, with this kind and mode.
    fn about(user: u32, permissions: u32) -> Said {
        Said::About(Attributes {
            size: Some(3),
            owner: Some((user, user)),
            permissions: Some(permissions),
            ..Attributes::default()
        })
    }

    #[tokio::test]
    async fn an_upload_never_goes_where_a_link_leads() {
        for (permissions, found) in [
            (0o100600, None),
            (0o120777, Some(LINK)),
            (0o040755, Some(NOT_A_FILE)),
            (0o010644, Some(NOT_A_FILE)),
        ] {
            let sftp = pretend(move |asked| match asked {
                Asked::LinkStat => about(1000, permissions),
                // Where it leads is not even asked: that can be another place a moment later.
                Asked::Stat | Asked::RealPath(_) => panic!("{asked:?}"),
                _ => Said::Status(4),
            });
            let place = Place::find(&sftp, "/tmp/report", true).await;
            assert_eq!(place.err(), found, "{permissions:o}");
            assert_eq!(Place::find(&sftp, "/tmp/report", false).await, Err(EXISTS));
        }
    }

    #[test]
    fn a_new_file_is_never_open_to_more_people_than_the_old_one() {
        let file = |group: Option<u32>, permissions: Option<u32>| Attributes {
            owner: group.map(|group| (1000, group)),
            permissions,
            ..Attributes::default()
        };
        let old = file(Some(50), Some(0o104754));
        assert_eq!(rights(&old, &file(Some(50), None)), Some(0o754));
        // Those of the group were for another group.
        assert_eq!(rights(&old, &file(Some(100), None)), Some(0o704));
        assert_eq!(rights(&old, &file(None, None)), Some(0o704));
        assert_eq!(rights(&file(Some(50), None), &old), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_transfer_may_be_slow_but_not_stand_still() {
        let sftp = pretend(|asked| match asked {
            Asked::Read { most } => Said::Data(vec![b'x'; most as usize]),
            _ => Said::Status(0),
        });
        // A byte every 59 seconds is slow, and that is all.
        let slow = |pause: Duration, last: bool| {
            let bytes = stream::unfold(0, move |at| async move {
                tokio::time::sleep(pause).await;
                (at < 5).then_some((Ok::<_, io::Error>(Bytes::from_static(b"x")), at + 1))
            });
            let silence = stream::once(std::future::pending::<io::Result<Bytes>>());
            let body = if last {
                Body::from_stream(bytes)
            } else {
                Body::from_stream(bytes.chain(silence))
            };
            body.into_data_stream()
        };
        let begun = Instant::now();
        let mut body = slow(MINUTE - Duration::from_secs(1), true);
        assert_eq!(pour(&sftp, &file(), &mut body).await, Ok(5));
        assert!(begun.elapsed() > 5 * MINUTE - Duration::from_secs(10));
        let mut body = slow(Duration::from_secs(1), false);
        assert_eq!(pour(&sftp, &file(), &mut body).await, Err(STOOD_STILL));

        // The same in the other direction, for a browser that stops reading.
        let opened = Opened {
            _place: Tickets::default().place(Uuid::new_v4()).await,
            host: HostConnection {
                target_host: "web-1".into(),
                target_port: 22,
                target_user: "john".into(),
                known_hosts_path: "/known_hosts".into(),
                control_path: "/ctl".into(),
                session_socket: "/socket".into(),
            },
            sftp,
            file: file(),
            size: 20 * CHUNK as u64,
        };
        let (parts, mut contents) = mpsc::channel::<Option<Bytes>>(4);
        let read = async {
            for _ in 0..3 {
                tokio::time::sleep(MINUTE - Duration::from_secs(1)).await;
                assert_eq!(contents.recv().await.unwrap().unwrap().len(), CHUNK);
            }
            Instant::now()
        };
        let (sent, stopped_reading) = tokio::join!(send(&opened, &parts), read);
        assert_eq!(sent, Err(Trouble::Lost));
        assert_eq!(stopped_reading.elapsed().as_secs(), MINUTE.as_secs());

        // What arrived of it is no whole file. Of the next one everything arrives.
        drop(parts);
        let mut half = std::pin::pin!(whole(contents));
        assert!(half.next().await.unwrap().is_ok());
        assert!(half.any(|part| async move { part.is_err() }).await);
        let (parts, contents) = mpsc::channel(4);
        let read = whole(contents)
            .map(|part| part.unwrap().len())
            .collect::<Vec<_>>();
        let (sent, sizes) = tokio::join!(send(&opened, &parts), read);
        assert_eq!((sent, sizes), (Ok(()), vec![CHUNK; 20]));
    }

    #[tokio::test]
    async fn every_door_needs_the_sign_in() {
        let state = test_state();
        let headers = HeaderMap::new;
        let id = || AxumPath(Uuid::new_v4());
        let path = || Json(PathRequest { path: "/".into() });
        let query = LookQuery {
            path: "/".into(),
            shell: None,
        };
        let to = UploadQuery {
            path: "/x".into(),
            replace: true,
        };
        let state = || State(state.clone());
        for answer in [
            look(state(), headers(), id(), Query(query)).await,
            upload(state(), headers(), id(), Query(to), Body::empty()).await,
            make_folder(state(), headers(), id(), path()).await,
            ask_download(state(), headers(), id(), path()).await,
        ] {
            assert_eq!(answer.unwrap_err().status(), StatusCode::UNAUTHORIZED);
        }
        let ticket = AxumPath("ticket".to_string());
        let refused = download(state(), headers(), ticket).await.unwrap_err();
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }
}
