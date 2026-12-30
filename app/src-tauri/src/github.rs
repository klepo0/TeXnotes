//! Sign in with GitHub (see `texnotes_git::github`): the TeXnotes GitHub
//! App, and the sign-in in progress.

use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use texnotes_git::github::{DeviceCode, GitHub, Login, Poll, Repository};
use texnotes_git::SyncError;

/// The TeXnotes GitHub App's client ID. Empty: Sign in with GitHub is not
/// offered, and sync takes an access token only.
pub const CLIENT_ID: &str = "Iv23lihRr11qvBfs930k";
/// The app's address name on GitHub (github.com/apps/<slug>).
pub const APP_SLUG: &str = "texnotes";

pub fn github() -> Option<GitHub> {
    // Debug builds can sign in against a stand-in for GitHub (end-to-end tests).
    #[cfg(debug_assertions)]
    if let Ok(base) = std::env::var("TEXNOTES_TEST_GITHUB") {
        return Some(GitHub { web: base.clone(), api: base, client_id: "Iv23test".into() });
    }
    (!CLIENT_ID.is_empty()).then(|| GitHub::new(CLIENT_ID))
}

/// Where the user picks the repositories TeXnotes may reach.
pub fn install_url() -> String {
    format!("https://github.com/apps/{APP_SLUG}/installations/new")
}

/// The sign-in in progress (one at a time: a new one or Cancel ends the
/// one before), and the login once it came. The login stays here until
/// sync is set up with it (or the app quits).
struct SignIn {
    /// Counts sign-ins: a wait whose number is no longer this one was
    /// given up, and its result is dropped.
    attempt: u64,
    code: Option<(DeviceCode, Instant)>,
    login: Option<Login>,
}

static STATE: Mutex<SignIn> = Mutex::new(SignIn { attempt: 0, code: None, login: None });

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    /// Pass to `wait`.
    pub attempt: u64,
    #[serde(flatten)]
    pub code: DeviceCode,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedIn {
    pub user: String,
    pub repositories: Vec<Repository>,
    pub install_url: String,
}

fn text(e: SyncError) -> String {
    e.to_string()
}

const UNAVAILABLE: &str = "Sign in with GitHub is not available in this build";
const GIVEN_UP: &str = "cancelled";

pub fn start() -> Result<Started, String> {
    start_with(&github().ok_or(UNAVAILABLE)?)
}

fn start_with(gh: &GitHub) -> Result<Started, String> {
    let attempt = {
        let mut st = STATE.lock();
        st.attempt += 1;
        st.code = None;
        st.attempt
    };
    let code = gh.start().map_err(text)?;
    let mut st = STATE.lock();
    if st.attempt != attempt {
        return Err(GIVEN_UP.into());
    }
    st.code = Some((code.clone(), Instant::now()));
    Ok(Started { attempt, code })
}

/// Wait until the user entered the code of sign-in `attempt` on GitHub.
pub fn wait(attempt: u64) -> Result<SignedIn, String> {
    wait_with(&github().ok_or(UNAVAILABLE)?, attempt)
}

fn current(attempt: u64) -> Result<(), String> {
    if STATE.lock().attempt == attempt { Ok(()) } else { Err(GIVEN_UP.into()) }
}

fn wait_with(gh: &GitHub, attempt: u64) -> Result<SignedIn, String> {
    let (code, started) = {
        let st = STATE.lock();
        if st.attempt != attempt {
            return Err(GIVEN_UP.into());
        }
        st.code.clone().ok_or("no sign-in is in progress")?
    };
    let mut interval = code.interval.max(1);
    let deadline = started + Duration::from_secs(code.expires_in);
    loop {
        // Sleep in small steps, so Cancel is quick.
        let until = Instant::now() + Duration::from_secs(interval);
        while Instant::now() < until {
            current(attempt)?;
            std::thread::sleep(Duration::from_millis(100));
        }
        if Instant::now() > deadline {
            return Err(text(SyncError::SignIn("the sign-in code ran out. Start again".into())));
        }
        let poll = gh.poll(&code).map_err(text);
        current(attempt)?;
        match poll? {
            Poll::Pending => {}
            Poll::SlowDown(s) => interval = s.max(interval + 5),
            Poll::Done(login) => {
                let repositories = gh.repositories(&login.access_token).map_err(text);
                let user = login.user.clone();
                let mut st = STATE.lock();
                // Given up (or started again) while GitHub answered.
                if st.attempt != attempt {
                    return Err(GIVEN_UP.into());
                }
                st.code = None;
                st.login = Some(login);
                return Ok(SignedIn { user, repositories: repositories?, install_url: install_url() });
            }
        }
    }
}

/// Give up the sign-in in progress.
pub fn cancel() {
    let mut st = STATE.lock();
    st.attempt += 1;
    st.code = None;
}

/// The repositories again, after the user gave TeXnotes more of them.
pub fn repositories() -> Result<SignedIn, String> {
    let gh = github().ok_or(UNAVAILABLE)?;
    let login = STATE.lock().login.clone().ok_or("sign in with GitHub first")?;
    let repositories = gh.repositories(&login.access_token).map_err(text)?;
    Ok(SignedIn { user: login.user, repositories, install_url: install_url() })
}

/// The login to set sync up with.
pub fn login() -> Option<Login> {
    STATE.lock().login.clone()
}

pub fn sign_out() {
    STATE.lock().login = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// GitHub's endpoints, with sign-in N handing out token aN; the first
    /// sign-in's answer comes late.
    fn server() -> GitHub {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let codes = std::sync::Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for s in l.incoming() {
                let mut s = s.unwrap();
                let codes = codes.clone();
                std::thread::spawn(move || {
                    let mut r = BufReader::new(s.try_clone().unwrap());
                    let mut line = String::new();
                    r.read_line(&mut line).unwrap();
                    let mut len = 0;
                    loop {
                        let mut h = String::new();
                        r.read_line(&mut h).unwrap();
                        if h.trim().is_empty() {
                            break;
                        }
                        if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                            len = v.trim().parse().unwrap();
                        }
                    }
                    let mut body = vec![0; len];
                    r.read_exact(&mut body).unwrap();
                    let body = String::from_utf8(body).unwrap();
                    let path = line.split_whitespace().nth(1).unwrap().split('?').next().unwrap().to_string();
                    let answer = match path.as_str() {
                        "/login/device/code" => {
                            let n = codes.fetch_add(1, Ordering::SeqCst) + 1;
                            format!(r#"{{"device_code":"dc{n}","user_code":"CODE-{n}","verification_uri":"https://github.com/login/device","expires_in":900,"interval":0}}"#)
                        }
                        "/login/oauth/access_token" => {
                            let n = if body.contains("device_code=dc1") { 1 } else { 2 };
                            if n == 1 {
                                std::thread::sleep(Duration::from_millis(800));
                            }
                            format!(r#"{{"access_token":"a{n}","expires_in":28800,"refresh_token":"r{n}"}}"#)
                        }
                        "/user" => r#"{"login":"someone"}"#.into(),
                        "/user/installations" => r#"{"installations":[]}"#.into(),
                        _ => "{}".into(),
                    };
                    let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}", answer.len());
                });
            }
        });
        GitHub { web: base.clone(), api: base, client_id: "Iv23test".into() }
    }

    #[test]
    fn a_sign_in_given_up_while_github_answers_is_dropped() {
        let gh = server();
        let first = start_with(&gh).unwrap();
        let g = gh.clone();
        let late = std::thread::spawn(move || wait_with(&g, first.attempt));
        // The first poll starts after a second and is answered 0.8 s later.
        std::thread::sleep(Duration::from_millis(1300));
        cancel();
        let second = start_with(&gh).unwrap();
        assert_eq!(second.code.user_code, "CODE-2");
        assert_eq!(late.join().unwrap().err().as_deref(), Some(GIVEN_UP));
        assert!(login().is_none());
        let done = wait_with(&gh, second.attempt).unwrap();
        assert_eq!(done.user, "someone");
        assert_eq!(login().unwrap().access_token, "a2");
        // The first one's wait cannot come back either.
        assert_eq!(wait_with(&gh, first.attempt).err().as_deref(), Some(GIVEN_UP));
    }
}
