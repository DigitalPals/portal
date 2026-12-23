//! The SSH connection of a running session. Commands next to the terminal use it, such
//! as an upload, so nobody has to sign in again and no key is needed any more.
use super::*;

/// The connection is there once the host has accepted the sign-in.
const LOOK_AGAIN: Duration = Duration::from_millis(100);
/// A session that is just being started does not listen yet.
const STARTING: Duration = Duration::from_secs(1);

#[derive(Clone)]
pub(super) struct HostConnection {
    pub(super) target_host: String,
    pub(super) target_port: u16,
    pub(super) target_user: String,
    pub(super) known_hosts_path: PathBuf,
    /// Where SSH listens for commands that want to use the connection.
    pub(super) control_path: PathBuf,
    /// Where the session itself listens. Gone when the session is over.
    pub(super) session_socket: PathBuf,
}

impl HostConnection {
    /// `None` when there is no such session, or when it has ended.
    pub(super) fn of_session(state_dir: &Path, session_id: Uuid) -> Result<Option<Self>> {
        let Some(session) = load_session_metadata(state_dir, session_id)? else {
            return Ok(None);
        };
        if !is_running(state_dir, &session)? {
            return Ok(None);
        }
        let sessions = crate::State::new(state_dir.to_path_buf());
        Ok(Some(Self {
            target_host: session.target_host,
            target_port: session.target_port,
            target_user: session.target_user,
            known_hosts_path: sessions.known_hosts_path(),
            control_path: sessions.control_socket_path(session_id),
            session_socket: sessions.session_socket_path(session_id),
        }))
    }

    /// Returns once the host has accepted the sign-in. `ssh` does not read its key after that.
    pub(super) async fn accepted(&self) {
        while !self.control_path.exists() {
            tokio::time::sleep(LOOK_AGAIN).await;
        }
    }

    /// Wait until the owner has signed in to the host. A password takes a while to type.
    pub(super) async fn signed_in(&self, patience: Duration) -> Result<()> {
        let over = async {
            tokio::time::sleep(STARTING).await;
            while self.session_socket.exists() {
                tokio::time::sleep(LOOK_AGAIN).await;
            }
        };
        tokio::select! {
            biased;
            () = self.accepted() => Ok(()),
            () = over => bail!("the session ended before the host accepted the sign-in"),
            () = tokio::time::sleep(patience) => {
                bail!("nobody has signed in to the host in this terminal yet")
            }
        }
    }

    /// `ssh` for a command next to the terminal. It asks nothing, trusts only the key
    /// that the owner accepted, and still needs `--`, the host and the command.
    pub(super) fn ssh(&self) -> TokioCommand {
        let mut command = TokioCommand::new("ssh");
        command
            .args(["-F", "/dev/null", "-o", "BatchMode=yes"])
            .args(["-o", "StrictHostKeyChecking=yes", "-o"])
            .arg(crate::host_key_alias(&self.target_host, self.target_port))
            .arg("-o")
            .arg(format!(
                "UserKnownHostsFile={}",
                self.known_hosts_path.display()
            ))
            .arg("-o")
            .arg(format!("ControlPath={}", self.control_path.display()))
            .arg("-p")
            .arg(self.target_port.to_string())
            .arg("-l")
            .arg(&self.target_user);
        command
    }

    /// Like [`Self::ssh`], but only over the connection that is there. When it is gone
    /// this fails, instead of knocking on the host's door again without a key.
    pub(super) fn ssh_over_session(&self) -> TokioCommand {
        let mut command = self.ssh();
        command.args(["-o", "ControlMaster=no", "-o", "ProxyCommand=false"]);
        command
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(dir: &Path) -> HostConnection {
        HostConnection {
            target_host: "web-1".into(),
            target_port: 22,
            target_user: "john".into(),
            known_hosts_path: dir.join("known_hosts"),
            control_path: dir.join("ctl"),
            session_socket: dir.join("socket"),
        }
    }

    #[tokio::test]
    async fn waits_for_the_sign_in_but_not_for_a_session_that_is_over() {
        let dir = PathBuf::from("/tmp").join(format!("portal-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let connection = connection(&dir);
        let error = connection.signed_in(Duration::from_secs(5)).await;
        assert!(error.unwrap_err().to_string().contains("ended"));

        fs::write(&connection.session_socket, "").unwrap();
        let error = connection.signed_in(Duration::from_millis(1)).await;
        assert!(error.unwrap_err().to_string().contains("nobody has signed"));

        let accepted = connection.control_path.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            fs::write(accepted, "").unwrap();
        });
        connection.signed_in(Duration::from_secs(5)).await.unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn commands_beside_the_terminal_never_sign_in_by_themselves() {
        let command = connection(Path::new("/run")).ssh_over_session();
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|arg| arg.to_str().unwrap())
            .collect();
        for expected in [
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "ControlPath=/run/ctl",
            "ControlMaster=no",
            "ProxyCommand=false",
        ] {
            assert!(args.contains(&expected), "{expected}: {args:?}");
        }
    }
}
