//! The sync engine: see the crate documentation for what one sync does.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use cairn_core::index::{hash_bytes, hash_hex};
use cairn_core::path as vpath;
use cairn_core::{Change, CoreError, EntryKind, Vault};
use git2::{Commit, Direction, FetchOptions, IndexEntry, IndexTime, Oid, PushOptions, RemoteCallbacks, Repository, Signature};
use serde::{Deserialize, Serialize};

use crate::http::{self, Context, Failure};
use crate::merge::{conflict_name, is_mergeable, merge_text, stamp};
use crate::SyncError;

/// GitHub refuses files larger than this.
pub const MAX_FILE: u64 = 100_000_000;
/// A file whose modification time is this close to the scan is read again
/// even when its size and time match: a second save in the same moment can
/// keep both.
const MTIME_SLACK_MS: i64 = 3_000;
/// Fetch, merge and push rounds before a sync gives up (someone else keeps
/// pushing in between).
const ROUNDS: usize = 4;
/// Commits the version history looks through, and versions it lists.
const HISTORY_WALK: usize = 5_000;
const HISTORY_MAX: usize = 200;

const MODE_FILE: i32 = 0o100644;
const MODE_EXEC: i32 = 0o100755;
/// Marks a tree path that is not UTF-8 (its bytes follow in hex). Such
/// paths are kept in the repository but never written to the notebook.
const RAW: &str = "\0raw:";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GitSettings {
    /// HTTPS address of the repository, such as https://github.com/me/notes.
    pub url: String,
    pub branch: String,
    /// Access token (for GitHub, a fine-grained personal access token with
    /// read and write access to the repository's contents). Empty for none.
    #[serde(default)]
    pub token: String,
    /// This device's name: the author of its commits and the name in its
    /// conflict copies.
    pub device: String,
    /// Set when signed in with GitHub: `token` is then this login's access
    /// token, refreshed before it runs out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<crate::github::Login>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// Files this sync wrote into or removed from the notebook.
    pub pulled: usize,
    /// Files this sync sent to the repository.
    pub pushed: usize,
    /// Conflict copies created in this sync.
    pub conflicts: Vec<String>,
    /// Files this sync had to leave out, and why.
    pub skipped: Vec<Skipped>,
    /// Vault changes made by the sync (for the UI).
    #[serde(skip)]
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub path: String,
    pub reason: String,
}

impl SyncReport {
    fn skip(&mut self, path: &str, reason: String) {
        let s = Skipped { path: path.to_string(), reason };
        if !self.skipped.contains(&s) {
            self.skipped.push(s);
        }
    }
}

/// One version of a file in the version history.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    /// The commit.
    pub id: String,
    /// Unix seconds.
    pub created: i64,
    /// Who made it: the device name for commits from TeXnotes.
    pub device: String,
    pub deleted: bool,
    pub size: u64,
}

/// What the last scan saw of a file, so that unchanged files are not read
/// again.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Seen {
    size: u64,
    mtime: i64,
    /// Content hash as the vault computes it (for writes that must not
    /// replace newer text).
    hash: String,
    oid: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct State {
    files: BTreeMap<String, Seen>,
    /// Files in the repository that cannot be written on this device (a
    /// name the file system refuses, a case twin), and why. They stay in
    /// the repository.
    #[serde(default)]
    held: BTreeMap<String, String>,
}

/// A flattened tree: path to (blob, file mode).
type Tree = BTreeMap<String, (Oid, i32)>;

pub struct GitEngine {
    vault: Arc<Vault>,
    dir: PathBuf,
    repo: Repository,
    settings: GitSettings,
    state: State,
    cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Vault changes of the running (or failed) sync.
    changes: Vec<Change>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn net_error(e: git2::Error, why: Option<Failure>) -> SyncError {
    match why {
        Some(Failure::Cancelled) => SyncError::Cancelled,
        Some(Failure::Refused(_)) => SyncError::Unauthorized,
        Some(Failure::NotFound) => SyncError::NotFound,
        Some(Failure::NotGit) => SyncError::NotGit,
        Some(Failure::Status(code)) => SyncError::Network(format!("the server answered with HTTP status {code}")),
        Some(Failure::Network(m)) => SyncError::Network(m),
        None => e.into(),
    }
}

/// A file that sync writes into the notebook: a regular file at a visible,
/// UTF-8, normalized path.
fn applicable(path: &str, mode: i32) -> bool {
    (mode == MODE_FILE || mode == MODE_EXEC) && !path.starts_with(RAW) && !vpath::is_hidden(path) && vpath::normalize(path).ok().as_deref() == Some(path)
}

fn encode_path(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) if !s.starts_with('\0') => s.to_string(),
        _ => format!("{RAW}{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()),
    }
}

fn decode_path(p: &str) -> Vec<u8> {
    match p.strip_prefix(RAW) {
        Some(hex) => (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()).collect(),
        None => p.as_bytes().to_vec(),
    }
}

/// Whether `p` is `dir` or inside it.
fn within(p: &str, dir: &str) -> bool {
    dir.is_empty() || p == dir || vpath::is_inside(p, dir)
}

impl GitEngine {
    /// Ask the remote for its default branch, without a repository:
    /// `Ok(None)` for an empty repository. Checks the URL and the token.
    pub fn probe(settings: &GitSettings, cancelled: Arc<dyn Fn() -> bool + Send + Sync>) -> Result<Option<String>, SyncError> {
        let url = settings.url.trim();
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err(SyncError::Network("the repository URL must start with https://".into()));
        }
        let ctx = Arc::new(Context::new(&settings.token, cancelled));
        let mut remote = git2::Remote::create_detached(url)?;
        let (r, why) = http::with_context(&ctx, || -> Result<Option<String>, git2::Error> {
            remote.connect(Direction::Fetch)?;
            let branch = remote.default_branch().ok().and_then(|b| std::str::from_utf8(&b).ok().map(str::to_string));
            let _ = remote.disconnect();
            Ok(branch.and_then(|b| b.strip_prefix("refs/heads/").map(str::to_string)))
        });
        r.map_err(|e| net_error(e, why))
    }

    /// Set up sync of `vault` with the repository in `settings`, keeping
    /// the state in `dir`. Nothing is fetched or sent yet: the next
    /// [`Self::sync`] does that. Replaces any setup in `dir`.
    pub fn connect(vault: Arc<Vault>, dir: &Path, settings: GitSettings, cancelled: Arc<dyn Fn() -> bool + Send + Sync>) -> Result<GitEngine, SyncError> {
        if settings.branch.is_empty() || !git2::Reference::is_valid_name(&format!("refs/heads/{}", settings.branch)) {
            return Err(SyncError::Local(format!("{:?} is not a branch name Git takes", settings.branch)));
        }
        if dir.exists() {
            std::fs::remove_dir_all(dir)?;
        }
        std::fs::create_dir_all(dir)?;
        let repo = Repository::init_bare(dir.join("repo.git"))?;
        repo.remote("origin", settings.url.trim())?;
        write_json(&dir.join("config.json"), &settings)?;
        Ok(GitEngine { vault, dir: dir.to_path_buf(), repo, settings, state: State::default(), cancelled, changes: Vec::new() })
    }

    /// The engine set up in `dir`, if there is one.
    pub fn load(vault: Arc<Vault>, dir: &Path, cancelled: Arc<dyn Fn() -> bool + Send + Sync>) -> Result<Option<GitEngine>, SyncError> {
        let Ok(cfg) = std::fs::read(dir.join("config.json")) else { return Ok(None) };
        let settings: GitSettings = serde_json::from_slice(&cfg).map_err(|e| SyncError::Local(format!("sync settings unreadable: {e}")))?;
        let repo = Repository::open_bare(dir.join("repo.git"))?;
        let state = std::fs::read(dir.join("state.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Ok(Some(GitEngine { vault, dir: dir.to_path_buf(), repo, settings, state, cancelled, changes: Vec::new() }))
    }

    /// Forget the setup in `dir` (the notebook and the remote are left as
    /// they are).
    pub fn disconnect(dir: &Path) -> Result<(), SyncError> {
        match std::fs::remove_dir_all(dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    pub fn settings(&self) -> &GitSettings {
        &self.settings
    }

    /// Changes the sync made to the vault before it failed.
    pub fn take_changes(&mut self) -> Vec<Change> {
        std::mem::take(&mut self.changes)
    }

    fn local_ref(&self) -> String {
        format!("refs/heads/{}", self.settings.branch)
    }

    fn remote_ref(&self) -> String {
        format!("refs/remotes/origin/{}", self.settings.branch)
    }

    fn check_cancel(&self) -> Result<(), SyncError> {
        if (self.cancelled)() {
            return Err(SyncError::Cancelled);
        }
        Ok(())
    }

    fn save_state(&self) -> Result<(), SyncError> {
        write_json(&self.dir.join("state.json"), &self.state)
    }

    /// One sync. See the crate documentation.
    pub fn sync(&mut self) -> Result<SyncReport, SyncError> {
        let mut report = SyncReport::default();
        self.changes.clear();
        self.refresh_login()?;
        let r = self.run(&mut report);
        // What was learnt about the files is kept, also after a failure.
        let saved = self.save_state();
        r?;
        saved?;
        for (path, why) in &self.state.held {
            report.skip(path, why.clone());
        }
        report.changes = std::mem::take(&mut self.changes);
        Ok(report)
    }

    fn run(&mut self, report: &mut SyncReport) -> Result<(), SyncError> {
        let lref = self.local_ref();
        let base = self.repo.refname_to_id(&lref).ok();
        let base_tree = match base {
            Some(b) => self.flatten(&self.repo.find_commit(b)?)?,
            None => Tree::new(),
        };
        let local = self.scan(&base_tree, report)?;
        let mut head = base;
        let mut head_tree = base_tree.clone();
        if local != base_tree {
            let msg = self.message(&base_tree, &local);
            let parents: Vec<Commit> = base.map(|b| self.repo.find_commit(b)).transpose()?.into_iter().collect();
            let c = self.commit(&local, &parents.iter().collect::<Vec<_>>(), &msg)?;
            self.repo.reference(&lref, c, true, "TeXnotes: changes in the notebook")?;
            head = Some(c);
            head_tree = local;
        }
        for _ in 0..ROUNDS {
            self.check_cancel()?;
            let remote = self.fetch()?;
            let remote_tree = match remote {
                Some(r) => self.flatten(&self.repo.find_commit(r)?)?,
                None => Tree::new(),
            };
            // Only the remote has news: `head` is behind it (or there is none).
            let behind = match (head, remote) {
                (None, Some(_)) => true,
                (Some(h), Some(r)) => h != r && self.repo.graph_descendant_of(r, h)?,
                _ => false,
            };
            if behind {
                self.apply(&head_tree, &remote_tree, report)?;
                self.repo.reference(&lref, remote.unwrap(), true, "TeXnotes: fast-forward")?;
                return Ok(());
            }
            let to_push = match (head, remote) {
                (None, _) => return Ok(()),
                (Some(h), None) => h,
                (Some(h), Some(r)) if h == r => return Ok(()),
                (Some(h), Some(r)) if self.repo.graph_descendant_of(h, r)? => h,
                (Some(h), Some(r)) => {
                    let ancestor = match self.repo.merge_base(h, r) {
                        Ok(a) => self.flatten(&self.repo.find_commit(a)?)?,
                        // Unrelated histories: a notebook connected to a
                        // repository that had files already.
                        Err(e) if e.code() == git2::ErrorCode::NotFound => Tree::new(),
                        Err(e) => return Err(e.into()),
                    };
                    let merged = self.merge(&ancestor, &head_tree, &remote_tree, report)?;
                    let m = {
                        let (ours, theirs) = (self.repo.find_commit(h)?, self.repo.find_commit(r)?);
                        let msg = format!("Merge changes into {}", self.device());
                        self.commit(&merged, &[&ours, &theirs], &msg)?
                    };
                    self.apply(&head_tree, &merged, report)?;
                    self.repo.reference(&lref, m, true, "TeXnotes: merge")?;
                    head = Some(m);
                    head_tree = merged;
                    m
                }
            };
            if self.push(to_push)? {
                report.pushed += changed_files(&remote_tree, &head_tree);
                return Ok(());
            }
        }
        Err(SyncError::Busy)
    }

    fn device(&self) -> &str {
        let d = self.settings.device.trim();
        if d.is_empty() { "TeXnotes" } else { d }
    }

    /// The notebook as a tree: its files, plus what the repository has that
    /// this device does not sync or cannot see (hidden files, files in
    /// folders it cannot read, files it cannot write here).
    fn scan(&mut self, base: &Tree, report: &mut SyncReport) -> Result<Tree, SyncError> {
        // Files this device had on disk at the last sync: not those it could
        // not write here (held), which are never on disk.
        let has_files = base.iter().any(|(p, (_, m))| applicable(p, *m) && !self.state.held.contains_key(p));
        match self.vault.rescan() {
            Err(CoreError::NotFound(_)) if has_files => return Err(SyncError::VaultEmpty),
            r => self.changes.extend(r?),
        }
        for name in self.vault.skipped_backslash_names() {
            report.skip(&name, cairn_core::vault::BACKSLASH_REASON.into());
        }
        let unreadable = self.vault.unreadable_folders();
        let now = now_ms();
        let mut tree = Tree::new();
        let mut seen = BTreeMap::new();
        // Paths whose repository version stays as it is.
        let mut keep = BTreeSet::new();
        for e in self.vault.entries() {
            if e.kind != EntryKind::File || vpath::is_hidden(&e.path) {
                continue;
            }
            self.check_cancel()?;
            if e.size > MAX_FILE {
                report.skip(&e.path, "Larger than 100 MB, which GitHub does not take.".into());
                keep.insert(e.path.clone());
                continue;
            }
            let known = self
                .state
                .files
                .get(&e.path)
                .filter(|s| s.size == e.size && s.mtime == e.mtime && (now - e.mtime).abs() > MTIME_SLACK_MS)
                .and_then(|s| Oid::from_str(&s.oid).ok().map(|o| (o, s.hash.clone())));
            let (oid, hash) = match known {
                Some(k) => k,
                None => match self.vault.read_file(&e.path) {
                    Ok(data) => (self.repo.blob(&data)?, hash_hex(&hash_bytes(&data))),
                    Err(err) => {
                        report.skip(&e.path, format!("Could not be read: {err}"));
                        keep.insert(e.path.clone());
                        continue;
                    }
                },
            };
            let mode = match base.get(&e.path) {
                Some((_, MODE_EXEC)) => MODE_EXEC,
                _ => MODE_FILE,
            };
            tree.insert(e.path.clone(), (oid, mode));
            seen.insert(e.path.clone(), Seen { size: e.size, mtime: e.mtime, hash, oid: oid.to_string() });
        }
        let found = !tree.is_empty();
        // A file that is on disk again is synced from there.
        self.state.held.retain(|p, _| !tree.contains_key(p));
        let mut kept = Tree::new();
        for (p, v) in base {
            if tree.contains_key(p) {
                continue;
            }
            let hidden = !applicable(p, v.1);
            if hidden || keep.contains(p) || self.state.held.contains_key(p) || unreadable.iter().any(|d| within(p, d)) {
                kept.insert(p.clone(), *v);
            }
        }
        // A notebook file where the repository keeps a file inside a folder of
        // that name, or inside a kept file: a tree cannot hold both. What the
        // repository keeps stays; the notebook's file waits until it is renamed.
        let clash: Vec<String> = tree
            .keys()
            .filter(|d| has_children(&kept, d) || ancestors(d).any(|a| kept.contains_key(a)))
            .cloned()
            .collect();
        for d in clash {
            tree.remove(&d);
            seen.remove(&d);
            report.skip(&d, "The repository has a folder or file of this name that this device does not sync. Rename this file to sync it.".into());
        }
        tree.extend(kept);
        if !found && has_files {
            return Err(SyncError::VaultEmpty);
        }
        self.state.files = seen;
        Ok(tree)
    }

    /// The commit message for local changes from `old` to `new`.
    fn message(&self, old: &Tree, new: &Tree) -> String {
        let names: Vec<&str> = old
            .keys()
            .chain(new.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .filter(|p| old.get(*p) != new.get(*p))
            .map(|p| vpath::file_name(p))
            .collect();
        let list = match names.len() {
            0 => String::new(),
            1 => names[0].to_string(),
            2 => format!("{} and {}", names[0], names[1]),
            n => format!("{}, {} and {} more", names[0], names[1], n - 2),
        };
        format!("{list} (from {})", self.device())
    }

    fn flatten(&self, c: &Commit) -> Result<Tree, SyncError> {
        let mut out = Tree::new();
        let tree = c.tree()?;
        let mut stack = vec![(Vec::<u8>::new(), tree)];
        while let Some((prefix, t)) = stack.pop() {
            for e in t.iter() {
                let mut path = prefix.clone();
                if !path.is_empty() {
                    path.push(b'/');
                }
                path.extend_from_slice(e.name_bytes());
                if e.kind() == Some(git2::ObjectType::Tree) {
                    stack.push((path, self.repo.find_tree(e.id())?));
                } else {
                    out.insert(encode_path(&path), (e.id(), e.filemode()));
                }
            }
        }
        Ok(out)
    }

    fn write_tree(&self, t: &Tree) -> Result<Oid, SyncError> {
        let mut index = git2::Index::new()?;
        for (p, (oid, mode)) in t {
            let path = decode_path(p);
            let entry = IndexEntry {
                ctime: IndexTime::new(0, 0),
                mtime: IndexTime::new(0, 0),
                dev: 0,
                ino: 0,
                mode: *mode as u32,
                uid: 0,
                gid: 0,
                file_size: 0,
                id: *oid,
                flags: path.len().min(0xfff) as u16,
                flags_extended: 0,
                path,
            };
            index.add(&entry)?;
        }
        Ok(index.write_tree_to(&self.repo)?)
    }

    fn commit(&self, t: &Tree, parents: &[&Commit], msg: &str) -> Result<Oid, SyncError> {
        let tree = self.repo.find_tree(self.write_tree(t)?)?;
        let sig = Signature::now(self.device(), "texnotes@localhost")?;
        Ok(self.repo.commit(None, &sig, &sig, msg, &tree, parents)?)
    }

    /// A new access token if the GitHub sign-in's runs out soon.
    fn refresh_login(&mut self) -> Result<(), SyncError> {
        let Some(login) = &self.settings.github else { return Ok(()) };
        if !login.expiring(crate::github::unix_now()) {
            return Ok(());
        }
        self.check_cancel()?;
        let fresh = login.github().refresh(login)?;
        self.settings.token = fresh.access_token.clone();
        self.settings.github = Some(fresh);
        write_json(&self.dir.join("config.json"), &self.settings)
    }

    fn context(&self) -> Arc<Context> {
        Arc::new(Context::new(&self.settings.token, self.cancelled.clone()))
    }

    /// Fetch the branch; its commit, or `None` if the remote has no such
    /// branch (an empty repository).
    fn fetch(&self) -> Result<Option<Oid>, SyncError> {
        let mut remote = self.repo.find_remote("origin")?;
        let cancelled = self.cancelled.clone();
        let mut cb = RemoteCallbacks::new();
        cb.transfer_progress(move |_| !cancelled());
        let mut fo = FetchOptions::new();
        fo.remote_callbacks(cb);
        fo.download_tags(git2::AutotagOption::None);
        fo.prune(git2::FetchPrune::On);
        let b = &self.settings.branch;
        let spec = format!("+refs/heads/{b}:refs/remotes/origin/{b}");
        let (r, why) = http::with_context(&self.context(), || remote.fetch(&[&spec], Some(&mut fo), None));
        r.map_err(|e| net_error(e, why))?;
        self.check_cancel()?;
        // An empty repository does not list the branch: a stale
        // remote-tracking ref from before is not taken for it.
        let listed = remote.list().map(|l| l.iter().any(|h| h.name() == format!("refs/heads/{b}"))).unwrap_or(true);
        if !listed {
            if let Ok(mut r) = self.repo.find_reference(&self.remote_ref()) {
                let _ = r.delete();
            }
            return Ok(None);
        }
        Ok(self.repo.refname_to_id(&self.remote_ref()).ok())
    }

    /// Push `commit` to the branch. `Ok(false)` when the remote has commits
    /// this device has not merged yet.
    fn push(&self, commit: Oid) -> Result<bool, SyncError> {
        self.check_cancel()?;
        let lref = self.local_ref();
        self.repo.reference(&lref, commit, true, "TeXnotes: push")?;
        let mut remote = self.repo.find_remote("origin")?;
        let mut refused: Option<String> = None;
        let result = {
            let mut cb = RemoteCallbacks::new();
            cb.push_update_reference(|_, status| {
                if let Some(s) = status {
                    refused = Some(s.to_string());
                }
                Ok(())
            });
            let mut po = PushOptions::new();
            po.remote_callbacks(cb);
            let spec = format!("{lref}:{lref}");
            let (r, why) = http::with_context(&self.context(), || remote.push(&[&spec], Some(&mut po)));
            r.map_err(|e| (e, why))
        };
        match result {
            Err((e, _)) if e.code() == git2::ErrorCode::NotFastForward => return Ok(false),
            Err((e, why)) => return Err(net_error(e, why)),
            Ok(()) => {}
        }
        if let Some(why) = refused {
            let w = why.to_ascii_lowercase();
            if w.contains("fast-forward") || w.contains("fast forward") || w.contains("fetch first") || w.contains("stale") {
                return Ok(false);
            }
            return Err(SyncError::Refused(why));
        }
        self.repo.reference(&self.remote_ref(), commit, true, "TeXnotes: pushed")?;
        Ok(true)
    }

    fn blob(&self, oid: Oid) -> Result<Vec<u8>, SyncError> {
        Ok(self.repo.find_blob(oid)?.content().to_vec())
    }

    /// Three-way merge of trees, file by file.
    fn merge(&self, base: &Tree, ours: &Tree, theirs: &Tree, report: &mut SyncReport) -> Result<Tree, SyncError> {
        let mut out = Tree::new();
        let mut copies = Vec::new();
        let paths: BTreeSet<&String> = base.keys().chain(ours.keys()).chain(theirs.keys()).collect();
        for p in paths {
            let (a, o, t) = (base.get(p), ours.get(p), theirs.get(p));
            let pick = if o == t || a == t {
                o.copied()
            } else if a == o {
                t.copied()
            } else {
                match (o, t) {
                    // An edit wins over a deletion.
                    (None, Some(t)) => Some(*t),
                    (Some(o), None) => Some(*o),
                    (Some(o), Some(t)) => match self.merge_file(p, a.map(|a| a.0), o.0, t.0)? {
                        Some(m) => Some((m, o.1)),
                        None => {
                            copies.push((p.clone(), *t));
                            Some(*o)
                        }
                    },
                    (None, None) => None,
                }
            };
            if let Some(v) = pick {
                out.insert(p.clone(), v);
            }
        }
        // A file on one side where the other made a folder of that name: a
        // tree cannot hold both, so the folder keeps the name and the file
        // becomes a conflict copy next to it.
        let blocking: Vec<String> = out.keys().filter(|k| has_children(&out, k)).cloned().collect();
        for p in blocking {
            let v = out.remove(&p).unwrap();
            copies.push((p, v));
        }
        for (p, v) in copies {
            let c = self.copy_path(&p, &out)?;
            out.insert(c.clone(), v);
            report.conflicts.push(c);
        }
        Ok(out)
    }

    /// A text file edited on both sides, merged line by line; `None` when
    /// the edits overlap, or for files that are not text.
    fn merge_file(&self, path: &str, base: Option<Oid>, ours: Oid, theirs: Oid) -> Result<Option<Oid>, SyncError> {
        if !is_mergeable(path) {
            return Ok(None);
        }
        let base = match base {
            Some(b) => self.blob(b)?,
            None => Vec::new(),
        };
        let (o, t) = (self.blob(ours)?, self.blob(theirs)?);
        let (Ok(b), Ok(o), Ok(t)) = (std::str::from_utf8(&base), std::str::from_utf8(&o), std::str::from_utf8(&t)) else {
            return Ok(None);
        };
        Ok(match merge_text(b, o, t) {
            Some(m) => Some(self.repo.blob(m.as_bytes())?),
            None => None,
        })
    }

    /// A free conflict copy name for `path`: not in `taken` and not on disk.
    fn copy_path(&self, path: &str, taken: &Tree) -> Result<String, SyncError> {
        let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
        let (base, ext) = conflict_name(path, &stamp(secs), self.device());
        let dir = vpath::parent(path);
        let lower: BTreeSet<String> = taken.keys().map(|k| k.to_lowercase()).collect();
        for n in 0.. {
            let name = if n == 0 { base.clone() } else { format!("{base} {n}") };
            let name = if ext.is_empty() { name } else { format!("{name}.{ext}") };
            let p = vpath::join(dir, &name);
            if !lower.contains(&p.to_lowercase()) && self.vault.index().entry(&p).is_none() && self.vault.fs().stat(&p)?.is_none() {
                return Ok(p);
            }
        }
        unreachable!()
    }

    /// Bring the notebook from `old` (what it had at the scan) to `new`.
    /// Nothing saved since the scan is replaced or deleted: an incoming
    /// version of such a file is saved as a conflict copy instead. Deletes
    /// go first, with the folders they empty, so that a file can take the
    /// place of a folder (and a folder that of a file).
    fn apply(&mut self, old: &Tree, new: &Tree, report: &mut SyncReport) -> Result<(), SyncError> {
        let paths: BTreeSet<&String> = old.keys().chain(new.keys()).collect();
        let mut deletes = Vec::new();
        let mut writes = Vec::new();
        for p in paths {
            let before = old.get(p).filter(|(_, m)| applicable(p, *m)).filter(|_| !self.state.held.contains_key(p.as_str()));
            let after = new.get(p).filter(|(_, m)| applicable(p, *m));
            if before.map(|v| v.0) == after.map(|v| v.0) {
                if after.is_none() {
                    self.state.held.remove(p.as_str());
                }
                continue;
            }
            match (before, after) {
                (Some(b), None) => deletes.push((p.clone(), b.0)),
                (b, Some(a)) => writes.push((p.clone(), b.map(|b| b.0), a.0)),
                (None, None) => {}
            }
        }
        let mut emptied = BTreeSet::new();
        for (p, b) in deletes {
            self.check_cancel()?;
            self.state.held.remove(p.as_str());
            let hash = hash_hex(&hash_bytes(&self.blob(b)?));
            match self.vault.delete_file(&p, &hash) {
                Ok(c) => {
                    self.changes.extend(c);
                    self.state.files.remove(p.as_str());
                    emptied.insert(vpath::parent(&p).to_string());
                    report.pulled += 1;
                }
                // Edited (or gone) since the scan: the edit stays, and the
                // next sync sends it.
                Err(CoreError::Conflict(_) | CoreError::NotFound(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }
        // Deepest first, so that a parent emptied by its child's pruning goes too.
        let mut emptied: Vec<String> = emptied.into_iter().filter(|d| !d.is_empty()).collect();
        emptied.sort_by_key(|d| std::cmp::Reverse(d.matches('/').count()));
        for d in emptied {
            self.changes.extend(self.vault.prune_empty_folders(&d)?);
        }
        for (p, b, a) in writes {
            self.check_cancel()?;
            let data = self.blob(a)?;
            let expect = match b {
                Some(b) => Some(hash_hex(&hash_bytes(&self.blob(b)?))),
                None => None,
            };
            let written = match &expect {
                Some(h) => match self.vault.write_file(&p, &data, Some(h)) {
                    // Deleted since the scan: the incoming version comes back.
                    Err(CoreError::NotFound(_)) => self.vault.write_new_file(&p, &data),
                    r => r,
                },
                None => self.vault.write_new_file(&p, &data),
            };
            match written {
                Ok(w) => {
                    self.changes.extend(w.changes);
                    self.state.held.remove(p.as_str());
                    self.state.files.insert(p.clone(), Seen { size: w.entry.size, mtime: w.entry.mtime, hash: w.hash, oid: a.to_string() });
                    report.pulled += 1;
                }
                // Saved or created here since the scan, or a folder that
                // still holds an edited note is in the way.
                Err(CoreError::Conflict(_) | CoreError::AlreadyExists(_)) => {
                    if self.vault.read_file(&p).ok().as_deref() == Some(&data[..]) {
                        continue;
                    }
                    self.rescue(&p, &data, new, report)?;
                }
                // A file of this device is where the incoming file needs a
                // folder: the incoming file is kept beside it.
                Err(_) if self.blocked(&p)? => self.rescue(&p, &data, new, report)?,
                Err(e) => {
                    let why = format!("Cannot be saved on this device: {e}");
                    log::warn!("sync: {p}: {why}");
                    self.state.held.insert(p.clone(), why);
                }
            }
        }
        Ok(())
    }

    /// Whether a folder of `path` is a file on disk.
    fn blocked(&self, path: &str) -> Result<bool, SyncError> {
        let mut d = vpath::parent(path);
        while !d.is_empty() {
            if self.vault.fs().stat(d)?.is_some_and(|s| s.kind == EntryKind::File) {
                return Ok(true);
            }
            d = vpath::parent(d);
        }
        Ok(false)
    }

    /// Save an incoming file that cannot go to `path` as a conflict copy:
    /// beside it, or, when one of its folders is a file here, at the top of
    /// the notebook with its folders in the name.
    fn rescue(&mut self, path: &str, data: &[u8], new: &Tree, report: &mut SyncReport) -> Result<(), SyncError> {
        let near = if self.blocked(path)? { path.replace('/', " - ") } else { path.to_string() };
        let c = self.copy_path(&near, new)?;
        let w = self.vault.write_new_file(&c, data)?;
        self.changes.extend(w.changes);
        report.conflicts.push(c);
        report.pulled += 1;
        Ok(())
    }

    /// Earlier versions of the file at `path`, newest first.
    pub fn history(&self, path: &str) -> Result<Vec<HistoryEntry>, SyncError> {
        let Ok(head) = self.repo.refname_to_id(&self.local_ref()) else { return Ok(Vec::new()) };
        let mut walk = self.repo.revwalk()?;
        walk.set_sorting(git2::Sort::TOPOLOGICAL | git2::Sort::TIME)?;
        walk.push(head)?;
        let at = |c: &Commit| -> Option<Oid> {
            let e = c.tree().ok()?.get_path(Path::new(path)).ok()?;
            (e.kind() == Some(git2::ObjectType::Blob)).then(|| e.id())
        };
        let mut out = Vec::new();
        for oid in walk.take(HISTORY_WALK) {
            let oid = oid?;
            let c = self.repo.find_commit(oid)?;
            let blob = at(&c);
            let parents: Vec<Option<Oid>> = c.parents().map(|p| at(&p)).collect();
            // A merge that took one side's version did not make it.
            let new = if parents.is_empty() { blob.is_some() } else { parents.iter().all(|p| *p != blob) };
            if !new {
                continue;
            }
            let size = match blob {
                Some(b) => self.repo.find_blob(b)?.size() as u64,
                None => 0,
            };
            out.push(HistoryEntry {
                id: oid.to_string(),
                created: c.time().seconds(),
                device: c.author().name().unwrap_or("").to_string(),
                deleted: blob.is_none(),
                size,
            });
            if out.len() >= HISTORY_MAX {
                break;
            }
        }
        Ok(out)
    }

    /// The content of `path` in commit `id`.
    pub fn revision(&self, id: &str, path: &str) -> Result<Vec<u8>, SyncError> {
        let oid = Oid::from_str(id).map_err(|_| SyncError::Local("no such version".into()))?;
        let c = self.repo.find_commit(oid)?;
        let e = c.tree()?.get_path(Path::new(path)).map_err(|_| SyncError::Local("that version is a deletion; it has no text to restore".into()))?;
        self.blob(e.id())
    }

    /// Put the version of `path` from commit `id` back. Only text the
    /// repository has is replaced: if the file changed since the last sync,
    /// this refuses (sync first, so the current text stays in the history).
    pub fn restore(&self, path: &str, id: &str) -> Result<Vec<Change>, SyncError> {
        let not_synced = || SyncError::Local(format!("{path} has changes that are not synced yet, so nothing was restored"));
        let data = self.revision(id, path)?;
        let head = self.repo.refname_to_id(&self.local_ref()).map_err(|_| not_synced())?;
        let current = self.repo.find_commit(head)?.tree()?.get_path(Path::new(path)).ok().map(|e| e.id());
        let r = match current {
            Some(b) => self.vault.write_file(path, &data, Some(&hash_hex(&hash_bytes(&self.blob(b)?)))),
            None => self.vault.write_new_file(path, &data),
        };
        match r {
            Ok(w) => Ok(w.changes),
            Err(CoreError::Conflict(_) | CoreError::AlreadyExists(_)) => Err(not_synced()),
            Err(e) => Err(e.into()),
        }
    }
}

/// The folders that hold `p`, innermost first.
fn ancestors(p: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(vpath::parent(p)), |d| Some(vpath::parent(d))).take_while(|d| !d.is_empty())
}

/// Whether `t` has entries inside `p`, as a folder.
fn has_children(t: &Tree, p: &str) -> bool {
    let dir = format!("{p}/");
    t.range(dir.clone()..).next().is_some_and(|(k, _)| k.starts_with(&dir))
}

/// How many files differ between two trees.
fn changed_files(a: &Tree, b: &Tree) -> usize {
    a.keys().chain(b.keys()).collect::<BTreeSet<_>>().into_iter().filter(|p| a.get(*p) != b.get(*p)).count()
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), SyncError> {
    let data = serde_json::to_vec_pretty(value).map_err(|e| SyncError::Local(e.to_string()))?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_paths_round_trip() {
        let raw = b"notes/\xff\xfe.md";
        let p = encode_path(raw);
        assert!(p.starts_with(RAW) && !applicable(&p, MODE_FILE));
        assert_eq!(decode_path(&p), raw);
        assert_eq!(encode_path(b"a/b.md"), "a/b.md");
        assert_eq!(decode_path("a/b.md"), b"a/b.md");
    }

    #[test]
    fn what_sync_writes_into_the_notebook() {
        assert!(applicable("a/b.md", MODE_FILE));
        assert!(applicable("run.sh", MODE_EXEC));
        assert!(!applicable(".github/workflows/x.yml", MODE_FILE));
        assert!(!applicable("a/.hidden", MODE_FILE));
        assert!(!applicable("link", 0o120000));
        assert!(!applicable("sub", 0o160000));
        // not NFC: never on disk under this name
        assert!(!applicable("cafe\u{301}.md", MODE_FILE));
    }
}
