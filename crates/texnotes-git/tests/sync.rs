//! Two notebooks syncing through a bare repository on disk (the same
//! engine code as for GitHub, without the HTTPS part).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cairn_core::{StdFs, TrashMode, Vault};
use tempfile::TempDir;
use texnotes_git::{GitEngine, GitSettings, SyncError};

struct Device {
    root: PathBuf,
    vault: Arc<Vault>,
    engine: GitEngine,
}

fn never() -> Arc<dyn Fn() -> bool + Send + Sync> {
    Arc::new(|| false)
}

fn bare(tmp: &TempDir) -> String {
    let p = tmp.path().join("remote.git");
    git2::Repository::init_bare(&p).unwrap();
    p.to_string_lossy().into_owned()
}

fn device(tmp: &TempDir, name: &str, url: &str) -> Device {
    let root = tmp.path().join(name);
    std::fs::create_dir_all(&root).unwrap();
    let vault = Arc::new(Vault::open(Arc::new(StdFs::new(&root, TrashMode::Vault).unwrap())).unwrap());
    let settings = GitSettings { url: url.into(), branch: "main".into(), token: String::new(), device: name.into(), github: None };
    let engine = GitEngine::connect(vault.clone(), &tmp.path().join(format!("{name}-state")), settings, never()).unwrap();
    Device { root, vault, engine }
}

impl Device {
    fn write(&self, path: &str, text: &str) {
        let p = self.root.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.root.join(path)).ok()
    }

    fn remove(&self, path: &str) {
        std::fs::remove_file(self.root.join(path)).unwrap();
    }

    fn sync(&mut self) -> texnotes_git::SyncReport {
        self.engine.sync().unwrap()
    }

    /// Visible files, sorted.
    fn files(&self) -> Vec<String> {
        let mut out = Vec::new();
        walk(&self.root, &self.root, &mut out);
        out.sort();
        out
    }
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let e = e.unwrap();
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if e.file_type().unwrap().is_dir() {
            walk(root, &e.path(), out);
        } else {
            out.push(e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"));
        }
    }
}

/// Files in the remote's branch.
fn remote_files(url: &str) -> Vec<String> {
    let repo = git2::Repository::open_bare(url).unwrap();
    let Ok(head) = repo.refname_to_id("refs/heads/main") else { return Vec::new() };
    let mut out = Vec::new();
    repo.find_commit(head)
        .unwrap()
        .tree()
        .unwrap()
        .walk(git2::TreeWalkMode::PreOrder, |dir, e| {
            if e.kind() == Some(git2::ObjectType::Blob) {
                out.push(format!("{dir}{}", e.name().unwrap()));
            }
            git2::TreeWalkResult::Ok
        })
        .unwrap();
    out.sort();
    out
}

#[test]
fn notes_travel_both_ways() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("Welcome.md", "# Hello\n");
    a.write("Maths/Groups.tmd", "Let $G$ be a group.\n");
    let r = a.sync();
    assert_eq!(r.pushed, 2);
    assert_eq!(remote_files(&url), ["Maths/Groups.tmd", "Welcome.md"]);

    let mut b = device(&tmp, "phone", &url);
    let r = b.sync();
    assert_eq!(r.pulled, 2);
    assert_eq!(b.files(), ["Maths/Groups.tmd", "Welcome.md"]);
    assert_eq!(b.read("Maths/Groups.tmd").unwrap(), "Let $G$ be a group.\n");
    assert!(!b.vault.index().entry("Maths/Groups.tmd").is_none());

    b.write("Welcome.md", "# Hello again\n");
    b.remove("Maths/Groups.tmd");
    b.sync();
    a.sync();
    assert_eq!(a.files(), ["Welcome.md"]);
    assert_eq!(a.read("Welcome.md").unwrap(), "# Hello again\n");
    // The emptied folder goes too.
    assert!(!a.root.join("Maths").exists());

    // Nothing new: nothing sent or written.
    let r = a.sync();
    assert_eq!((r.pulled, r.pushed), (0, 0));
}

#[test]
fn edits_on_both_sides_merge_or_keep_both() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("n.md", "one\ntwo\nthree\nfour\nfive\n");
    a.write("pic.png", "PNG1");
    a.sync();
    let mut b = device(&tmp, "phone", &url);
    b.sync();

    // Lines far apart: merged.
    a.write("n.md", "ONE\ntwo\nthree\nfour\nfive\n");
    b.write("n.md", "one\ntwo\nthree\nfour\nFIVE\n");
    a.sync();
    let r = b.sync();
    assert!(r.conflicts.is_empty(), "{r:?}");
    assert_eq!(b.read("n.md").unwrap(), "ONE\ntwo\nthree\nfour\nFIVE\n");
    a.sync();
    assert_eq!(a.read("n.md").unwrap(), "ONE\ntwo\nthree\nfour\nFIVE\n");

    // The same line, and a binary file: this device's version stays, the
    // other one is a conflict copy.
    a.write("n.md", "ONE\ntwo (laptop)\nthree\nfour\nFIVE\n");
    b.write("n.md", "ONE\ntwo (phone)\nthree\nfour\nFIVE\n");
    a.write("pic.png", "PNG-laptop");
    b.write("pic.png", "PNG-phone");
    a.sync();
    let r = b.sync();
    assert_eq!(r.conflicts.len(), 2, "{r:?}");
    assert_eq!(b.read("n.md").unwrap(), "ONE\ntwo (phone)\nthree\nfour\nFIVE\n");
    assert_eq!(b.read("pic.png").unwrap(), "PNG-phone");
    let copy = r.conflicts.iter().find(|c| c.ends_with(".md")).unwrap();
    assert!(copy.starts_with("n (conflict ") && copy.ends_with(" phone).md"), "{copy}");
    assert_eq!(b.read(copy).unwrap(), "ONE\ntwo (laptop)\nthree\nfour\nFIVE\n");
    let png = r.conflicts.iter().find(|c| c.ends_with(".png")).unwrap();
    assert_eq!(b.read(png).unwrap(), "PNG-laptop");
    a.sync();
    assert_eq!(a.files(), b.files());
}

#[test]
fn an_edit_wins_over_a_deletion() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("n.md", "first\n");
    a.write("keep.md", "x\n");
    a.sync();
    let mut b = device(&tmp, "phone", &url);
    b.sync();
    a.remove("n.md");
    b.write("n.md", "first\nedited\n");
    a.sync();
    b.sync();
    a.sync();
    assert_eq!(a.read("n.md").unwrap(), "first\nedited\n");
    assert_eq!(b.read("n.md").unwrap(), "first\nedited\n");
}

#[test]
fn a_repository_with_files_already_is_merged_in() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    // As GitHub makes a new repository with a README, a licence and a
    // workflow.
    let mut first = device(&tmp, "github", &url);
    first.write("README.md", "# notes\n");
    first.sync();
    {
        let repo = git2::Repository::open_bare(&url).unwrap();
        let head = repo.find_commit(repo.refname_to_id("refs/heads/main").unwrap()).unwrap();
        let mut tb = repo.treebuilder(Some(&head.tree().unwrap())).unwrap();
        let blob = repo.blob(b"name: ci\n").unwrap();
        let mut wf = repo.treebuilder(None).unwrap();
        wf.insert("ci.yml", blob, 0o100644).unwrap();
        let wf = wf.write().unwrap();
        let mut gh = repo.treebuilder(None).unwrap();
        gh.insert("workflows", wf, 0o040000).unwrap();
        tb.insert(".github", gh.write().unwrap(), 0o040000).unwrap();
        let tree = repo.find_tree(tb.write().unwrap()).unwrap();
        let sig = git2::Signature::now("me", "me@example.org").unwrap();
        repo.commit(Some("refs/heads/main"), &sig, &sig, "ci", &tree, &[&head]).unwrap();
    }

    let mut a = device(&tmp, "laptop", &url);
    a.write("Ideas.md", "idea\n");
    a.write("README.md", "# my notebook\n");
    let r = a.sync();
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    let files = a.files();
    assert_eq!(files.len(), 3, "{files:?}");
    assert!(files[0] == "Ideas.md" && files[1].starts_with("README (conflict ") && files[2] == "README.md", "{files:?}");
    // This device's README stays; the repository's is the copy.
    assert_eq!(a.read("README.md").unwrap(), "# my notebook\n");
    assert_eq!(a.read(&r.conflicts[0]).unwrap(), "# notes\n");
    // Hidden files stay in the repository, and out of the notebook.
    assert!(remote_files(&url).contains(&".github/workflows/ci.yml".to_string()));
    assert!(remote_files(&url).contains(&"Ideas.md".to_string()));
    assert!(!a.root.join(".github").exists());
    // and stay there after more syncs
    a.write("Ideas.md", "idea 2\n");
    a.sync();
    assert!(remote_files(&url).contains(&".github/workflows/ci.yml".to_string()));
}

#[test]
fn an_empty_notebook_folder_deletes_nothing() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("n.md", "x\n");
    a.write("m.md", "y\n");
    a.sync();
    a.remove("n.md");
    a.remove("m.md");
    assert!(matches!(a.engine.sync(), Err(SyncError::VaultEmpty)));
    assert_eq!(remote_files(&url), ["m.md", "n.md"]);
}

#[test]
fn history_and_restore() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("n.md", "v1\n");
    a.sync();
    let mut b = device(&tmp, "phone", &url);
    b.sync();
    b.write("n.md", "v2\n");
    b.sync();
    a.sync();
    a.write("n.md", "v3\n");
    a.sync();
    let h = a.engine.history("n.md").unwrap();
    assert_eq!(h.iter().map(|e| e.device.as_str()).collect::<Vec<_>>(), ["laptop", "phone", "laptop"]);
    let old = &h[2];
    assert_eq!(a.engine.revision(&old.id, "n.md").unwrap(), b"v1\n");
    a.engine.restore("n.md", &old.id).unwrap();
    assert_eq!(a.read("n.md").unwrap(), "v1\n");
    // Unsynced text is not replaced.
    a.write("n.md", "unsynced\n");
    a.vault.rescan().unwrap();
    assert!(a.engine.restore("n.md", &h[1].id).is_err());
    assert_eq!(a.read("n.md").unwrap(), "unsynced\n");
}

#[test]
fn concurrent_pushes_are_merged() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    let mut a = device(&tmp, "laptop", &url);
    a.write("a.md", "a\n");
    a.sync();
    let mut b = device(&tmp, "phone", &url);
    let mut c = device(&tmp, "tablet", &url);
    b.sync();
    c.sync();
    b.write("b.md", "b\n");
    c.write("c.md", "c\n");
    b.sync();
    c.sync();
    b.sync();
    a.sync();
    for d in [&a, &b, &c] {
        assert_eq!(d.files(), ["a.md", "b.md", "c.md"]);
    }
}

/// A commit made with plain Git on the remote: `files` replaces the tree.
fn remote_commit(url: &str, files: &[(&str, &str)], msg: &str) {
    let repo = git2::Repository::open_bare(url).unwrap();
    let parent = repo.refname_to_id("refs/heads/main").ok().map(|o| repo.find_commit(o).unwrap());
    let mut index = git2::Index::new().unwrap();
    for (p, text) in files {
        let oid = repo.blob(text.as_bytes()).unwrap();
        let path = p.as_bytes().to_vec();
        index
            .add(&git2::IndexEntry {
                ctime: git2::IndexTime::new(0, 0),
                mtime: git2::IndexTime::new(0, 0),
                dev: 0,
                ino: 0,
                mode: 0o100644,
                uid: 0,
                gid: 0,
                file_size: 0,
                id: oid,
                flags: path.len() as u16,
                flags_extended: 0,
                path,
            })
            .unwrap();
    }
    let tree = repo.find_tree(index.write_tree_to(&repo).unwrap()).unwrap();
    let sig = git2::Signature::now("elsewhere", "e@example.org").unwrap();
    let parents: Vec<&git2::Commit> = parent.iter().collect();
    repo.commit(Some("refs/heads/main"), &sig, &sig, msg, &tree, &parents).unwrap();
}

#[test]
fn files_this_device_cannot_write_do_not_count_as_a_vanished_notebook() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    // A name longer than any file system takes.
    let long = format!("{}.md", "x".repeat(300));
    remote_commit(&url, &[(&long, "too long\n")], "long name");
    let mut a = device(&tmp, "phone", &url);
    let r = a.sync();
    assert!(r.skipped.iter().any(|s| s.path == long), "{r:?}");
    assert!(a.files().is_empty());
    // A usable note comes later, and the long one stays in the repository.
    remote_commit(&url, &[(&long, "too long\n"), ("ok.md", "fine\n")], "ok");
    a.sync();
    assert_eq!(a.files(), ["ok.md"]);
    a.write("mine.md", "mine\n");
    a.sync();
    assert!(remote_files(&url).contains(&long));
    assert!(remote_files(&url).contains(&"mine.md".to_string()));
}

#[test]
fn a_file_and_a_folder_of_the_same_name_keep_both() {
    for folder_first in [true, false] {
        let tmp = TempDir::new().unwrap();
        let url = bare(&tmp);
        let mut a = device(&tmp, "laptop", &url);
        a.write("base.md", "x\n");
        a.sync();
        let mut b = device(&tmp, "phone", &url);
        b.sync();
        a.write("Topic", "a file\n");
        b.write("Topic/note.md", "in a folder\n");
        let (first, second) = if folder_first { (&mut b, &mut a) } else { (&mut a, &mut b) };
        first.sync();
        let r = second.sync();
        assert_eq!(r.conflicts.len(), 1, "{r:?}");
        assert!(r.conflicts[0].starts_with("Topic (conflict "), "{r:?}");
        a.sync();
        b.sync();
        for d in [&a, &b] {
            let files = d.files();
            assert_eq!(files.len(), 3, "{files:?}");
            assert_eq!(d.read("Topic/note.md").unwrap(), "in a folder\n");
            assert_eq!(d.read(&r.conflicts[0]).unwrap(), "a file\n");
        }
    }
}

#[test]
fn a_file_can_take_the_place_of_a_folder() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    remote_commit(&url, &[("Topic/note.md", "old\n"), ("other.md", "o\n")], "folder");
    let mut a = device(&tmp, "laptop", &url);
    a.sync();
    assert_eq!(a.files(), ["Topic/note.md", "other.md"]);
    remote_commit(&url, &[("Topic", "now a file\n"), ("other.md", "o\n")], "file");
    let r = a.sync();
    assert!(r.conflicts.is_empty(), "{r:?}");
    assert_eq!(a.files(), ["Topic", "other.md"]);
    assert_eq!(a.read("Topic").unwrap(), "now a file\n");
    // and the next sync sends nothing back
    let r = a.sync();
    assert_eq!((r.pulled, r.pushed), (0, 0));
    assert_eq!(remote_files(&url), ["Topic", "other.md"]);

    // And back: a folder in place of the file.
    remote_commit(&url, &[("Topic/again.md", "a\n"), ("other.md", "o\n")], "folder again");
    a.sync();
    assert_eq!(a.files(), ["Topic/again.md", "other.md"]);
    assert_eq!(remote_files(&url), ["Topic/again.md", "other.md"]);
}

#[test]
fn an_edit_in_a_folder_that_became_a_file_keeps_both() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    remote_commit(&url, &[("Topic/note.md", "old\n"), ("other.md", "o\n")], "folder");
    let mut a = device(&tmp, "laptop", &url);
    a.sync();
    remote_commit(&url, &[("Topic", "now a file\n"), ("other.md", "o\n")], "file");
    a.write("Topic/note.md", "edited here\n");
    let r = a.sync();
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    a.sync();
    let files = remote_files(&url);
    assert!(files.contains(&"Topic/note.md".to_string()), "{files:?}");
    assert_eq!(a.read("Topic/note.md").unwrap(), "edited here\n");
    assert_eq!(a.read(&r.conflicts[0]).unwrap(), "now a file\n");
    assert!(files.contains(&r.conflicts[0]), "{files:?}");
}

#[test]
fn a_new_file_where_the_repository_keeps_a_hidden_folder_waits() {
    let tmp = TempDir::new().unwrap();
    let url = bare(&tmp);
    remote_commit(&url, &[("Topic/.gitignore", "*.aux\n"), ("other.md", "o\n")], "hidden folder");
    let mut a = device(&tmp, "laptop", &url);
    a.sync();
    assert_eq!(a.files(), ["other.md"]);
    a.write("Topic", "a file\n");
    a.write("new.md", "n\n");
    let r = a.sync();
    assert!(r.skipped.iter().any(|s| s.path == "Topic"), "{r:?}");
    let files = remote_files(&url);
    assert!(files.contains(&"Topic/.gitignore".to_string()), "{files:?}");
    assert!(files.contains(&"new.md".to_string()), "{files:?}");
    assert!(!files.contains(&"Topic".to_string()), "{files:?}");
    assert_eq!(a.read("Topic").unwrap(), "a file\n");
    // Once renamed, it syncs.
    std::fs::rename(a.root.join("Topic"), a.root.join("Topic.md")).unwrap();
    let r = a.sync();
    assert!(r.skipped.is_empty(), "{r:?}");
    let files = remote_files(&url);
    assert!(files.contains(&"Topic.md".to_string()) && files.contains(&"Topic/.gitignore".to_string()), "{files:?}");
}
