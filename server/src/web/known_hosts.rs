//! The file with the SSH host keys the owner trusts.
//!
//! OpenSSH says which lines are about a host, because it is what obeys them later:
//! names can be hashed, wildcards or lists, and a line it cannot read does nothing.
use super::*;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use std::sync::PoisonError;

/// Held while keys are read, compared and replaced.
static SAVING: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct HostKey {
    pub(super) key_type: String,
    pub(super) key_blob: String,
    pub(super) fingerprint: String,
}

impl HostKey {
    /// From a line `names type key comment`, as `ssh-keyscan` prints it too.
    pub(super) fn parse(line: &str) -> Option<Self> {
        let mut fields = line.split_ascii_whitespace().skip(1);
        let key_type = fields.next()?;
        let key = BASE64_STANDARD.decode(fields.next()?).ok()?;
        let hash = STANDARD_NO_PAD.encode(Sha256::digest(&key));
        Some(Self {
            key_type: key_type.to_string(),
            key_blob: BASE64_STANDARD.encode(key),
            fingerprint: format!("SHA256:{hash}"),
        })
    }
}

/// What the file says about one host. Certificate authorities are left out: SSH
/// checks those by itself.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct KnownKeys {
    pub(super) trusted: Vec<HostKey>,
    /// SSH refuses these, also when they are trusted.
    pub(super) revoked: Vec<HostKey>,
}

/// `host` is the name the file uses, see `host_marker`.
pub(super) fn read(path: &Path, host: &str) -> Result<KnownKeys> {
    let mut known = KnownKeys::default();
    for line in lines_about(path, host)? {
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_start();
        if let Some(line) = line.strip_prefix("@revoked") {
            known.revoked.extend(HostKey::parse(line));
        } else if !line.starts_with('@') {
            known.trusted.extend(HostKey::parse(line));
        }
    }
    Ok(known)
}

/// From now on `key` is the only one that is trusted for the host. Everything about
/// other hosts stays. When the file no longer says what the owner was `asked_about`,
/// nothing changes and this returns false.
pub(super) fn replace(
    path: &Path,
    host: &str,
    key: &HostKey,
    asked_about: &KnownKeys,
) -> Result<bool> {
    let _saving = SAVING.lock().unwrap_or_else(PoisonError::into_inner);
    if read(path, host)? != *asked_about {
        return Ok(false);
    }
    let content = match fs::read(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error).context("failed to read known_hosts"),
    };
    let about = lines_about(path, host)?;
    let mut lines = Vec::new();
    for line in content.split_inclusive(|byte| *byte == b'\n') {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let marked = line.trim_ascii_start().starts_with(b"@");
        if marked || !about.iter().any(|about| about == line) {
            lines.push(line.to_vec());
        } else {
            lines.extend(without_host(line, host));
        }
    }
    lines.push(format!("{host} {} {}", key.key_type, key.key_blob).into());
    lines.push(Vec::new());

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).context("failed to create ssh state directory")?;
    }
    let temp = crate::with_temp_extension(path);
    let replaced = write_private(&temp, &lines.join(&b'\n')).and_then(|()| {
        // Ask SSH again, because an old key that is still there would stay trusted.
        if read(&temp, host)?.trusted != [key.clone()] {
            bail!("the old one is still in the server's known_hosts file; remove it there");
        }
        fs::rename(&temp, path).context("failed to replace known_hosts")
    });
    if replaced.is_err() {
        let _ = fs::remove_file(&temp);
    }
    replaced
        .map(|()| true)
        .map_err(|error| anyhow!("the new key of {host} is not trusted: {error:#}"))
}

/// The lines that SSH finds when it looks for this host.
fn lines_about(path: &Path, host: &str) -> Result<Vec<Vec<u8>>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let output = Command::new("ssh-keygen")
        .args(["-F", host, "-f"])
        .arg(path)
        .output()
        .context("failed to start ssh-keygen")?;
    // 1 means that there are none, or that some line in the file is unreadable.
    if !matches!(output.status.code(), Some(0 | 1)) {
        let message = String::from_utf8_lossy(&output.stderr);
        bail!("failed to read known_hosts: {}", message.trim());
    }
    let lines = output.stdout.split(|byte| *byte == b'\n');
    Ok(lines
        .filter(|line| !line.is_empty() && !line.starts_with(b"#"))
        .map(<[u8]>::to_vec)
        .collect())
}

/// A line that is about this host, for the other hosts in it. `None` without any.
fn without_host(line: &[u8], host: &str) -> Option<Vec<u8>> {
    let line = line.trim_ascii_start();
    let end = line.iter().position(u8::is_ascii_whitespace)?;
    let (names, key) = line.split_at(end);
    // A hashed line has one name.
    if names.starts_with(b"|") {
        return None;
    }
    let mut names: Vec<&[u8]> = names
        .split(|byte| *byte == b',')
        .filter(|name| !name.eq_ignore_ascii_case(host.as_bytes()))
        .collect();
    if names.iter().all(|name| name.starts_with(b"!")) {
        return None;
    }
    // `*.lan` goes on for the rest of the network.
    let except = format!("!{host}");
    if names
        .iter()
        .any(|name| name.contains(&b'*') || name.contains(&b'?'))
    {
        names.push(except.as_bytes());
    }
    Some([names.join(&b',').as_slice(), key].concat())
}

fn write_private(path: &Path, content: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("failed to create {}", path.display()))?;
    file.write_all(content)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_state;
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const OLD: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKPSpA9OCcrIUFwaTxtdxTdTJIFn3Ih4n5L0yFbmEDpX";
    const NEW: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdmTDa12lmgX7FvZyTVoBoZbiPb9f4kDkPgTg5b4NTT";

    struct Store(PathBuf);

    impl Store {
        fn new(content: impl AsRef<[u8]>) -> Self {
            let store = Self(test_state().state_dir);
            fs::create_dir_all(&store.0).unwrap();
            fs::write(store.path(), content).unwrap();
            store
        }

        fn path(&self) -> PathBuf {
            self.0.join("known_hosts")
        }

        fn content(&self) -> Vec<u8> {
            fs::read(self.path()).unwrap()
        }

        fn trusted(&self, host: &str) -> Vec<HostKey> {
            read(&self.path(), host).unwrap().trusted
        }

        /// Ask about this key and accept it.
        fn accept(&self, host: &str, key: &str) -> Result<bool> {
            let known = read(&self.path(), host)?;
            replace(&self.path(), host, &parse(key), &known)
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn parse(key: &str) -> HostKey {
        HostKey::parse(&format!("host {key}")).unwrap()
    }

    #[test]
    fn the_accepted_key_is_the_only_one_of_its_host_and_port() {
        let store = Store::new("");
        fs::remove_file(store.path()).unwrap();
        for (host, key) in [
            ("nas", OLD),
            ("[nas]:2222", OLD),
            ("fe80::1%eth0", OLD),
            ("nas", NEW),
        ] {
            assert!(store.accept(host, key).unwrap());
        }
        assert_eq!(store.trusted("nas"), [parse(NEW)]);
        assert_eq!(store.trusted("[nas]:2222"), [parse(OLD)]);
        assert_eq!(store.trusted("fe80::1%eth0"), [parse(OLD)]);
        assert!(store.trusted("fe80::1").is_empty());
        assert_eq!(store.content().split(|byte| *byte == b'\n').count(), 4);
        let mode = fs::metadata(store.path()).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        // No copies stay behind.
        assert_eq!(fs::read_dir(&store.0).unwrap().count(), 1);
    }

    #[test]
    fn a_new_key_changes_nothing_for_other_hosts() {
        const NAS: &str = "|1|6eAaOZSvMRRklas9KJ7f57bUPOg=|c1bz/P6Z3A8fvMehjP2vdRy+AJc=";
        const NAS_2222: &str = "|1|Tp/GGmTnJypBooB000OUrG7FNkc=|RHlYv40uatNB9ZJ81Y4C8Sg0mV0=";
        let store = Store::new(
            [
                "# my hosts",
                "",
                // OpenSSH reads neither of these.
                "garbage",
                "other ssh-dss AAAAB3NzaC1kc3MAAACBAA== old",
                &format!("{NAS} {OLD}"),
                &format!("{NAS_2222} {OLD}"),
                &format!("  NAS,10.0.0.5\t{OLD}  the nas "),
                &format!("na?,*.lan {OLD}"),
                &format!("!nas,* {OLD}"),
                &format!("nas,!other {OLD}"),
                &format!("@revoked * {NEW}x"),
                &format!("@cert-authority nas {OLD}"),
                &format!("nas {OLD}"),
                &format!("other {OLD}"),
            ]
            .join("\n"),
        );
        assert!(store.accept("nas", NEW).unwrap());
        let expected = [
            "# my hosts",
            "",
            "garbage",
            "other ssh-dss AAAAB3NzaC1kc3MAAACBAA== old",
            &format!("{NAS_2222} {OLD}"),
            &format!("10.0.0.5\t{OLD}  the nas "),
            &format!("na?,*.lan,!nas {OLD}"),
            &format!("!nas,* {OLD}"),
            &format!("@revoked * {NEW}x"),
            &format!("@cert-authority nas {OLD}"),
            &format!("other {OLD}"),
            &format!("nas {NEW}"),
            "",
        ];
        assert_eq!(
            String::from_utf8(store.content()).unwrap(),
            expected.join("\n")
        );
        assert_eq!(store.trusted("nas"), [parse(NEW)]);
        for other in ["10.0.0.5", "nab", "db.lan", "[nas]:2222"] {
            assert!(store.trusted(other).contains(&parse(OLD)), "{other}");
        }
    }

    #[test]
    fn an_answer_counts_only_for_the_keys_it_was_about() {
        let store = Store::new("");
        let path = store.path();
        let nothing = read(&path, "nas").unwrap();
        assert!(replace(&path, "nas", &parse(NEW), &nothing).unwrap());
        // The same question in another tab, about the key of somebody else.
        assert!(!replace(&path, "nas", &parse(OLD), &nothing).unwrap());
        assert_eq!(store.trusted("nas"), [parse(NEW)]);
        // Other hosts do not matter.
        assert!(replace(&path, "db", &parse(OLD), &nothing).unwrap());
        assert_eq!(store.trusted("nas"), [parse(NEW)]);
    }

    #[test]
    fn answers_at_the_same_moment_do_not_lose_each_other() {
        let store = Store::new(format!("trusted.lan {OLD}\n"));
        let hosts: Vec<_> = (0..12).map(|number| format!("host{number}")).collect();
        thread::scope(|scope| {
            for host in &hosts {
                scope.spawn(|| assert!(store.accept(host, NEW).unwrap()));
            }
        });
        for host in &hosts {
            assert_eq!(store.trusted(host), [parse(NEW)]);
        }
        assert_eq!(store.trusted("trusted.lan"), [parse(OLD)]);
    }

    #[test]
    fn nothing_is_trusted_when_the_old_key_cannot_be_removed() {
        // SSH reads this line up to the zero byte.
        let content = format!("nas {OLD}\0 comment\n");
        let store = Store::new(&content);
        let error = store.accept("nas", NEW).unwrap_err().to_string();
        assert!(
            error.contains("not trusted: the old one is still"),
            "{error}"
        );
        assert_eq!(store.content(), content.as_bytes());
        assert_eq!(fs::read_dir(&store.0).unwrap().count(), 1);
    }

    #[test]
    fn revoked_keys_and_authorities_are_not_trusted_keys() {
        let store = Store::new(format!("@revoked * {OLD}\n@cert-authority nas {NEW}\n"));
        let known = read(&store.path(), "nas").unwrap();
        assert_eq!(known.revoked, [parse(OLD)]);
        assert!(known.trusted.is_empty());
    }
}
