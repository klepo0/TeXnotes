//! Runs Git sync for the open vault in a background thread and reports
//! status to the UI (`sync-status` events). Vault changes made by sync,
//! also by a sync that failed later, are emitted as `sync-changed` so open
//! notes and the tree update. Both events name the vault they are for: a
//! sync still finishes after the user switched to another vault.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cairn_core::{Change, Vault};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use texnotes_git::{GitEngine, GitSettings, Skipped, SyncError};

/// How often to sync when nothing happens locally.
const INTERVAL: Duration = Duration::from_secs(60);
/// Wait this long after a local change before syncing (to batch typing).
/// Longer than Cairn's 4 s: each sync is a commit.
const DEBOUNCE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// The vault this is for (as `open_vault` returned it).
    pub root: String,
    pub configured: bool,
    /// "off", "idle", "syncing" or "error"
    pub state: String,
    /// The repository's address.
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub device: Option<String>,
    /// The GitHub user, when signed in with GitHub.
    pub github_user: Option<String>,
    /// Unix milliseconds.
    pub last_sync: Option<i64>,
    pub last_error: Option<String>,
    pub last_pulled: usize,
    pub last_pushed: usize,
    /// Conflict copies created by recent syncs that are still there
    /// (newest first).
    pub conflicts: Vec<String>,
    /// Files the last successful sync left out, and why.
    pub skipped: Vec<Skipped>,
}

#[derive(Serialize, Clone)]
struct SyncChanges<'a> {
    root: &'a str,
    changes: &'a [Change],
}

struct Inner {
    engine: Option<GitEngine>,
    status: SyncStatus,
}

pub struct SyncManager {
    inner: Mutex<Inner>,
    /// Serializes sync runs on this vault's state folder, also with the
    /// manager it had before being opened again (see `run_lock`).
    running: Arc<Mutex<()>>,
    wake: Condvar,
    poked: Mutex<Option<Instant>>,
    app: AppHandle,
    dir: PathBuf,
    vault: Arc<Vault>,
    root: String,
    stopped: Mutex<bool>,
    /// Gives up the running sync or setup.
    cancel: Arc<Cancel>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Folder for one vault's sync state, keyed by the vault's location. Not
/// Cairn's `sync/` folder: a notebook set up for Cairn's server sync starts
/// with sync off.
pub fn state_dir(app_data: &std::path::Path, vault_root: &str) -> PathBuf {
    let h = blake3_hex(vault_root.as_bytes());
    app_data.join("git-sync").join(&h[..16])
}

fn blake3_hex(b: &[u8]) -> String {
    cairn_core::index::hash_hex(&cairn_core::index::hash_bytes(b))
}

/// The lock for sync runs on one state folder, shared by every manager of
/// that folder: when a vault is opened again while it syncs, the stopped
/// manager's sync ends before the new manager's starts.
fn run_lock(dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
    LOCKS.lock().entry(dir.to_path_buf()).or_default().clone()
}

impl SyncManager {
    pub fn new(app: AppHandle, vault: Arc<Vault>, dir: PathBuf, root: String) -> Arc<SyncManager> {
        let cancel = Arc::new(Cancel::default());
        let engine = match load_engine(vault.clone(), &dir, &cancel) {
            Ok(e) => e,
            Err(e) => {
                log::warn!("sync state unreadable: {e}");
                None
            }
        };
        let mut status = SyncStatus { state: "off".into(), ..Default::default() };
        if let Some(e) = &engine {
            fill_settings(&mut status, e.settings());
            status.state = "idle".into();
            status.conflicts = read_conflicts(&dir);
        }
        let m = Arc::new(SyncManager {
            inner: Mutex::new(Inner { engine, status }),
            running: run_lock(&dir),
            wake: Condvar::new(),
            poked: Mutex::new(None),
            app,
            dir,
            vault,
            root,
            stopped: Mutex::new(false),
            cancel,
        });
        let bg = m.clone();
        std::thread::Builder::new()
            .name("texnotes-sync".into())
            .spawn(move || bg.run_loop())
            .expect("cannot start sync thread");
        m
    }

    pub fn status(&self) -> SyncStatus {
        let mut st = self.inner.lock().status.clone();
        st.root = self.root.clone();
        // A conflict copy the user deleted or renamed is dealt with.
        let index = self.vault.index();
        st.conflicts.retain(|c| index.entry(c).is_some());
        st
    }

    /// Send an event to the UI, unless this vault was closed meanwhile.
    fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) {
        let stopped = self.stopped.lock();
        if !*stopped {
            let _ = self.app.emit(event, payload);
        }
    }

    fn emit_status(&self) {
        self.emit("sync-status", self.status());
    }

    /// Note a local change; a sync follows shortly.
    pub fn poke(&self) {
        let mut p = self.poked.lock();
        *p = Some(Instant::now());
        self.wake.notify_all();
    }

    pub fn stop(&self) {
        *self.stopped.lock() = true;
        let _p = self.poked.lock();
        self.wake.notify_all();
    }

    fn run_loop(self: Arc<Self>) {
        // First sync shortly after opening the vault.
        let mut next = Instant::now() + Duration::from_secs(2);
        loop {
            {
                let mut p = self.poked.lock();
                loop {
                    if *self.stopped.lock() {
                        return;
                    }
                    let due = match *p {
                        Some(t) => next.min(t + DEBOUNCE),
                        None => next,
                    };
                    let now = Instant::now();
                    if now >= due {
                        break;
                    }
                    self.wake.wait_for(&mut p, due - now);
                }
                *p = None;
            }
            if self.inner.lock().engine.is_some() {
                self.sync_now(false);
            }
            next = Instant::now() + INTERVAL;
        }
    }

    /// Run one sync now (blocking). Safe to call from any thread. `ask`:
    /// the user started it, so Android may ask for the local network
    /// permission (for a Git server on the local network).
    pub fn sync_now(&self, ask: bool) -> SyncStatus {
        let _run = self.running.lock();
        // A newer manager has the vault now.
        if *self.stopped.lock() {
            return self.status();
        }
        // A cancel from before was meant for an earlier sync or setup.
        self.cancel.reset();
        self.run_sync(ask)
    }

    /// One sync, with `running` held.
    fn run_sync(&self, ask: bool) -> SyncStatus {
        let mut engine = {
            let mut inner = self.inner.lock();
            let Some(e) = inner.engine.take() else {
                drop(inner);
                return self.status();
            };
            inner.status.state = "syncing".into();
            e
        };
        self.emit_status();
        let result = self.local_network(&engine.settings().url, ask).and_then(|()| engine.sync()).map_err(|e| self.explain(e));
        // A sync that failed may have changed the vault before it did: open
        // notes follow those changes too.
        let failed_changes = if result.is_err() { engine.take_changes() } else { Vec::new() };
        {
            let mut inner = self.inner.lock();
            // Turned off while syncing: the status says so already.
            if inner.status.configured {
                match &result {
                    Ok(r) => {
                        inner.status.state = "idle".into();
                        inner.status.last_sync = Some(now_ms());
                        inner.status.last_error = None;
                        inner.status.last_pulled = r.pulled;
                        inner.status.last_pushed = r.pushed;
                        inner.status.skipped = r.skipped.clone();
                        if !r.conflicts.is_empty() {
                            let index = self.vault.index();
                            // A copy deleted earlier can come back under its name.
                            let older = inner.status.conflicts.iter().filter(|c| !r.conflicts.contains(c) && index.entry(c).is_some()).cloned();
                            let mut list: Vec<String> = r.conflicts.iter().cloned().chain(older).collect();
                            list.truncate(20);
                            write_conflicts(&self.dir, &list);
                            inner.status.conflicts = list;
                        }
                        if r.pulled + r.pushed > 0 {
                            log::info!("sync: pulled {}, pushed {}, conflicts {}", r.pulled, r.pushed, r.conflicts.len());
                        }
                    }
                    Err(SyncError::Cancelled) => inner.status.state = "idle".into(),
                    Err(e) => {
                        log::warn!("sync failed: {e}");
                        inner.status.state = "error".into();
                        inner.status.last_error = Some(e.to_string());
                    }
                }
                inner.engine = Some(engine);
            }
        }
        let changes = result.as_ref().map_or(failed_changes.as_slice(), |r| r.changes.as_slice());
        if !changes.is_empty() {
            self.emit("sync-changed", SyncChanges { root: &self.root, changes });
        }
        self.emit_status();
        self.status()
    }

    /// Connect to a repository and sync. The repository is asked first, so
    /// a wrong URL or token sets nothing up. Without a branch, the
    /// repository's default branch is used (main for an empty one).
    /// [`Self::cancel`] gives it up; then nothing stays set up.
    pub fn setup(&self, mut settings: GitSettings) -> Result<SyncStatus, String> {
        let run = self.running.lock();
        self.cancel.reset();
        let cancel = self.cancel.clone();
        let cancelled: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || cancel.is_set());
        let probed = self.local_network(&settings.url, true).and_then(|()| GitEngine::probe(&settings, cancelled.clone()));
        if self.cancel.is_set() {
            return Err(CANCELLED.into());
        }
        let default = probed.map_err(|e| self.explain(e).to_string())?;
        if settings.branch.is_empty() {
            settings.branch = default.unwrap_or_else(|| "main".into());
        }
        let engine = GitEngine::connect(self.vault.clone(), &self.dir, settings, cancelled).map_err(|e| e.to_string())?;
        {
            let mut inner = self.inner.lock();
            inner.status = SyncStatus { state: "idle".into(), ..Default::default() };
            fill_settings(&mut inner.status, engine.settings());
            inner.engine = Some(engine);
        }
        let status = self.run_sync(true);
        let cancelled = self.cancel.is_set();
        drop(run);
        if cancelled {
            // Given up during the first sync.
            self.disconnect()?;
            return Err(CANCELLED.into());
        }
        Ok(status)
    }

    /// Give up the setup or sync in progress.
    pub fn cancel(&self) {
        self.cancel.set();
    }

    /// Turn sync off. A running sync is cancelled first.
    pub fn disconnect(&self) -> Result<SyncStatus, String> {
        {
            let mut inner = self.inner.lock();
            inner.engine = None;
            inner.status = SyncStatus { state: "off".into(), ..Default::default() };
        }
        self.cancel.set();
        let _run = self.running.lock();
        GitEngine::disconnect(&self.dir).map_err(|e| e.to_string())?;
        self.emit_status();
        Ok(self.status())
    }

    /// Put an old version of a file back. Syncs first, so that the current
    /// text is in the repository (in the history) before it is replaced;
    /// if that sync fails, nothing is restored.
    pub fn restore(&self, path: &str, id: &str) -> Result<Vec<Change>, String> {
        let st = self.sync_now(true);
        if st.state == "error" {
            let why = st.last_error.unwrap_or_default();
            return Err(format!("Nothing was restored: the current text could not be synced first ({why})."));
        }
        let changes = self.with_engine(|e| e.restore(path, id))?;
        self.poke();
        Ok(changes)
    }

    /// Whether sync may connect to `url`. Android 17 blocks connections to
    /// the local network (a Git server at home) without a permission the
    /// user grants; a blocked one would only time out. With `ask` (the user
    /// started this sync or setup), Android asks for it. Elsewhere always yes.
    fn local_network(&self, url: &str, ask: bool) -> Result<(), SyncError> {
        #[cfg(target_os = "android")]
        return crate::android::allow_server(&self.app, url, ask, &|| self.cancel.is_set());
        #[cfg(not(target_os = "android"))]
        {
            let _ = (url, ask);
            Ok(())
        }
    }

    /// A failed sync in words that say how to fix it; on Android a timeout
    /// may come from the missing local network permission.
    fn explain(&self, e: SyncError) -> SyncError {
        #[cfg(target_os = "android")]
        return crate::android::explain_timeout(&self.app, e);
        #[cfg(not(target_os = "android"))]
        e
    }

    /// Run `f` on the engine, after any running sync.
    pub fn with_engine<T>(&self, f: impl FnOnce(&GitEngine) -> Result<T, SyncError>) -> Result<T, String> {
        let _run = self.running.lock();
        let inner = self.inner.lock();
        let e = inner.engine.as_ref().ok_or_else(|| "sync is not set up".to_string())?;
        f(e).map_err(|e| e.to_string())
    }

    /// Read the version history without waiting for a running sync, which
    /// has the engine: then from another one loaded from the saved setup.
    /// It reads only what this device has fetched.
    pub fn read<T>(&self, f: impl FnOnce(&GitEngine) -> Result<T, SyncError>) -> Result<T, String> {
        let not_set_up = || "sync is not set up".to_string();
        if let Some(_run) = self.running.try_lock() {
            let inner = self.inner.lock();
            let e = inner.engine.as_ref().ok_or_else(not_set_up)?;
            return f(e).map_err(|e| e.to_string());
        }
        if !self.inner.lock().status.configured {
            return Err(not_set_up());
        }
        let e = load_engine(self.vault.clone(), &self.dir, &Arc::default()).map_err(|e| e.to_string())?.ok_or_else(not_set_up)?;
        f(&e).map_err(|e| e.to_string())
    }
}

const CANCELLED: &str = "Cancelled.";

fn load_engine(vault: Arc<Vault>, dir: &Path, cancel: &Arc<Cancel>) -> Result<Option<GitEngine>, SyncError> {
    let cancel = cancel.clone();
    GitEngine::load(vault, dir, Arc::new(move || cancel.is_set()))
}

/// Conflict copies are listed until the user deletes or renames them, also
/// after a restart.
fn read_conflicts(dir: &Path) -> Vec<String> {
    std::fs::read(dir.join("conflicts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_conflicts(dir: &Path, list: &[String]) {
    let r = serde_json::to_vec(list).map_err(std::io::Error::other).and_then(|b| std::fs::write(dir.join("conflicts.json"), b));
    if let Err(e) = r {
        log::warn!("cannot save the list of conflict copies: {e}");
    }
}

/// A flag that gives up a sync or setup.
#[derive(Default)]
struct Cancel {
    set: Mutex<bool>,
}

impl Cancel {
    fn set(&self) {
        *self.set.lock() = true;
    }

    fn reset(&self) {
        *self.set.lock() = false;
    }

    fn is_set(&self) -> bool {
        *self.set.lock()
    }
}

fn fill_settings(st: &mut SyncStatus, s: &GitSettings) {
    st.configured = true;
    st.repo = Some(s.url.clone());
    st.branch = Some(s.branch.clone());
    st.device = Some(s.device.clone());
    st.github_user = s.github.as_ref().map(|l| l.user.clone());
}
