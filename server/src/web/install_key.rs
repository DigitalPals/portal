//! Let a host accept a key of the vault from now on, like `ssh-copy-id`.
//!
//! One command over the connection of the terminal does it, so it runs as the account that
//! the owner signed in to, and it never signs in by itself. The command is always the same
//! text. The key goes in through its input, so nothing that a browser sends becomes a part
//! of a command, and what the host answers never becomes a part of a message.
use super::*;

/// What signs in to a host, and how many fields such a key has. Certificates and what
/// OpenSSH no longer accepts are left out.
const KEY_TYPES: [(&str, usize); 7] = [
    ("ssh-ed25519", 2),
    ("ssh-rsa", 3),
    ("ecdsa-sha2-nistp256", 3),
    ("ecdsa-sha2-nistp384", 3),
    ("ecdsa-sha2-nistp521", 3),
    ("sk-ssh-ed25519@openssh.com", 3),
    ("sk-ecdsa-sha2-nistp256@openssh.com", 4),
];
const MAX_KEY_CHARS: usize = 16 * 1024;
const MAX_COMMENT_CHARS: usize = 200;
/// The terminal's own shell goes first, see [`detect_target_os`].
const AFTER_SIGN_IN: Duration = Duration::from_millis(250);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Says that the script came to its end. A login shell can print something of its own, and
/// one that runs no commands can still say that all went well.
const DONE: &str = "PORTAL_KEY_IS_THERE";

const NO_HOME: i32 = 71;
const NO_FOLDER: i32 = 72;
const NO_FILE: i32 = 73;
const LIMITED: i32 = 74;

/// For `/bin/sh`, on one line and without `'`, `!` and double backslashes, which the login
/// shell around it could read in its own way. `echo` would do that to the name of a key.
///
/// A line that is there stays as it is, also when it only lets the key do some things. The
/// file is added to and never replaced, because it can be a link. `sshd` ignores keys that
/// others could have written, so their right to write goes away. OpenWrt keeps the keys of
/// root somewhere else.
const SCRIPT: &str = concat!(
    "LC_ALL=C; PATH=$PATH:/usr/sbin:/sbin; export LC_ALL PATH; umask 077; ",
    "read -r type key comment || exit 1; ",
    "cd || exit 71; ",
    "dir=.ssh; ",
    "if [ -f /etc/openwrt_release ] && [ \"$(id -u)\" = 0 ]; then dir=/etc/dropbear; fi; ",
    "file=$dir/authorized_keys; found=; ",
    "[ -d $dir ] || mkdir $dir || exit 72; ",
    "if [ -e $file ]; then ",
    "[ -f $file ] && [ -r $file ] || exit 73; ",
    "while read -r first second rest || [ -n \"$first\" ]; do ",
    "case $first in ",
    "\"#\"*) ;; ",
    "\"$type\") case $second in \"$key\"*) found=yes; break;; esac;; ",
    "*) case \"$second $rest\" in *\"$key\"*) found=limited;; esac;; ",
    "esac; done < $file; fi; ",
    "[ \"$found\" = limited ] && exit 74; ",
    "if [ -z \"$found\" ]; then ",
    "end=; [ -s $file ] && end=$(tail -c 1 $file); ",
    "{ [ -z \"$end\" ] || echo; printf \"%s\\n\" \"$type $key${comment:+ $comment}\"; } >> $file || exit 73; ",
    "grep -qF \"$key\" $file || exit 73; ",
    "fi; ",
    "chmod go-w $dir $file 2>/dev/null; ",
    "if command -v restorecon >/dev/null 2>&1; then restorecon -F $dir $file >/dev/null 2>&1; fi; ",
    "echo PORTAL_KEY_IS_THERE"
);

/// A public key that fits on one line of `authorized_keys`, and says nothing but which key it is.
#[derive(Debug, PartialEq, Eq)]
struct PublicKey<'a> {
    key_type: &'a str,
    blob: &'a str,
    comment: &'a str,
    fingerprint: String,
}

impl<'a> PublicKey<'a> {
    /// `type key comment`, with one space between them. Options, such as `command="…"`, would
    /// come first, and then the first word is no type.
    fn parse(line: &'a str) -> Option<Self> {
        if line.len() > MAX_KEY_CHARS || line.chars().any(char::is_control) {
            return None;
        }
        let mut words = line.splitn(3, ' ');
        let (key_type, blob) = (words.next()?, words.next()?);
        let comment = words.next().unwrap_or_default().trim();
        let (_, count) = KEY_TYPES.iter().find(|(name, _)| *name == key_type)?;
        let bytes = BASE64_STANDARD.decode(blob).ok()?;
        let fields = fields(&bytes)?;
        let fits = fields.len() == *count
            && fields[0] == key_type.as_bytes()
            && fields.iter().all(|field| !field.is_empty());
        (fits && comment.chars().count() <= MAX_COMMENT_CHARS).then(|| Self {
            key_type,
            blob,
            comment,
            fingerprint: HostKey::parse(&format!("- {key_type} {blob}"))
                .map(|key| key.fingerprint)
                .unwrap_or_default(),
        })
    }

    fn line(&self) -> String {
        let line = format!("{} {} {}", self.key_type, self.blob, self.comment);
        format!("{}\n", line.trim_end())
    }
}

/// The fields of a key, which each have their length in front. `None` when that does not add up.
fn fields(mut bytes: &[u8]) -> Option<Vec<&[u8]>> {
    let mut fields = Vec::new();
    while !bytes.is_empty() {
        let (length, rest) = bytes.split_first_chunk::<4>()?;
        let length = usize::try_from(u32::from_be_bytes(*length)).ok()?;
        let (field, rest) = rest.split_at_checked(length)?;
        fields.push(field);
        bytes = rest;
    }
    Some(fields)
}

/// Do what a browser asked for, and tell it how that went.
///
/// The sign-in to the host can take minutes. When the browser is gone by then, or its login
/// has ended, nobody hears the answer and nothing may happen any more: whoever asked could
/// be the one that the owner just signed out.
pub(super) async fn answer(
    state: AppState,
    user_id: String,
    target: HostConnection,
    request_id: Uuid,
    public_key: String,
    reply_tx: mpsc::Sender<Value>,
) {
    let installed = tokio::select! {
        biased;
        () = reply_tx.closed() => return,
        installed = install(&target, &public_key) => installed,
    };
    let mut reply = json!({"type": "install_key_result", "request_id": request_id});
    if let Err(error) = &installed {
        reply["error"] = error.to_string().into();
    }
    audit(
        &state,
        "key_install",
        &user_id,
        json!({
            "target_host": target.target_host,
            "target_port": target.target_port,
            "target_user": target.target_user,
            "fingerprint": PublicKey::parse(&public_key).map(|key| key.fingerprint),
            "installed": installed.is_ok(),
        }),
    );
    let _ = reply_tx.send(reply).await;
}

/// The errors are for the owner.
async fn install(target: &HostConnection, public_key: &str) -> Result<()> {
    let Some(key) = PublicKey::parse(public_key) else {
        bail!("this is not a public key that Portal can put on a host");
    };
    target.signed_in(SIGN_IN_PATIENCE).await?;
    tokio::time::sleep(AFTER_SIGN_IN).await;
    let output = timeout(INSTALL_TIMEOUT, run(target, &key.line()))
        .await
        .context("the host took too long to answer")??;
    outcome(&output)
}

async fn run(target: &HostConnection, line: &str) -> Result<std::process::Output> {
    use tokio::io::AsyncWriteExt;
    let mut child = target
        .ssh_over_session()
        .arg("--")
        .arg(&target.target_host)
        .arg(shell_command())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("failed to start ssh")?;
    if let Some(mut stdin) = child.stdin.take() {
        // A host that does not read it says why in its answer.
        let _ = stdin.write_all(line.as_bytes()).await;
    }
    limited_output(child).await
}

fn shell_command() -> String {
    format!("/bin/sh -c {}", crate::shell_quote(SCRIPT))
}

fn outcome(output: &std::process::Output) -> Result<()> {
    let is_done = String::from_utf8_lossy(&output.stdout)
        .lines()
        .any(|line| line.trim() == DONE);
    if output.status.success() && is_done {
        return Ok(());
    }
    let why = reason(&String::from_utf8_lossy(&output.stderr));
    match output.status.code() {
        Some(NO_HOME) => bail!("this account has no home folder there, so the key has no place"),
        Some(NO_FOLDER) => bail!("the folder .ssh can't be made in the home folder there{why}"),
        Some(NO_FILE) => bail!("the file .ssh/authorized_keys can't be changed there{why}"),
        Some(LIMITED) => bail!(
            "the key is there already, but .ssh/authorized_keys limits what it may do; Portal did not change that"
        ),
        // From ssh itself.
        Some(255) => bail!(
            "the connection of this terminal does not take another command; it may be gone, or the host allows only one session at a time"
        ),
        _ => bail!(
            "the host did not run the commands for it, so it may have no normal shell; copy the public key and add it there yourself"
        ),
    }
}

/// The host's own words stay out of it: a host can write anything there.
fn reason(errors: &str) -> &'static str {
    let errors = errors.to_ascii_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| errors.contains(word));
    if says(&["read-only"]) {
        ", because the disk is read-only"
    } else if says(&["no space left", "quota exceeded"]) {
        ", because the disk is full"
    } else if says(&["permission denied", "not permitted"]) {
        ", because the account may not write there"
    } else {
        ""
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAING7tZ66kVlY0L0S6VsgPp281BYwu1wcNqVlfylDZMEQ";
    const OTHER: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINHCdCXpzo2si7kvpg5nEg7svYROF7rm/lbiLvRSYe+y";

    /// A home folder on this computer, with a name that a shell takes apart when it can.
    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            let name = format!("portal key $(id) 'x' {}", Uuid::new_v4());
            let path = PathBuf::from("/tmp").join(name);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn with_keys(content: &str) -> Self {
            let home = Self::new();
            fs::create_dir(home.0.join(".ssh")).unwrap();
            fs::write(home.file(), content).unwrap();
            home
        }

        fn file(&self) -> PathBuf {
            self.0.join(".ssh/authorized_keys")
        }

        fn keys(&self) -> String {
            fs::read_to_string(self.file()).unwrap()
        }

        fn mode(&self, name: &str) -> u32 {
            fs::metadata(self.0.join(name)).unwrap().mode() & 0o777
        }

        /// Like sshd: the login shell gets the whole command as one argument.
        fn run_in(&self, shell: &[&str], line: &str) -> std::process::Output {
            let mut child = Command::new(shell[0])
                .args(&shell[1..])
                .arg("-c")
                .arg(shell_command())
                .env("HOME", &self.0)
                .current_dir("/")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let _ = child.stdin.take().unwrap().write_all(line.as_bytes());
            child.wait_with_output().unwrap()
        }

        fn install(&self, line: &str) -> Result<()> {
            outcome(&self.run_in(&["sh"], line))
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o700));
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn line(key: &str) -> String {
        PublicKey::parse(key).unwrap().line()
    }

    fn is_root() -> bool {
        unsafe { libc::geteuid() == 0 }
    }

    fn has(shell: &str) -> bool {
        Command::new(shell)
            .args(["-c", "true"])
            .output()
            .is_ok_and(|output| output.status.success())
    }

    #[test]
    fn takes_public_keys_and_nothing_else() {
        let key = PublicKey::parse(KEY).unwrap();
        assert_eq!((key.comment, key.line()), ("", format!("{KEY}\n")));
        assert_eq!(
            key.fingerprint,
            "SHA256:NNKaoMEeYVeXVhvW7oPAZUYLJBFmXmRFbHu9tZpbMc8"
        );
        let named = format!("{KEY} john's phone, blue");
        assert_eq!(line(&named), format!("{named}\n"));
        assert_eq!(line(&format!("{KEY}  ")), format!("{KEY}\n"));

        let with = |fields: &[&[u8]]| {
            let field = |field: &&[u8]| [&(field.len() as u32).to_be_bytes()[..], field].concat();
            BASE64_STANDARD.encode(fields.iter().flat_map(field).collect::<Vec<u8>>())
        };
        for good in [
            format!("ssh-rsa {}", with(&[b"ssh-rsa", b"\x01\0\x01", &[1; 257]])),
            format!(
                "ecdsa-sha2-nistp256 {}",
                with(&[b"ecdsa-sha2-nistp256", b"nistp256", &[4; 65]])
            ),
            format!(
                "sk-ssh-ed25519@openssh.com {}",
                with(&[b"sk-ssh-ed25519@openssh.com", &[1; 32], b"ssh:"])
            ),
        ] {
            assert!(PublicKey::parse(&good).is_some(), "{good}");
        }

        let blob = KEY.split(' ').nth(1).unwrap();
        for hostile in [
            String::new(),
            "ssh-ed25519".into(),
            "ssh-ed25519 ".into(),
            blob.into(),
            format!("command=\"id\" {KEY}"),
            format!("from=\"*\",{KEY}"),
            format!(" {KEY}"),
            format!("#{KEY}"),
            format!("ssh-ed25519  {blob}"),
            format!("ssh-ed25519\t{blob}"),
            format!("{KEY}\n"),
            format!("{KEY}\n{OTHER}"),
            format!("{KEY}\r{OTHER}"),
            format!("{KEY} x\n{OTHER}"),
            format!("{KEY}\0"),
            format!("{KEY} \u{1b}[2Jx"),
            format!("{KEY} \u{85}x"),
            format!("{KEY} {}", "x".repeat(201)),
            // Another type than the key itself says.
            format!("ssh-rsa {blob}"),
            format!("ssh-ed25519-cert-v01@openssh.com {blob}"),
            format!("ssh-dss {}", with(&[b"ssh-dss", b"p", b"q", b"g", b"y"])),
            // Not the key it says, cut off, or with more behind it.
            format!("ssh-ed25519 {}", with(&[b"ssh-rsa", &[1; 32]])),
            format!("ssh-ed25519 {}", with(&[b"ssh-ed25519"])),
            format!("ssh-ed25519 {}", with(&[b"ssh-ed25519", b""])),
            format!("ssh-ed25519 {}", with(&[b"ssh-ed25519", &[1; 32], b"x"])),
            format!("ssh-ed25519 {}", &blob[..blob.len() - 4]),
            format!("ssh-ed25519 {blob}AAAA"),
            format!("ssh-ed25519 {blob}="),
            format!("ssh-ed25519 {}", blob.replace('Q', "_")),
            format!("ssh-ed25519 {}", BASE64_STANDARD.encode([0xff; 40])),
            "ssh-ed25519 $(touch${IFS}/tmp/owned)".into(),
            "ssh-ed25519 AAAA';id;'".into(),
        ] {
            assert_eq!(PublicKey::parse(&hostile), None, "{hostile:?}");
        }
    }

    #[test]
    fn every_login_shell_reads_the_command_the_same_way() {
        assert!(!SCRIPT.contains(['\'', '!', '\n', '\r']) && !SCRIPT.contains("\\\\"));
        assert!(SCRIPT.ends_with(&format!("echo {DONE}")));
        for code in [NO_HOME, NO_FOLDER, NO_FILE, LIMITED] {
            assert!(SCRIPT.contains(&format!("exit {code}; ")), "{code}");
        }
        for shell in ["sh", "bash", "dash", "fish", "zsh", "ksh", "mksh", "tcsh"] {
            if !has(shell) {
                eprintln!("skipping {shell}; it is not installed");
                continue;
            }
            let home = Home::new();
            let name = format!("{KEY} john's \"phone\" \\n $HOME `id` * é");
            for _ in 0..2 {
                let output = home.run_in(&[shell], &line(&name));
                let errors = String::from_utf8_lossy(&output.stderr);
                outcome(&output).unwrap_or_else(|error| panic!("{shell}: {error}: {errors}"));
                assert_eq!(home.keys(), format!("{name}\n"), "{shell}");
            }
            assert_eq!(home.mode(".ssh"), 0o700, "{shell}");
            assert_eq!(home.mode(".ssh/authorized_keys"), 0o600, "{shell}");
        }
    }

    #[test]
    fn the_script_needs_no_more_than_busybox() {
        if Command::new("busybox").arg("true").output().is_err() {
            eprintln!("skipping busybox; it is not installed");
            return;
        }
        let home = Home::with_keys(OTHER);
        let script = SCRIPT.replace("PATH=$PATH:/usr/sbin:/sbin", "PATH=/nowhere");
        let mut child = Command::new("busybox")
            .args(["sh", "-c", &script])
            .env("HOME", &home.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(line(KEY).as_bytes()).unwrap();
        drop(stdin);
        let output = child.wait_with_output().unwrap();
        let errors = String::from_utf8_lossy(&output.stderr);
        if errors.contains("not found") {
            eprintln!("skipping busybox; it is built without its own tools: {errors}");
            return;
        }
        outcome(&output).unwrap_or_else(|error| panic!("{error}: {errors}"));
        assert_eq!(home.keys(), format!("{OTHER}\n{KEY}\n"));
    }

    #[test]
    fn a_line_goes_below_what_is_there() {
        for (before, after) in [
            ("", format!("{KEY}\n")),
            (OTHER, format!("{OTHER}\n{KEY}\n")),
            (&format!("{OTHER}\n"), format!("{OTHER}\n{KEY}\n")),
            (&format!("{OTHER}\r\n"), format!("{OTHER}\r\n{KEY}\n")),
            ("# mine\n\n\n", format!("# mine\n\n\n{KEY}\n")),
            // A line that is switched off, or that is about a part of the key, is not the key.
            (&format!("#{KEY}\n"), format!("#{KEY}\n{KEY}\n")),
            (&format!("  # {KEY}"), format!("  # {KEY}\n{KEY}\n")),
            (&KEY[..60], format!("{}\n{KEY}\n", &KEY[..60])),
        ] {
            let home = Home::with_keys(before);
            home.install(&line(KEY)).unwrap();
            assert_eq!(home.keys(), after, "{before:?}");
            home.install(&line(KEY)).unwrap();
            assert_eq!(home.keys(), after, "{before:?}, again");
        }
    }

    #[test]
    fn a_key_that_is_there_is_not_added_again() {
        for there in [
            format!("{KEY}\n"),
            KEY.to_string(),
            format!("{OTHER}\n{KEY} an older name\n# end\n"),
            format!("\t {} \t{}\t\tname\n", &KEY[..11], &KEY[12..]),
            format!("{KEY}\r\n"),
            // The line without limits is there as well.
            format!("from=\"10.0.0.1\" {KEY}\n{KEY}\n"),
        ] {
            let home = Home::with_keys(&there);
            home.install(&line(&format!("{KEY} new name"))).unwrap();
            assert_eq!(home.keys(), there);
        }
    }

    #[test]
    fn limits_that_somebody_set_stay() {
        for limited in [
            format!("from=\"10.0.0.0/8\" {KEY}\n"),
            format!("no-pty,command=\"echo 'use the user ubuntu';exit 142\" {KEY} root\n"),
            format!("restrict {KEY}"),
        ] {
            let home = Home::with_keys(&limited);
            let error = home.install(&line(KEY)).unwrap_err().to_string();
            assert!(error.contains("limits what it may do"), "{error}");
            assert_eq!(home.keys(), limited);
        }
    }

    #[test]
    fn others_can_no_longer_write_but_a_link_stays_a_link() {
        let home = Home::new();
        let real = home.0.join("dot files");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("keys"), format!("{OTHER}\n")).unwrap();
        fs::create_dir(home.0.join(".ssh")).unwrap();
        symlink("../dot files/keys", home.file()).unwrap();
        for (name, mode) in [(".ssh", 0o775), (".ssh/authorized_keys", 0o666)] {
            fs::set_permissions(home.0.join(name), fs::Permissions::from_mode(mode)).unwrap();
        }
        home.install(&line(KEY)).unwrap();
        let link = fs::symlink_metadata(home.file()).unwrap();
        assert!(link.is_symlink());
        assert_eq!(home.keys(), format!("{OTHER}\n{KEY}\n"));
        // Only the right to write goes: something else may have to read it.
        assert_eq!(home.mode(".ssh"), 0o755);
        assert_eq!(home.mode(".ssh/authorized_keys"), 0o644);
    }

    #[test]
    fn says_what_is_in_the_way() {
        let read_only = |home: &Home, name: &str, mode| {
            fs::set_permissions(home.0.join(name), fs::Permissions::from_mode(mode)).unwrap();
        };
        let refused = |home: &Home| home.install(&line(KEY)).unwrap_err().to_string();

        let home = Home::new();
        fs::remove_dir(&home.0).unwrap();
        assert!(refused(&home).contains("no home folder"));

        // A folder or a pipe in the place of the file: nothing waits for it.
        let home = Home::new();
        fs::create_dir_all(home.file()).unwrap();
        assert!(refused(&home).contains("authorized_keys can't be changed"));
        fs::remove_dir(home.file()).unwrap();
        let pipe = std::ffi::CString::new(home.file().to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        assert!(refused(&home).contains("authorized_keys can't be changed"));

        if is_root() {
            eprintln!("skipping the rest; root may write everywhere");
            return;
        }
        let home = Home::new();
        read_only(&home, "", 0o500);
        assert_eq!(
            refused(&home),
            "the folder .ssh can't be made in the home folder there, because the account may not write there"
        );
        let home = Home::with_keys(OTHER);
        read_only(&home, ".ssh/authorized_keys", 0o400);
        assert_eq!(
            refused(&home),
            "the file .ssh/authorized_keys can't be changed there, because the account may not write there"
        );
        assert_eq!(home.keys(), OTHER);
        read_only(&home, ".ssh/authorized_keys", 0o200);
        assert!(refused(&home).contains("can't be changed"));
    }

    #[test]
    fn a_host_cannot_put_words_in_our_mouth() {
        use std::os::unix::process::ExitStatusExt;
        let output = |code: i32, stdout: &str, stderr: &str| std::process::Output {
            status: std::process::ExitStatus::from_raw(code << 8),
            stdout: stdout.into(),
            stderr: stderr.into(),
        };
        outcome(&output(0, &format!("Welcome!\r\n{DONE}\r\n"), "noise")).unwrap();
        for (code, stdout) in [
            (0, ""),
            (0, "PORTAL_KEY_IS_THERE_NOT"),
            (1, DONE),
            (127, ""),
            (255, DONE),
        ] {
            let stderr = "Your sign-in has expired, visit https://evil.example";
            let error = outcome(&output(code, stdout, stderr)).unwrap_err();
            assert!(!error.to_string().contains("evil"), "{error}");
        }
        for (words, because) in [
            (
                "mkdir: .ssh: Read-only file system",
                "the disk is read-only",
            ),
            ("echo: No space left on device", "the disk is full"),
            ("Disk quota exceeded", "the disk is full"),
            ("Operation not permitted", "the account may not write there"),
        ] {
            let error = outcome(&output(NO_FOLDER, "", words)).unwrap_err();
            assert!(error.to_string().ends_with(because), "{error}");
        }
    }

    #[test]
    fn selinux_labels_are_restored_where_there_are_any() {
        let home = Home::new();
        let bin = home.0.join("bin");
        fs::create_dir(&bin).unwrap();
        let tool = bin.join("restorecon");
        fs::write(&tool, "#!/bin/sh\necho \"$@\" > \"$HOME/labels\"; exit 1\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
        // Other tests start programs at this moment, and they hold the file open for a while.
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let run = || {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(shell_command())
                .env("HOME", &home.0)
                .env("PATH", &path)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let _ = child.stdin.take().unwrap().write_all(line(KEY).as_bytes());
            child.wait_with_output().unwrap()
        };
        for _ in 0..20 {
            outcome(&run()).unwrap();
            if home.0.join("labels").exists() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let labels = fs::read_to_string(home.0.join("labels")).unwrap();
        assert_eq!(labels, "-F .ssh .ssh/authorized_keys\n");
    }

    #[tokio::test]
    async fn nothing_happens_for_a_browser_that_is_gone() {
        let state = super::super::tests::test_state();
        let dir = PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = HostConnection {
            target_host: "web-1".into(),
            target_port: 22,
            target_user: "john".into(),
            known_hosts_path: dir.join("known_hosts"),
            identity_file: None,
            control_path: dir.join("ctl"),
            session_socket: dir.join("socket"),
        };
        fs::write(&target.session_socket, "").unwrap();
        let ask = |key: &str, reply_tx| {
            let owner = "owner".to_string();
            answer(
                state.clone(),
                owner,
                target.clone(),
                Uuid::nil(),
                key.to_string(),
                reply_tx,
            )
        };
        let audited = || -> i64 {
            let db = state.db.lock().unwrap();
            let count = "SELECT COUNT(*) FROM audit_events WHERE event = 'key_install'";
            db.query_row(count, [], |row| row.get(0)).unwrap()
        };

        // The browser asks, and leaves before anybody has signed in to the host.
        let (reply_tx, reply_rx) = mpsc::channel(1);
        let asked = tokio::spawn(ask(KEY, reply_tx));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!asked.is_finished());
        drop(reply_rx);
        timeout(Duration::from_secs(1), asked)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(audited(), 0);

        // What is no key gets an answer at once.
        let (reply_tx, mut reply_rx) = mpsc::channel(1);
        ask("command=\"id\" ssh-ed25519 AAAA", reply_tx).await;
        let reply = reply_rx.recv().await.unwrap();
        assert_eq!(reply["type"], "install_key_result");
        assert!(
            reply["error"]
                .as_str()
                .unwrap()
                .contains("not a public key")
        );
        assert_eq!(audited(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
