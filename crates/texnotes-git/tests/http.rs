//! Sync over Git's smart HTTP protocol, against `git http-backend` behind a
//! small HTTP server that wants a token, as GitHub does.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;

use base64::Engine as _;
use cairn_core::{StdFs, TrashMode, Vault};
use tempfile::TempDir;
use texnotes_git::{GitEngine, GitSettings, SyncError};

const TOKEN: &str = "test-token";

fn git_available() -> bool {
    Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// Serve the bare repositories under `root` over HTTP on a free port.
fn serve(root: &Path) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let root = root.to_path_buf();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { continue };
            let root = root.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(conn.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut parts = line.split_whitespace();
                let (method, target) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
                let (mut length, mut kind, mut auth) = (0usize, String::new(), String::new());
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    let h = h.trim_end();
                    if h.is_empty() {
                        break;
                    }
                    let (k, v) = h.split_once(':').unwrap();
                    match k.to_ascii_lowercase().as_str() {
                        "content-length" => length = v.trim().parse().unwrap(),
                        "content-type" => kind = v.trim().to_string(),
                        "authorization" => auth = v.trim().to_string(),
                        _ => {}
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let want = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{TOKEN}")));
                if auth != want {
                    let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    return;
                }
                let (path, query) = target.split_once('?').unwrap_or((&target, ""));
                let mut child = Command::new("git")
                    .arg("http-backend")
                    .env("GIT_PROJECT_ROOT", &root)
                    .env("GIT_HTTP_EXPORT_ALL", "1")
                    .env("REMOTE_USER", "tester")
                    .env("REQUEST_METHOD", &method)
                    .env("PATH_INFO", path)
                    .env("QUERY_STRING", query)
                    .env("CONTENT_TYPE", &kind)
                    .env("CONTENT_LENGTH", length.to_string())
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap();
                child.stdin.take().unwrap().write_all(&body).unwrap();
                let out = child.wait_with_output().unwrap().stdout;
                let split = out.windows(4).position(|w| w == b"\r\n\r\n").map(|i| (i, 4)).or_else(|| out.windows(2).position(|w| w == b"\n\n").map(|i| (i, 2))).unwrap();
                let head = String::from_utf8_lossy(&out[..split.0]).to_string();
                let mut status = "200 OK".to_string();
                let mut headers = String::new();
                for h in head.lines() {
                    match h.split_once(':') {
                        Some((k, v)) if k.eq_ignore_ascii_case("status") => status = v.trim().to_string(),
                        _ => headers.push_str(&format!("{h}\r\n")),
                    }
                }
                let body = &out[split.0 + split.1..];
                let _ = conn.write_all(format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
                let _ = conn.write_all(body);
            });
        }
    });
    port
}

fn never() -> Arc<dyn Fn() -> bool + Send + Sync> {
    Arc::new(|| false)
}

fn engine(tmp: &TempDir, name: &str, url: &str, token: &str) -> (std::path::PathBuf, GitEngine) {
    let root = tmp.path().join(name);
    std::fs::create_dir_all(&root).unwrap();
    let vault = Arc::new(Vault::open(Arc::new(StdFs::new(&root, TrashMode::Vault).unwrap())).unwrap());
    let settings = GitSettings { url: url.into(), branch: "main".into(), token: token.into(), device: name.into(), github: None };
    (root, GitEngine::connect(vault, &tmp.path().join(format!("{name}-state")), settings, never()).unwrap())
}

#[test]
fn sync_over_http_with_a_token() {
    if !git_available() {
        eprintln!("git is not installed; skipped");
        return;
    }
    let tmp = TempDir::new().unwrap();
    let repos = tmp.path().join("srv");
    // HEAD on main, as GitHub has it.
    git2::Repository::init_opts(repos.join("notes.git"), git2::RepositoryInitOptions::new().bare(true).initial_head("main").unwrap()).unwrap();
    let port = serve(&repos);
    let url = format!("http://127.0.0.1:{port}/notes.git");

    // An empty repository has no default branch yet.
    let s = |token: &str| GitSettings { url: url.clone(), branch: String::new(), token: token.into(), device: "x".into(), github: None };
    assert_eq!(GitEngine::probe(&s(TOKEN), never()).unwrap(), None);
    assert!(matches!(GitEngine::probe(&s("wrong"), never()), Err(SyncError::Unauthorized)));
    let missing = GitSettings { url: format!("http://127.0.0.1:{port}/nothing.git"), ..s(TOKEN) };
    assert!(GitEngine::probe(&missing, never()).is_err());

    let (a_root, mut a) = engine(&tmp, "laptop", &url, TOKEN);
    std::fs::write(a_root.join("n.md"), "hello\n").unwrap();
    let r = a.sync().unwrap();
    assert_eq!(r.pushed, 1);
    assert_eq!(GitEngine::probe(&s(TOKEN), never()).unwrap().as_deref(), Some("main"));

    let (b_root, mut b) = engine(&tmp, "phone", &url, TOKEN);
    b.sync().unwrap();
    assert_eq!(std::fs::read_to_string(b_root.join("n.md")).unwrap(), "hello\n");
    std::fs::write(b_root.join("n.md"), "hello\nfrom the phone\n").unwrap();
    b.sync().unwrap();
    a.sync().unwrap();
    assert_eq!(std::fs::read_to_string(a_root.join("n.md")).unwrap(), "hello\nfrom the phone\n");

    // A wrong token: nothing is sent, and the error says why.
    let (_, mut c) = engine(&tmp, "tablet", &url, "wrong");
    assert!(matches!(c.sync(), Err(SyncError::Unauthorized)));
}

#[test]
fn cancel_stops_a_sync() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("n");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("n.md"), "x\n").unwrap();
    let vault = Arc::new(Vault::open(Arc::new(StdFs::new(&root, TrashMode::Vault).unwrap())).unwrap());
    // Nothing listens there; the cancel is seen before any request.
    let settings = GitSettings { url: "http://127.0.0.1:9/x.git".into(), branch: "main".into(), token: String::new(), device: "d".into(), github: None };
    let mut e = GitEngine::connect(vault, &tmp.path().join("state"), settings, Arc::new(|| true)).unwrap();
    assert!(matches!(e.sync(), Err(SyncError::Cancelled)));
}
