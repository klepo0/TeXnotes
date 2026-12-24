//! Sign in with GitHub against a small stand-in for github.com and
//! api.github.com.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use cairn_core::{StdFs, TrashMode, Vault};
use tempfile::TempDir;
use texnotes_git::github::{GitHub, Login, Poll};
use texnotes_git::{GitEngine, GitSettings, SyncError};

/// Requests seen, as "METHOD path body".
type Log = Arc<Mutex<Vec<String>>>;

/// Serves the GitHub endpoints TeXnotes uses. The first token poll is
/// pending; refresh tokens other than "r1" are refused.
fn server() -> (String, Log) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let log: Log = Arc::default();
    let seen = log.clone();
    let polls = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            let (mut len, mut auth) = (0, String::new());
            loop {
                let mut h = String::new();
                r.read_line(&mut h).unwrap();
                if h.trim().is_empty() {
                    break;
                }
                let lower = h.to_ascii_lowercase();
                if let Some(v) = lower.strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                if lower.starts_with("authorization:") {
                    auth = h["authorization:".len()..].trim().to_string();
                }
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).unwrap();
            let body = String::from_utf8(body).unwrap();
            let mut parts = line.split_whitespace();
            let (method, path) = (parts.next().unwrap().to_string(), parts.next().unwrap().to_string());
            seen.lock().unwrap().push(format!("{method} {path} {body}"));
            let ok_token = auth == "Bearer t1" || auth == "Bearer t2";
            let (status, answer) = match path.split('?').next().unwrap() {
                "/login/device/code" => (200, r#"{"device_code":"dc","user_code":"ABCD-1234","verification_uri":"https://github.com/login/device","expires_in":900,"interval":0}"#.to_string()),
                "/login/oauth/access_token" if body.contains("device_code") => {
                    if polls.fetch_add(1, Ordering::SeqCst) == 0 {
                        (200, r#"{"error":"authorization_pending"}"#.into())
                    } else {
                        (200, r#"{"access_token":"t1","expires_in":28800,"refresh_token":"r1","refresh_token_expires_in":15897600,"token_type":"bearer"}"#.into())
                    }
                }
                "/login/oauth/access_token" if body.contains("refresh_token=r1") => {
                    (200, r#"{"access_token":"t2","expires_in":28800,"refresh_token":"r2","refresh_token_expires_in":15897600}"#.into())
                }
                "/login/oauth/access_token" => (200, r#"{"error":"bad_refresh_token"}"#.into()),
                _ if !ok_token => (401, r#"{"message":"Bad credentials"}"#.into()),
                "/user" => (200, r#"{"login":"someone"}"#.into()),
                "/user/installations" => (200, r#"{"total_count":2,"installations":[{"id":1},{"id":2}]}"#.into()),
                "/user/installations/1/repositories" => (200, r#"{"repositories":[{"full_name":"someone/notes","html_url":"https://github.com/someone/notes","default_branch":"main","private":true}]}"#.into()),
                "/user/installations/2/repositories" => (200, r#"{"repositories":[{"full_name":"group/Algebra","html_url":"https://github.com/group/Algebra","default_branch":"trunk","private":false}]}"#.into()),
                _ => (404, "{}".into()),
            };
            let _ = write!(s, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}", answer.len());
        }
    });
    (base, log)
}

fn github(base: &str) -> GitHub {
    GitHub { web: base.into(), api: base.into(), client_id: "Iv23test".into() }
}

#[test]
fn device_sign_in_and_repositories() {
    let (base, log) = server();
    let gh = github(&base);
    let code = gh.start().unwrap();
    assert_eq!(code.user_code, "ABCD-1234");
    assert!(matches!(gh.poll(&code).unwrap(), Poll::Pending));
    let Poll::Done(login) = gh.poll(&code).unwrap() else { panic!("not signed in") };
    assert_eq!((login.user.as_str(), login.access_token.as_str(), login.refresh_token.as_str()), ("someone", "t1", "r1"));
    assert!(login.expires_at > 0 && !login.expiring(login.expires_at - 3600));
    let repos = gh.repositories(&login.access_token).unwrap();
    let names: Vec<_> = repos.iter().map(|r| (r.full_name.as_str(), r.default_branch.as_str())).collect();
    assert_eq!(names, [("group/Algebra", "trunk"), ("someone/notes", "main")]);
    // No client secret is ever sent.
    assert!(log.lock().unwrap().iter().all(|r| !r.contains("client_secret")));
    assert!(log.lock().unwrap().iter().any(|r| r.contains("client_id=Iv23test")));
}

#[test]
fn a_refused_refresh_asks_to_sign_in_again() {
    let (base, _) = server();
    let gh = github(&base);
    let login = Login { client_id: "Iv23test".into(), web: base.clone(), api: base, refresh_token: "old".into(), ..Default::default() };
    assert!(matches!(gh.refresh(&login), Err(SyncError::SignedOut)));
    assert!(matches!(gh.repositories("nope"), Err(SyncError::Unauthorized)));
}

#[test]
fn sync_refreshes_a_token_that_runs_out() {
    let (base, log) = server();
    let tmp = TempDir::new().unwrap();
    let remote = tmp.path().join("remote.git");
    git2::Repository::init_bare(&remote).unwrap();
    let root = tmp.path().join("nb");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.md"), "a\n").unwrap();
    let vault = Arc::new(Vault::open(Arc::new(StdFs::new(&root, TrashMode::Vault).unwrap())).unwrap());
    let login = Login {
        client_id: "Iv23test".into(),
        web: base.clone(),
        api: base,
        user: "someone".into(),
        access_token: "t1".into(),
        refresh_token: "r1".into(),
        expires_at: 1, // long gone
        refresh_expires_at: 0,
    };
    let settings = GitSettings {
        url: remote.to_string_lossy().into(),
        branch: "main".into(),
        token: "t1".into(),
        device: "laptop".into(),
        github: Some(login),
    };
    let dir = tmp.path().join("state");
    let mut e = GitEngine::connect(vault.clone(), &dir, settings, Arc::new(|| false)).unwrap();
    e.sync().unwrap();
    assert!(log.lock().unwrap().iter().any(|r| r.contains("grant_type=refresh_token")));
    assert_eq!(e.settings().token, "t2");
    // Kept for the next start.
    let again = GitEngine::load(vault, &dir, Arc::new(|| false)).unwrap().unwrap();
    let kept = again.settings().github.clone().unwrap();
    assert_eq!((again.settings().token.as_str(), kept.refresh_token.as_str()), ("t2", "r2"));
}
