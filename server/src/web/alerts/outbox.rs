//! Alerts that are on their way. They wait here when a push service is slow or when the
//! server is offline, so nothing else ever waits for them.
use super::activity::News;
use super::post::Post;
use super::push::TEXT_BYTES;
use super::*;
use std::collections::HashSet;
use tokio::task::JoinSet;
use tokio::time::Instant;

/// How long to wait after each failure. After the last one an alert is old news.
const TRY_AGAIN_AFTER: [Duration; 4] = [
    Duration::from_secs(20),
    Duration::from_secs(2 * 60),
    Duration::from_secs(10 * 60),
    Duration::from_secs(30 * 60),
];
const LONGEST_WAIT: Duration = Duration::from_secs(60 * 60);
/// Requests at the same time, to different devices.
const AT_ONCE: usize = 4;
/// A terminal has one letter per device at most. This is for many terminals at once.
const MAX_LETTERS: usize = 500;
/// How long a push service keeps an alert for a device that is off.
const KEEP_SECONDS: u32 = 24 * 60 * 60;

/// What happened in one terminal, the most important first.
pub(in crate::web) struct Alert {
    pub(in crate::web) session_id: Uuid,
    pub(in crate::web) news: Vec<News>,
    /// The session has ended, so nobody can go and look at it any more.
    pub(in crate::web) is_last: bool,
}

/// Where the thread that follows the terminals leaves its alerts.
pub(in crate::web) struct Outbox(mpsc::Sender<Alert>);

impl Outbox {
    pub(in crate::web) fn send(&self, alert: Alert) {
        // Full only when nothing has been taken out for a long time. Never wait for that.
        if self.0.try_send(alert).is_err() {
            eprintln!("Portal could not queue an alert");
        }
    }
}

/// An alert for one device.
struct Letter {
    what: What,
    text: String,
    is_last: bool,
    failures: usize,
    due: Instant,
}

/// The device and the session. A newer alert takes the place of an older one.
type Slot = (String, Uuid);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    Sent,
    /// The browser gave its address up.
    Gone,
    Failed {
        why: String,
        /// When the push service wants to be asked again.
        after: Option<Duration>,
    },
}

/// Starts the work, which goes on for as long as the returned outbox exists.
pub(in crate::web) fn start(state: &AppState) -> Outbox {
    let (sender, alerts) = mpsc::channel(256);
    tokio::spawn(deliver(state.clone(), alerts, Post::new));
    Outbox(sender)
}

/// `new_post` is asked every time, so that certificates that are installed later count too.
pub(super) async fn deliver(
    state: AppState,
    mut alerts: mpsc::Receiver<Alert>,
    new_post: impl Fn() -> Result<Post> + Clone + Send + 'static,
) {
    let mut letters: HashMap<Slot, Letter> = HashMap::new();
    let mut underway: JoinSet<(Slot, Letter, Result<Option<Outcome>>)> = JoinSet::new();
    let mut busy: HashSet<String> = HashSet::new();
    loop {
        let is_free = |slot: &Slot| underway.len() < AT_ONCE && !busy.contains(&slot.0);
        let next = letters
            .iter()
            .filter(|(slot, _)| is_free(slot))
            .min_by_key(|(_, letter)| letter.due)
            .map(|(slot, letter)| (slot.clone(), letter.due));
        let is_due = async {
            match &next {
                Some((_, due)) => tokio::time::sleep_until(*due).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            alert = alerts.recv() => {
                let Some(alert) = alert else { return };
                if letters.len() < MAX_LETTERS {
                    address(&state, alert, &mut letters);
                }
            }
            Some(finished) = underway.join_next() => {
                let Ok((slot, letter, outcome)) = finished else {
                    // The task broke, and with it the note of what it was. Start clean.
                    busy.clear();
                    continue;
                };
                busy.remove(&slot.0);
                put_back(&mut letters, slot, letter, outcome);
            }
            () = is_due => {
                let Some((slot, letter)) = next.and_then(|(slot, _)| letters.remove_entry(&slot)) else {
                    continue;
                };
                busy.insert(slot.0.clone());
                let (state, new_post) = (state.clone(), new_post.clone());
                underway.spawn_blocking(move || {
                    let outcome = send_letter(&state, &slot, &letter, new_post);
                    (slot, letter, outcome)
                });
            }
        }
    }
}

/// One letter for every device that wants to hear this.
fn address(state: &AppState, alert: Alert, letters: &mut HashMap<Slot, Letter>) {
    let Alert {
        session_id,
        news,
        is_last,
    } = alert;
    let devices = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))
        .and_then(|db| all_devices(&db));
    let devices = match devices {
        Ok(devices) => devices,
        Err(error) => return eprintln!("Portal cannot find out who gets alerts: {error:#}"),
    };
    for (device_id, events) in devices {
        let first = news.iter().find(|news| events.include(news.what));
        // It got an alert about the most important of them before.
        let Some(news) = first.filter(|news| !news.told) else {
            continue;
        };
        let letter = Letter {
            what: news.what,
            text: news.text.clone(),
            is_last,
            failures: 0,
            due: Instant::now(),
        };
        letters.insert((device_id, session_id), letter);
    }
}

fn all_devices(db: &Connection) -> Result<Vec<(String, Events)>> {
    let devices = db
        .prepare("SELECT id, events FROM alert_devices")?
        .query_map([], |row| {
            let events = serde_json::from_str(&row.get::<_, String>(1)?).unwrap_or_default();
            Ok((row.get(0)?, events))
        })?
        .collect::<Result<_, _>>()?;
    Ok(devices)
}

fn put_back(
    letters: &mut HashMap<Slot, Letter>,
    slot: Slot,
    mut letter: Letter,
    outcome: Result<Option<Outcome>>,
) {
    let (why, after) = match outcome {
        Ok(Some(Outcome::Failed { why, after })) => (why, after),
        Ok(_) => return,
        Err(error) => (format!("{error:#}"), None),
    };
    let Some(wait) = TRY_AGAIN_AFTER.get(letter.failures) else {
        return eprintln!("Portal gave up on an alert: {why}");
    };
    letter.failures += 1;
    letter.due = Instant::now() + after.unwrap_or_default().clamp(*wait, LONGEST_WAIT);
    // Something newer may have come in meanwhile.
    letters.entry(slot).or_insert(letter);
}

/// `None` when it is not worth sending any more. Everything is looked up now, because
/// minutes can have passed: the owner has looked, the browser is locked or signed out.
fn send_letter(
    state: &AppState,
    (device_id, session_id): &Slot,
    letter: &Letter,
    new_post: impl Fn() -> Result<Post>,
) -> Result<Option<Outcome>> {
    let mut waiting = state.activity.waiting();
    if !letter.is_last && !waiting.contains(session_id) {
        return Ok(None);
    }
    waiting.truncate(MAX_WAITING);
    let (device, title) = {
        let db = state
            .db
            .lock()
            .map_err(|_| anyhow!("database lock poisoned"))?;
        let Some(device) = device_of(&db, "id", device_id)? else {
            return Ok(None);
        };
        let title = (!is_locked(&db, &device))
            .then(|| terminal_name(&db, &state.state_dir, &device.user_id, *session_id));
        (device, title)
    };
    let message = compose(title, &letter.text, *session_id, &waiting);
    let is_urgent = letter.what != What::Bell;
    send(
        state,
        &new_post()?,
        &device,
        &message,
        *session_id,
        is_urgent,
    )
    .map(Some)
}

/// What the browser gets to show. `title` is `None` for one that is locked: whoever holds
/// that device now may not be the owner.
pub(super) fn compose(
    title: Option<String>,
    text: &str,
    session_id: Uuid,
    waiting: &[Uuid],
) -> Value {
    let (title, body) = match title {
        Some(title) => (title, text),
        None => ("Portal".to_string(), "A terminal needs you"),
    };
    json!({
        "session": session_id,
        "title": title,
        "body": body,
        // The browser takes away what is on its screen about other terminals.
        "waiting": waiting,
    })
}

/// Send one message now. An address that is no longer good is forgotten.
pub(super) fn send(
    state: &AppState,
    post: &Post,
    device: &Device,
    message: &Value,
    session_id: Uuid,
    is_urgent: bool,
) -> Result<Outcome> {
    let to = Address::parse(&device.endpoint)?;
    let subscriber = Subscriber::parse(&device.p256dh, &device.auth)?;
    let mut text = message.to_string();
    if text.len() > TEXT_BYTES {
        // Only long lists make it that long.
        let mut short = message.clone();
        short["waiting"] = Value::Null;
        text = short.to_string();
    }
    let authorization = {
        let db = state
            .db
            .lock()
            .map_err(|_| anyhow!("database lock poisoned"))?;
        server_key(&db)?.authorization(&to, Utc::now())?
    };
    let headers = [
        ("Authorization", authorization),
        ("Content-Encoding", "aes128gcm".to_string()),
        ("Content-Type", "application/octet-stream".to_string()),
        ("TTL", KEEP_SECONDS.to_string()),
        ("Topic", subscriber.topic(session_id)),
        (
            "Urgency",
            if is_urgent { "high" } else { "normal" }.to_string(),
        ),
    ];
    let answer = post.send(&to, &headers, &subscriber.encrypt(text.as_bytes())?)?;
    match answer.status {
        200..=299 => Ok(Outcome::Sent),
        404 | 410 => {
            forget(state, device)?;
            Ok(Outcome::Gone)
        }
        status => Ok(Outcome::Failed {
            why: format!("{} answered with status {status}", to.host),
            after: answer.retry_after,
        }),
    }
}

fn forget(state: &AppState, device: &Device) -> Result<()> {
    let db = state
        .db
        .lock()
        .map_err(|_| anyhow!("database lock poisoned"))?;
    // Not when the browser has given a new address since.
    db.execute(
        "DELETE FROM alert_devices WHERE id = ?1 AND endpoint = ?2",
        [&device.id, &device.endpoint],
    )?;
    Ok(())
}
