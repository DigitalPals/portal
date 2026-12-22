//! How terminal bytes move between the PTY and a client's WebSocket.
use super::*;
use std::collections::VecDeque;
use std::fs::File;
use std::os::fd::{AsRawFd, BorrowedFd, OwnedFd};
use std::time::Instant;
use tokio::io::{Interest, unix::AsyncFd};

/// With flow control, reading stops while the client is further behind than this.
const MAX_UNACKNOWLEDGED_BYTES: u64 = 512 * 1024;
const OUTPUT_CHUNKS: usize = 256;
/// Output that waits here is still shown after Ctrl+C, so a client that says
/// when to stop gets a short queue.
const FLOW_CONTROLLED_OUTPUT_CHUNKS: usize = 32;
/// More input than this is not a big paste any more: the program does not read.
const MAX_WAITING_INPUT_BYTES: usize = 16 * 1024 * 1024;
const INPUT_PART_BYTES: usize = 64 * 1024;
const REMAINING_OUTPUT_QUIET: Duration = Duration::from_millis(250);
const REMAINING_OUTPUT_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) fn output_channel_size(flow_control: bool) -> usize {
    if flow_control {
        FLOW_CONTROLLED_OUTPUT_CHUNKS
    } else {
        OUTPUT_CHUNKS
    }
}

/// Decides when terminal output is read and how it is grouped into frames.
pub(super) struct OutputPacer {
    flow_control: bool,
    unacknowledged: u64,
    last_sent: Option<Instant>,
}

impl OutputPacer {
    pub(super) fn new(flow_control: bool) -> Self {
        Self {
            flow_control,
            unacknowledged: 0,
            last_sent: None,
        }
    }

    /// While this is true nobody empties the output channel. It fills up, and
    /// then the PTY makes the program wait.
    pub(super) fn paused(&self) -> bool {
        self.flow_control && self.unacknowledged > MAX_UNACKNOWLEDGED_BYTES
    }

    pub(super) fn acknowledge(&mut self, bytes: u64) {
        self.unacknowledged = self.unacknowledged.saturating_sub(bytes);
    }

    pub(super) fn sent(&mut self, bytes: usize) {
        self.unacknowledged = self.unacknowledged.saturating_add(bytes as u64);
        self.last_sent = Some(Instant::now());
    }

    /// The next frame, starting with `output`. After a quiet moment, such as
    /// the echo of a key, it goes out at once. Only output that follows other
    /// output waits a little, to be sent together.
    pub(super) async fn frame(
        &self,
        output_rx: &mut mpsc::Receiver<Vec<u8>>,
        mut output: Vec<u8>,
    ) -> Vec<u8> {
        let burst = self
            .last_sent
            .is_some_and(|sent| sent.elapsed() < WEB_TERMINAL_OUTPUT_COALESCE_DELAY);
        if burst {
            return coalesce_terminal_output(output_rx, output).await;
        }
        drain_ready_terminal_output(output_rx, &mut output);
        output
    }
}

/// The server's end of a PTY. Nothing blocks on it, so closing a terminal leaves nothing
/// behind, whatever the program does.
pub(super) type Pty = Arc<AsyncFd<File>>;

pub(super) fn open_pty(master: &dyn portable_pty::MasterPty) -> Result<Pty> {
    let fd = master.as_raw_fd().context("the pty has no descriptor")?;
    // SAFETY: `master` keeps it open during this call.
    let fd = unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?;
    without_blocking(fd)
}

fn without_blocking(fd: OwnedFd) -> Result<Pty> {
    let on: libc::c_int = 1;
    // SAFETY: FIONBIO reads one integer.
    if unsafe { libc::ioctl(fd.as_raw_fd(), libc::FIONBIO, &on) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(Arc::new(AsyncFd::new(File::from(fd))?))
}

/// Pass output on until the program ends or nobody wants it any more.
pub(super) async fn read_output(pty: Pty, output_tx: mpsc::Sender<Vec<u8>>) {
    let mut buffer = [0; 8192];
    // The end is an error on a PTY.
    while let Ok(length @ 1..) = pty
        .async_io(Interest::READABLE, |mut pty| pty.read(&mut buffer))
        .await
    {
        if output_tx.send(buffer[..length].to_vec()).await.is_err() {
            break;
        }
    }
}

/// Input on its way to the PTY. It waits here while the program reads nothing, for
/// example during a big paste while its output is paused. The socket must stay
/// readable then, because the acknowledgement that ends the pause arrives on it.
pub(super) struct PtyInput {
    pty: Pty,
    waiting: VecDeque<u8>,
}

impl PtyInput {
    pub(super) fn new(pty: Pty) -> Self {
        let waiting = VecDeque::new();
        Self { pty, waiting }
    }

    /// False when too much is waiting already.
    pub(super) fn send(&mut self, input: &[u8]) -> bool {
        if self.waiting.len() + input.len() > MAX_WAITING_INPUT_BYTES {
            return false;
        }
        self.waiting.extend(input);
        self.write();
        true
    }

    pub(super) fn is_waiting(&self) -> bool {
        !self.waiting.is_empty()
    }

    /// Write some more as soon as the PTY has room.
    pub(super) async fn write_waiting(&mut self) {
        let _ = self.pty.writable().await;
        self.write();
    }

    fn write(&mut self) {
        let (part, _) = self.waiting.as_slices();
        let part = &part[..part.len().min(INPUT_PART_BYTES)];
        let written = self
            .pty
            .try_io(Interest::WRITABLE, |mut pty| pty.write(part));
        match written {
            Ok(length) => drop(self.waiting.drain(..length)),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            // The program has ended, and the end of its output reports that.
            Err(_) => self.waiting.clear(),
        }
        if self.waiting.is_empty() {
            // Also the room that a big paste took.
            self.waiting = VecDeque::new();
        }
    }
}

/// The program has ended, so what is left is small and final. Send it without
/// waiting for acknowledgements, which may never come.
pub(super) async fn send_remaining_output(
    output_rx: &mut mpsc::Receiver<Vec<u8>>,
    ws_tx: &mut (impl futures_util::Sink<WsMessage> + Unpin),
) {
    let send_all = async {
        while let Ok(Some(mut output)) = timeout(REMAINING_OUTPUT_QUIET, output_rx.recv()).await {
            drain_ready_terminal_output(output_rx, &mut output);
            if ws_tx.send(WsMessage::Binary(output)).await.is_err() {
                break;
            }
        }
    };
    let _ = timeout(REMAINING_OUTPUT_TIMEOUT, send_all).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    /// A frame just went out, however slow this test runs.
    fn in_a_burst(mut pacer: OutputPacer) -> OutputPacer {
        pacer.last_sent = Some(Instant::now() + Duration::from_secs(60));
        pacer
    }

    #[test]
    fn output_pauses_until_the_client_catches_up() {
        let mut pacer = OutputPacer::new(true);
        pacer.sent(MAX_UNACKNOWLEDGED_BYTES as usize);
        assert!(!pacer.paused());
        pacer.sent(1);
        assert!(pacer.paused());
        pacer.acknowledge(1);
        assert!(!pacer.paused());
        // Acknowledging more than was sent gives no credit for later.
        pacer.acknowledge(u64::MAX);
        pacer.sent(MAX_UNACKNOWLEDGED_BYTES as usize + 1);
        assert!(pacer.paused());
    }

    #[test]
    fn clients_without_flow_control_are_never_paused() {
        let mut pacer = OutputPacer::new(false);
        pacer.sent(usize::MAX);
        pacer.sent(usize::MAX);
        assert!(!pacer.paused());
        assert_eq!(output_channel_size(false), 256);
    }

    #[test]
    fn output_after_a_quiet_moment_goes_out_at_once() {
        let (tx, mut rx) = mpsc::channel(4);
        let pacer = OutputPacer::new(false);
        // Finished on the first poll: nothing was waited for.
        let echo = pacer.frame(&mut rx, b"a".to_vec()).now_or_never();
        assert_eq!(echo.unwrap(), b"a");
        // What is there already goes along.
        tx.try_send(b"b".to_vec()).unwrap();
        let echo = pacer.frame(&mut rx, b"a".to_vec()).now_or_never();
        assert_eq!(echo.unwrap(), b"ab");
    }

    #[tokio::test]
    async fn output_in_a_burst_is_grouped() {
        let (tx, mut rx) = mpsc::channel(4);
        let pacer = in_a_burst(OutputPacer::new(false));
        {
            let first = pacer.frame(&mut rx, b"a".to_vec());
            tokio::pin!(first);
            assert!(first.as_mut().now_or_never().is_none());
            tx.try_send(b"b".to_vec()).unwrap();
            assert_eq!(first.await, b"ab");
        }
        // A full frame does not wait.
        let full = vec![b'x'; WEB_TERMINAL_OUTPUT_FRAME_TARGET_BYTES];
        assert!(pacer.frame(&mut rx, full).now_or_never().is_some());
    }

    #[tokio::test]
    async fn the_last_output_is_sent_without_acknowledgements() {
        let (tx, mut rx) = mpsc::channel(8);
        for chunk in [b"one ".as_slice(), b"two ", b"three"] {
            tx.try_send(chunk.to_vec()).unwrap();
        }
        // Something still holds the PTY open, so the channel never closes.
        let _open = tx;
        let mut sent = Vec::new();
        {
            let ws_tx = futures_util::sink::unfold(&mut sent, |sent, frame: WsMessage| async {
                sent.extend(frame.into_data());
                Ok::<_, Infallible>(sent)
            });
            tokio::pin!(ws_tx);
            send_remaining_output(&mut rx, &mut ws_tx).await;
        }
        assert_eq!(sent, b"one two three");
    }

    #[tokio::test]
    async fn input_waits_while_the_program_reads_nothing() {
        let (ours, mut program) = std::os::unix::net::UnixStream::pair().unwrap();
        let mut input = PtyInput::new(without_blocking(ours.into()).unwrap());
        let paste = vec![b'x'; 5 << 20];
        assert!(input.send(&paste));
        assert!(input.send(b"\x03"));
        assert!(input.is_waiting());
        // Now it does read, and gets everything in order.
        let read = tokio::task::spawn_blocking(move || {
            let mut received = vec![0; (5 << 20) + 1];
            program.read_exact(&mut received).unwrap();
            (program, received)
        });
        while input.is_waiting() {
            timeout(Duration::from_secs(5), input.write_waiting())
                .await
                .unwrap();
        }
        assert_eq!(input.waiting.capacity(), 0);
        let (program, received) = read.await.unwrap();
        assert!(received.starts_with(&paste) && received.ends_with(b"\x03"));

        // There is a limit to what waits.
        let part = vec![b'x'; 1 << 20];
        let accepted = (0..100).take_while(|_| input.send(&part)).count();
        assert!((16..18).contains(&accepted), "{accepted}");
        assert!(input.waiting.len() <= MAX_WAITING_INPUT_BYTES);

        // Nobody will read it any more.
        drop(program);
        timeout(Duration::from_secs(5), input.write_waiting())
            .await
            .unwrap();
        assert!(!input.is_waiting());
    }
}
