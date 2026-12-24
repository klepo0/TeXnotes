//! Sign in with GitHub: the OAuth device flow of a GitHub App, and the
//! repositories the user let that app reach.
//!
//! The device flow suits a desktop or phone app: it needs no client secret
//! and no web page of its own. The app shows a short code, the user enters
//! it at github.com/login/device, and the app gets a user access token. A
//! GitHub App's tokens expire after eight hours and come with a refresh
//! token (six months); tokens from the device flow can be refreshed without
//! a client secret. The token can only reach the repositories where the
//! user installed the app, and only their contents.

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::SyncError;

const TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = concat!("TeXnotes/", env!("CARGO_PKG_VERSION"));

/// Where GitHub is; other addresses only in tests.
#[derive(Debug, Clone)]
pub struct GitHub {
    /// github.com: sign-in and tokens.
    pub web: String,
    /// api.github.com
    pub api: String,
    /// The GitHub App's client ID (`Iv23…`).
    pub client_id: String,
}

impl GitHub {
    pub fn new(client_id: &str) -> GitHub {
        GitHub { web: default_web(), api: default_api(), client_id: client_id.into() }
    }
}

/// A sign-in that is waiting for the user to enter `user_code`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct DeviceCode {
    #[serde(skip_serializing)]
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// Seconds the code is good for.
    pub expires_in: u64,
    /// Seconds to wait between polls.
    pub interval: u64,
}

/// A signed-in user's tokens, kept with the sync settings.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    pub client_id: String,
    /// github.com, or another address in tests.
    #[serde(default = "default_web")]
    pub web: String,
    /// api.github.com, or another address in tests.
    #[serde(default = "default_api")]
    pub api: String,
    /// The GitHub user name.
    #[serde(default)]
    pub user: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    /// Unix seconds; 0 for a token that does not expire.
    #[serde(default)]
    pub expires_at: i64,
    /// Unix seconds; 0 when unknown.
    #[serde(default)]
    pub refresh_expires_at: i64,
}

fn default_web() -> String {
    "https://github.com".into()
}

fn default_api() -> String {
    "https://api.github.com".into()
}

impl Login {
    /// The GitHub this login is for.
    pub fn github(&self) -> GitHub {
        GitHub { web: self.web.clone(), api: self.api.clone(), client_id: self.client_id.clone() }
    }

    /// Whether the access token runs out within five minutes.
    pub fn expiring(&self, now: i64) -> bool {
        self.expires_at != 0 && now + 300 >= self.expires_at
    }
}

/// What one poll of a device sign-in gave.
#[derive(Debug)]
pub enum Poll {
    /// The user has not entered the code yet: poll again after `interval`.
    Pending,
    /// Polling too fast: wait this many seconds between polls from now on.
    SlowDown(u64),
    Done(Login),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    /// owner/name
    pub full_name: String,
    /// The HTTPS address to clone.
    pub url: String,
    pub default_branch: String,
    pub private: bool,
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    refresh_token_expires_in: Option<i64>,
    error: Option<String>,
    error_description: Option<String>,
    interval: Option<u64>,
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .user_agent(USER_AGENT)
        .timeout_global(Some(TIMEOUT))
        .build()
        .into()
}

fn network(e: ureq::Error) -> SyncError {
    SyncError::Network(e.to_string())
}

impl GitHub {
    fn post_form(&self, path: &str, form: &[(&str, &str)]) -> Result<TokenAnswer, SyncError> {
        let mut resp = agent()
            .post(format!("{}{path}", self.web))
            .header("Accept", "application/json")
            .send_form(form.iter().copied())
            .map_err(network)?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(network)?;
        serde_json::from_str(&body).map_err(|_| SyncError::SignIn(format!("GitHub answered {status} to the sign-in")))
    }

    fn login(&self, a: TokenAnswer, user: String) -> Result<Login, SyncError> {
        let t = now();
        let access_token = a.access_token.filter(|t| !t.is_empty()).ok_or(SyncError::Unauthorized)?;
        Ok(Login {
            client_id: self.client_id.clone(),
            web: self.web.clone(),
            api: self.api.clone(),
            user,
            access_token,
            refresh_token: a.refresh_token.unwrap_or_default(),
            expires_at: a.expires_in.filter(|s| *s > 0).map_or(0, |s| t + s),
            refresh_expires_at: a.refresh_token_expires_in.filter(|s| *s > 0).map_or(0, |s| t + s),
        })
    }

    /// Start a sign-in: the code for the user to enter.
    pub fn start(&self) -> Result<DeviceCode, SyncError> {
        let mut resp = agent()
            .post(format!("{}/login/device/code", self.web))
            .header("Accept", "application/json")
            .send_form([("client_id", self.client_id.as_str())])
            .map_err(network)?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(network)?;
        serde_json::from_str::<DeviceCode>(&body).map_err(|_| {
            if body.contains("device_flow_disabled") {
                SyncError::SignIn("this GitHub App does not have device sign-in turned on".into())
            } else {
                SyncError::SignIn(format!("GitHub answered {status} to the sign-in"))
            }
        })
    }

    /// Ask once whether the user has entered the code.
    pub fn poll(&self, code: &DeviceCode) -> Result<Poll, SyncError> {
        let a = self.post_form(
            "/login/oauth/access_token",
            &[
                ("client_id", &self.client_id),
                ("device_code", &code.device_code),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ],
        )?;
        match a.error.as_deref() {
            None => {
                let mut login = self.login(a, String::new())?;
                login.user = self.user(&login.access_token)?;
                Ok(Poll::Done(login))
            }
            Some("authorization_pending") => Ok(Poll::Pending),
            Some("slow_down") => Ok(Poll::SlowDown(a.interval.unwrap_or(code.interval + 5))),
            Some("expired_token") => Err(SyncError::SignIn("the sign-in code ran out. Start again".into())),
            Some("access_denied") => Err(SyncError::SignIn("the sign-in was cancelled on GitHub".into())),
            Some(e) => Err(SyncError::SignIn(a.error_description.unwrap_or_else(|| e.to_string()))),
        }
    }

    /// A new access token for `login`.
    pub fn refresh(&self, login: &Login) -> Result<Login, SyncError> {
        if login.refresh_token.is_empty() {
            return Err(SyncError::SignedOut);
        }
        let a = self.post_form(
            "/login/oauth/access_token",
            &[("client_id", &self.client_id), ("grant_type", "refresh_token"), ("refresh_token", &login.refresh_token)],
        )?;
        if a.error.is_some() {
            // bad_refresh_token: expired or revoked; signing in again helps.
            return Err(SyncError::SignedOut);
        }
        self.login(a, login.user.clone())
    }

    fn get(&self, token: &str, path: &str) -> Result<serde_json::Value, SyncError> {
        let mut resp = agent()
            .get(format!("{}{path}", self.api))
            .header("Accept", "application/vnd.github+json")
            .header("Authorization", &format!("Bearer {token}"))
            .header("X-GitHub-Api-Version", "2022-11-28")
            .call()
            .map_err(network)?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(network)?;
        match status {
            200 => serde_json::from_str(&body).map_err(|e| SyncError::Network(format!("GitHub's answer was unreadable: {e}"))),
            401 | 403 => Err(SyncError::Unauthorized),
            _ => Err(SyncError::SignIn(format!("GitHub answered {status}"))),
        }
    }

    /// The signed-in user's name.
    pub fn user(&self, token: &str) -> Result<String, SyncError> {
        Ok(self.get(token, "/user")?["login"].as_str().unwrap_or_default().to_string())
    }

    /// The repositories the user installed the app on, sorted by name.
    pub fn repositories(&self, token: &str) -> Result<Vec<Repository>, SyncError> {
        let mut out = Vec::new();
        let inst = self.get(token, "/user/installations?per_page=100")?;
        for i in inst["installations"].as_array().into_iter().flatten() {
            let Some(id) = i["id"].as_u64() else { continue };
            for page in 1..=20 {
                let v = self.get(token, &format!("/user/installations/{id}/repositories?per_page=100&page={page}"))?;
                let repos = v["repositories"].as_array().cloned().unwrap_or_default();
                for r in &repos {
                    out.push(Repository {
                        full_name: r["full_name"].as_str().unwrap_or_default().into(),
                        url: r["html_url"].as_str().unwrap_or_default().into(),
                        default_branch: r["default_branch"].as_str().unwrap_or("main").into(),
                        private: r["private"].as_bool().unwrap_or(false),
                    });
                }
                if repos.len() < 100 {
                    break;
                }
            }
        }
        out.sort_by_key(|r| r.full_name.to_lowercase());
        out.dedup_by(|a, b| a.full_name == b.full_name);
        Ok(out)
    }
}

pub(crate) fn unix_now() -> i64 {
    now()
}
