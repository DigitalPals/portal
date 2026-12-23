//! One request to a push service, with the OpenSSL that Portal has anyway. All it needs of
//! the answer is the status, so there is no HTTP library in between.
use super::push::Address;
use super::*;
use openssl::ssl::{SslConnector, SslMethod, SslVersion};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Instant;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ANSWER_BYTES: usize = 16 * 1024;
/// A name can have many addresses, and all of them may be out of reach.
const MAX_ADDRESSES: usize = 4;
/// Portal's OpenSSL is part of its executable and has no list of certificates of its own.
/// These are the lists of Debian and Alpine, Fedora, openSUSE and BSD.
const CERTIFICATES: [&str; 4] = [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
];

pub(super) struct Post {
    connector: SslConnector,
    /// A pretend push service. The name in its certificate is still checked.
    #[cfg(test)]
    pub(super) instead: Option<SocketAddr>,
}

/// What a push service said. A redirect is no answer that Portal follows.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Answer {
    pub(super) status: u16,
    pub(super) retry_after: Option<Duration>,
}

impl Post {
    pub(super) fn new() -> Result<Self> {
        let named = std::env::var_os("SSL_CERT_FILE").map(PathBuf::from);
        let list = named
            .into_iter()
            .chain(CERTIFICATES.map(PathBuf::from))
            .find(|list| list.is_file())
            .context("the server has no list of trusted certificates. Install the package ca-certificates")?;
        Self::trusting(&list)
    }

    pub(super) fn trusting(certificates: &Path) -> Result<Self> {
        let mut connector = SslConnector::builder(SslMethod::tls_client())?;
        connector.set_min_proto_version(Some(SslVersion::TLS1_2))?;
        connector.set_ca_file(certificates).with_context(|| {
            format!("cannot read the certificates in {}", certificates.display())
        })?;
        Ok(Self {
            connector: connector.build(),
            #[cfg(test)]
            instead: None,
        })
    }

    /// Blocks until there is an answer, for half a minute or so at most. `headers` are the
    /// ones of this message; none of them comes from outside.
    pub(super) fn send(
        &self,
        to: &Address,
        headers: &[(&str, String)],
        body: &[u8],
    ) -> Result<Answer> {
        let stream = self.connect(&to.host)?;
        stream.set_read_timeout(Some(ANSWER_TIMEOUT))?;
        stream.set_write_timeout(Some(ANSWER_TIMEOUT))?;
        let mut stream = self
            .connector
            .connect(&to.host, stream)
            .map_err(|_| anyhow!("no secure connection to {}", to.host))?;

        let mut request = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: {}\r\n",
            to.path,
            to.host,
            body.len()
        );
        for (name, value) in headers {
            write!(request, "{name}: {value}\r\n")?;
        }
        request.push_str("\r\n");
        let read = stream
            .write_all(&[request.as_bytes(), body].concat())
            .and_then(|()| read_head(&mut stream))
            .with_context(|| format!("{} did not answer", to.host))?;
        parse_head(&read).with_context(|| format!("{} gave no answer that makes sense", to.host))
    }

    fn connect(&self, host: &str) -> Result<TcpStream> {
        #[cfg(test)]
        if let Some(instead) = self.instead {
            return Ok(TcpStream::connect_timeout(&instead, CONNECT_TIMEOUT)?);
        }
        let addresses = (host, 443)
            .to_socket_addrs()
            .with_context(|| format!("cannot find {host}"))?;
        let mut failure = anyhow!("cannot find {host}");
        for address in addresses.take(MAX_ADDRESSES) {
            match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
                Ok(stream) => return Ok(stream),
                Err(error) => failure = anyhow!("cannot reach {host}: {error}"),
            }
        }
        Err(failure)
    }
}

fn read_head(stream: &mut impl Read) -> io::Result<Vec<u8>> {
    let end = Instant::now() + ANSWER_TIMEOUT;
    let (mut answer, mut piece) = (Vec::new(), [0; 1024]);
    while !answer.windows(4).any(|end| end == b"\r\n\r\n")
        && answer.len() < MAX_ANSWER_BYTES
        && Instant::now() < end
    {
        let size = stream.read(&mut piece)?;
        if size == 0 {
            break;
        }
        answer.extend_from_slice(&piece[..size]);
    }
    Ok(answer)
}

fn parse_head(answer: &[u8]) -> Option<Answer> {
    let head = String::from_utf8_lossy(answer);
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    if !first.next()?.starts_with("HTTP/1.") {
        return None;
    }
    let status = first.next()?.parse().ok()?;
    let retry_after = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
        .and_then(|(_, seconds)| seconds.trim().parse().ok())
        .map(Duration::from_secs);
    Some(Answer {
        status,
        retry_after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_status_and_when_to_come_back() {
        let answer = |head: &str| parse_head(head.as_bytes());
        let created = answer("HTTP/1.1 201 Created\r\nLocation: https://x/\r\n\r\n").unwrap();
        assert_eq!((created.status, created.retry_after), (201, None));
        let busy =
            answer("HTTP/1.1 429 Too Many Requests\r\nretry-after: 120\r\n\r\nretry-after: 1")
                .unwrap();
        assert_eq!(
            (busy.status, busy.retry_after),
            (429, Some(Duration::from_secs(120)))
        );
        assert_eq!(answer("HTTP/1.0 410\r\n\r\n").unwrap().status, 410);
        let date = answer("HTTP/1.1 503 X\r\nRetry-After: Fri, 31 Dec 2027 23:59:59 GMT\r\n\r\n");
        assert_eq!(date.unwrap().retry_after, None);
        for head in [
            "",
            "\r\n\r\n",
            "HTTP/2 200",
            "SSH-2.0-OpenSSH_9.9",
            "HTTP/1.1 abc",
            "HTTP/1.1",
        ] {
            assert_eq!(answer(head), None, "{head}");
        }
    }
}
