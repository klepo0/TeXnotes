//! Sign in with GitHub (see `texnotes_git::github`): the TeXnotes GitHub
//! App, and the sign-in in progress.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use texnotes_git::github::{DeviceCode, GitHub, Login, Poll, Repository};
use texnotes_git::SyncError;

/// The TeXnotes GitHub App's client ID. Empty: Sign in with GitHub is not
/// offered, and sync takes an access token only.
pub const CLIENT_ID: &str = "";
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

/// The code being waited for, and the login once it came. The login stays
/// here until sync is set up with it (or the app quits).
#[derive(Default)]
struct SignIn {
    code: Option<(DeviceCode, Instant)>,
    login: Option<Login>,
}

static STATE: Mutex<SignIn> = Mutex::new(SignIn { code: None, login: None });
static CANCEL: AtomicBool = AtomicBool::new(false);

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

pub fn start() -> Result<DeviceCode, String> {
    let gh = github().ok_or("Sign in with GitHub is not available in this build")?;
    CANCEL.store(false, Ordering::SeqCst);
    let code = gh.start().map_err(text)?;
    STATE.lock().code = Some((code.clone(), Instant::now()));
    Ok(code)
}

/// Wait until the user entered the code on GitHub (or gave up).
pub fn wait() -> Result<SignedIn, String> {
    let gh = github().ok_or("Sign in with GitHub is not available in this build")?;
    let (code, started) = STATE.lock().code.clone().ok_or("no sign-in is in progress")?;
    let mut interval = code.interval.max(1);
    let deadline = started + Duration::from_secs(code.expires_in);
    loop {
        // Sleep in small steps, so Cancel is quick.
        let until = Instant::now() + Duration::from_secs(interval);
        while Instant::now() < until {
            if CANCEL.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if Instant::now() > deadline {
            return Err(text(SyncError::SignIn("the sign-in code ran out. Start again".into())));
        }
        match gh.poll(&code).map_err(text)? {
            Poll::Pending => {}
            Poll::SlowDown(s) => interval = s.max(interval + 5),
            Poll::Done(login) => {
                let repositories = gh.repositories(&login.access_token).map_err(text)?;
                let user = login.user.clone();
                let mut st = STATE.lock();
                st.code = None;
                st.login = Some(login);
                return Ok(SignedIn { user, repositories, install_url: install_url() });
            }
        }
    }
}

pub fn cancel() {
    CANCEL.store(true, Ordering::SeqCst);
    STATE.lock().code = None;
}

/// The repositories again, after the user gave TeXnotes more of them.
pub fn repositories() -> Result<SignedIn, String> {
    let gh = github().ok_or("Sign in with GitHub is not available in this build")?;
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
