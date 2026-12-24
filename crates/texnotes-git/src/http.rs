//! Git's smart HTTP protocol over ureq, registered with libgit2 for
//! `https://` and `http://` remotes.
//!
//! libgit2 is built without its own HTTPS support (that would need OpenSSL
//! on Linux and Android), so every request goes through here, with rustls
//! and the public certificate authorities, as Cairn's sync did. The access
//! token goes in an `Authorization` header and never into a URL or the
//! repository's configuration. libgit2 runs a fetch or push on the calling
//! thread, so the engine hands the token over in a thread-local [`Context`]
//! for the time of the call ([`with_context`]).

use std::cell::RefCell;
use std::io::{self, Read, Write};
use std::sync::{Arc, Once};
use std::time::Duration;

use base64::Engine as _;
use git2::transport::{Service, SmartSubtransport, SmartSubtransportStream, Transport};

/// For finding the host and opening the connection (TLS included).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// For the host to start answering once it has the whole request.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(90);
const USER_AGENT: &str = concat!("git/2.0 (TeXnotes ", env!("CARGO_PKG_VERSION"), ")");

/// What one fetch or push needs: the HTTP client, the token and a way to
/// tell that the user gave up.
pub(crate) struct Context {
    agent: ureq::Agent,
    auth: Option<String>,
    cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Context {
    pub(crate) fn new(token: &str, cancelled: Arc<dyn Fn() -> bool + Send + Sync>) -> Context {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .user_agent(USER_AGENT)
            .timeout_resolve(Some(CONNECT_TIMEOUT))
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(ANSWER_TIMEOUT))
            .build();
        let token = token.trim();
        // GitHub takes any user name with a token as the password; this is
        // the one its own tools send.
        let auth = (!token.is_empty())
            .then(|| format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"))));
        Context { agent: config.into(), auth, cancelled }
    }
}

/// Why the last request of this thread failed, in more detail than the
/// libgit2 error that carries it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Failure {
    Cancelled,
    /// 401 or 403.
    Refused(u16),
    /// 404: no repository there, or one the token cannot see.
    NotFound,
    /// Something answered that is not a Git server.
    NotGit,
    Status(u16),
    Network(String),
}

thread_local! {
    static CONTEXT: RefCell<Option<Arc<Context>>> = const { RefCell::new(None) };
    static FAILURE: RefCell<Option<Failure>> = const { RefCell::new(None) };
}

/// Run `f` (a fetch, push or listing) with `ctx` for its requests. Returns
/// what `f` returned and why a request failed, if one did.
pub(crate) fn with_context<T>(ctx: &Arc<Context>, f: impl FnOnce() -> T) -> (T, Option<Failure>) {
    register();
    FAILURE.with(|e| e.borrow_mut().take());
    CONTEXT.with(|c| *c.borrow_mut() = Some(ctx.clone()));
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            CONTEXT.with(|c| c.borrow_mut().take());
        }
    }
    let reset = Reset;
    let out = f();
    drop(reset);
    (out, FAILURE.with(|e| e.borrow_mut().take()))
}

fn fail(f: Failure) -> io::Error {
    let text = match &f {
        Failure::Cancelled => "cancelled".to_string(),
        Failure::Refused(code) => format!("the server refused access (HTTP {code})"),
        Failure::NotFound => "repository not found".to_string(),
        Failure::NotGit => "not a Git repository".to_string(),
        Failure::Status(code) => format!("the server answered HTTP {code}"),
        Failure::Network(m) => m.clone(),
    };
    FAILURE.with(|e| *e.borrow_mut() = Some(f));
    io::Error::other(text)
}

fn register() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        for scheme in ["https", "http"] {
            // Safety: called once, before any remote of this process is used
            // (every fetch and push goes through `with_context`), as
            // `register` requires.
            if let Err(e) = unsafe { git2::transport::register(scheme, factory) } {
                log::error!("cannot register the {scheme} transport: {e}");
            }
        }
    });
}

fn factory<'r>(remote: &'r git2::Remote<'_>) -> Result<Transport<'r>, git2::Error> {
    Transport::smart(remote, true, Http)
}

struct Http;

impl SmartSubtransport for Http {
    fn action(&self, url: &str, action: Service) -> Result<Box<dyn SmartSubtransportStream>, git2::Error> {
        let ctx = CONTEXT
            .with(|c| c.borrow().clone())
            .ok_or_else(|| git2::Error::from_str("internal error: Git request outside a sync"))?;
        let base = url.trim_end_matches('/');
        let (method, url, service, post) = match action {
            Service::UploadPackLs => ("GET", format!("{base}/info/refs?service=git-upload-pack"), "git-upload-pack", false),
            Service::ReceivePackLs => ("GET", format!("{base}/info/refs?service=git-receive-pack"), "git-receive-pack", false),
            Service::UploadPack => ("POST", format!("{base}/git-upload-pack"), "git-upload-pack", true),
            Service::ReceivePack => ("POST", format!("{base}/git-receive-pack"), "git-receive-pack", true),
        };
        Ok(Box::new(Stream { ctx, method, url, service, post, body: Vec::new(), reader: None }))
    }

    fn close(&self) -> Result<(), git2::Error> {
        Ok(())
    }
}

struct Stream {
    ctx: Arc<Context>,
    method: &'static str,
    url: String,
    service: &'static str,
    post: bool,
    /// The request body, sent at the first read.
    body: Vec<u8>,
    reader: Option<Box<dyn Read + Send>>,
}

impl Stream {
    fn send(&mut self) -> io::Result<Box<dyn Read + Send>> {
        if (self.ctx.cancelled)() {
            return Err(fail(Failure::Cancelled));
        }
        let agent = &self.ctx.agent;
        let sent = if self.post {
            let mut req = agent
                .post(&self.url)
                .header("Content-Type", format!("application/x-{}-request", self.service))
                .header("Accept", format!("application/x-{}-result", self.service));
            if let Some(a) = &self.ctx.auth {
                req = req.header("Authorization", a);
            }
            req.send(&self.body[..])
        } else {
            let mut req = agent.get(&self.url);
            if let Some(a) = &self.ctx.auth {
                req = req.header("Authorization", a);
            }
            req.call()
        };
        log::debug!("git {} {}", self.method, redact(&self.url));
        let resp = sent.map_err(|e| fail(Failure::Network(network_text(e))))?;
        let status = resp.status().as_u16();
        match status {
            200 => {}
            401 | 403 => return Err(fail(Failure::Refused(status))),
            404 => return Err(fail(Failure::NotFound)),
            _ => return Err(fail(Failure::Status(status))),
        }
        let kind = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        let want = if self.post { format!("application/x-{}-result", self.service) } else { format!("application/x-{}-advertisement", self.service) };
        if !kind.starts_with(&want) {
            return Err(fail(Failure::NotGit));
        }
        Ok(Box::new(resp.into_body().into_reader()))
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.reader.is_none() {
            self.reader = Some(self.send()?);
        }
        if (self.ctx.cancelled)() {
            return Err(fail(Failure::Cancelled));
        }
        self.reader.as_mut().unwrap().read(buf).map_err(|e| fail(Failure::Network(e.to_string())))
    }
}

impl Write for Stream {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.reader.is_some() {
            return Err(io::Error::other("internal error: request written after the answer was read"));
        }
        self.body.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A URL without user name or password, for logs and messages.
pub(crate) fn redact(url: &str) -> String {
    match url.split_once("://") {
        Some((scheme, rest)) => match rest.split_once('/') {
            Some((host, path)) => format!("{scheme}://{}/{path}", host.rsplit('@').next().unwrap_or(host)),
            None => format!("{scheme}://{}", rest.rsplit('@').next().unwrap_or(rest)),
        },
        None => url.to_string(),
    }
}

/// [`crate::SyncError::Network`] text of a server that did not answer in time.
pub const TIMED_OUT: &str = "the server did not answer in time";

/// A failed request in words the user can act on.
fn network_text(e: ureq::Error) -> String {
    use std::io::ErrorKind as K;
    use ureq::Error as E;
    match e {
        E::Http(_) | E::BadUri(_) => "the repository URL must start with https://".into(),
        E::HostNotFound => "no server with that name was found".into(),
        E::Timeout(_) => TIMED_OUT.into(),
        E::Io(io) => match io.kind() {
            K::ConnectionRefused => "the connection was refused".into(),
            K::TimedOut => TIMED_OUT.into(),
            K::NetworkUnreachable | K::HostUnreachable | K::NetworkDown => "no network connection".into(),
            _ => cairn_core::error::os_text(&io),
        },
        e => e.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_lose_their_credentials() {
        assert_eq!(redact("https://user:secret@github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(redact("https://github.com/a/b"), "https://github.com/a/b");
        assert_eq!(redact("https://tok@example.org"), "https://example.org");
    }

    #[test]
    fn the_token_goes_into_basic_auth() {
        let c = Context::new(" abc ", Arc::new(|| false));
        let expect = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode("x-access-token:abc"));
        assert_eq!(c.auth.as_deref(), Some(expect.as_str()));
        assert!(Context::new("", Arc::new(|| false)).auth.is_none());
    }
}
