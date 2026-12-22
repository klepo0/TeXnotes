//! TeXmark: Export to LaTeX and Build PDF. The page turns a note into
//! LaTeX with texmark.js; these commands write the `.tex` next to the note,
//! or run the reader's own `latexmk` on it and put the PDF next to the note.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use cairn_core::CoreError;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::emit;

use crate::AppState;

type CmdResult<T> = Result<T, CoreError>;

/// `dir/stem.ext` for the note `path` (vault path, forward slashes).
pub fn sibling(path: &str, ext: &str) -> String {
    let (dir, name) = match path.rfind('/') {
        Some(i) => (&path[..=i], &path[i + 1..]),
        None => ("", path),
    };
    let stem = match name.rfind('.') {
        Some(0) | None => name,
        Some(i) => &name[..i],
    };
    format!("{dir}{stem}.{ext}")
}

fn vault(state: &State<'_, AppState>) -> CmdResult<std::sync::Arc<cairn_core::Vault>> {
    state
        .vault
        .read()
        .clone()
        .ok_or_else(|| CoreError::NotFound("no notebook is open".into()))
}

fn hash_hex(data: &[u8]) -> String {
    cairn_core::index::hash_hex(&cairn_core::index::hash_bytes(data))
}

/// Where the output `ext` of the note `path` may go, in order: `dir/Note.ext`,
/// then `dir/Note.tmd.ext`, which no other note shares.
pub fn output_paths(path: &str, ext: &str) -> [String; 2] {
    [sibling(path, ext), format!("{path}.{ext}")]
}

/// The first line of an exported `.tex`: says where it came from, and lets a
/// later export of the same note replace it.
pub fn export_marker(note: &str) -> String {
    let name = note.rsplit('/').next().unwrap_or(note);
    format!("% Made by TeXnotes from {name}: Export to LaTeX replaces this file.\n")
}

/// What TeXnotes last wrote at each output path, so that a later export or
/// build replaces its own file and nothing else: "vault folder\npath" to the
/// content hash. Kept in the app's data folder, out of the notebook.
struct Ledger {
    file: PathBuf,
    map: HashMap<String, String>,
}

static LEDGER: Mutex<()> = Mutex::new(());

impl Ledger {
    fn load(app: &AppHandle) -> CmdResult<Ledger> {
        let file = app
            .path()
            .app_local_data_dir()
            .map_err(|e| CoreError::Io(e.to_string()))?
            .join("texmark-outputs.json");
        let map = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Ok(Ledger { file, map })
    }

    fn save(&self) {
        if let Some(dir) = self.file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_vec(&self.map) {
            let _ = std::fs::write(&self.file, json);
        }
    }
}

/// The notebook's folder on disk, which tells notebooks apart.
fn vault_id(v: &cairn_core::Vault) -> PathBuf {
    let root = PathBuf::from(v.fs().describe());
    std::fs::canonicalize(&root).unwrap_or(root)
}

fn ledger_key(v: &cairn_core::Vault, out: &str) -> String {
    format!("{}\n{out}", vault_id(v).display())
}

/// What is at an output path now.
#[derive(Debug, PartialEq)]
pub enum Slot {
    /// Nothing: create the file, failing if one appears meanwhile.
    Free,
    /// A file TeXnotes made from this note, with this hash: replace it only
    /// while it still has that hash.
    Ours(String),
    /// Someone else's file: leave it alone.
    Taken,
}

/// Decides a slot from the file's bytes (if any), the hash TeXnotes recorded
/// for it (if any) and the marker its own `.tex` exports start with (if any).
pub fn slot(current: Option<&[u8]>, recorded: Option<&str>, marker: Option<&str>) -> Slot {
    let Some(cur) = current else { return Slot::Free };
    let h = hash_hex(cur);
    let marked = marker.is_some_and(|m| cur.starts_with(m.as_bytes()));
    if recorded == Some(h.as_str()) || marked {
        Slot::Ours(h)
    } else {
        Slot::Taken
    }
}

/// Writes `data` as the output `ext` of the note `note` without ever
/// replacing a file TeXnotes did not make from that note. Returns its path.
fn write_output(app: &AppHandle, v: &cairn_core::Vault, note: &str, ext: &str, data: &[u8], marker: Option<&str>) -> CmdResult<String> {
    let _g = LEDGER.lock().unwrap_or_else(|e| e.into_inner());
    let mut ledger = Ledger::load(app)?;
    let paths = output_paths(note, ext);
    for to in &paths {
        let current = match v.read_file(to) {
            Ok(b) => Some(b),
            Err(CoreError::NotFound(_)) => None,
            Err(e) => return Err(e),
        };
        let key = ledger_key(v, to);
        let r = match slot(current.as_deref(), ledger.map.get(&key).map(String::as_str), marker) {
            Slot::Taken => continue,
            // No-clobber: AlreadyExists if a file appeared since the read.
            Slot::Free => v.write_new_file(to, data),
            // Expected state: Conflict if the file changed since the read.
            Slot::Ours(h) => v.write_file(to, data, Some(&h)),
        };
        match r {
            Ok(r) => {
                emit(app, &r.changes);
                ledger.map.insert(key, hash_hex(data));
                ledger.save();
                return Ok(to.clone());
            }
            Err(CoreError::AlreadyExists(_)) | Err(CoreError::Conflict(_)) => continue,
            Err(e) => return Err(e),
        }
    }
    let names: Vec<&str> = paths.iter().map(|p| p.rsplit('/').next().unwrap_or(p)).collect();
    Err(CoreError::Io(format!(
        "{} and {} are files TeXnotes didn't make from this note, so it left them alone. Move or rename one, then try again.",
        names[0], names[1]
    )))
}

/// Writes `latex` as the `.tex` next to the note `path`, replacing only an
/// earlier export of the same note. Returns its path.
#[tauri::command]
pub async fn export_latex(app: AppHandle, state: State<'_, AppState>, path: String, latex: String) -> CmdResult<String> {
    let v = vault(&state)?;
    let rel = cairn_core::path::normalize(&path)?;
    let marker = export_marker(&rel);
    let data = format!("{marker}{latex}");
    write_output(&app, &v, &rel, "tex", data.as_bytes(), Some(&marker))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildPdf {
    /// Vault path of the PDF, when the build made one.
    pub pdf: Option<String>,
    /// The end of LaTeX's log: the errors, when it failed.
    pub log: String,
}

/// Paths in TEXINPUTS and BIBINPUTS: the folder, then TeX's own (the empty entry).
fn search_path(dir: &Path) -> std::ffi::OsString {
    let mut s = dir.as_os_str().to_owned();
    s.push(if cfg!(windows) { ";" } else { ":" });
    s
}

/// The last `n` lines of `log`, starting at the first error if there is one.
pub fn log_tail(log: &str, n: usize) -> String {
    let lines: Vec<&str> = log.lines().collect();
    let start = lines
        .iter()
        .position(|l| l.starts_with('!') || l.contains(": error:") || l.contains("LaTeX Error"))
        .unwrap_or_else(|| lines.len().saturating_sub(n));
    lines[start..lines.len().min(start + n)].join("\n")
}

fn run_latexmk(build: &Path, tex: &Path, cwd: &Path) -> std::io::Result<std::process::Output> {
    let mut cmd = Command::new("latexmk");
    cmd.arg("-pdf")
        .arg("-interaction=nonstopmode")
        .arg("-halt-on-error")
        .arg("-file-line-error")
        .arg(format!("-outdir={}", build.display()))
        .arg(tex)
        .current_dir(cwd)
        .env("TEXINPUTS", search_path(cwd))
        .env("BIBINPUTS", search_path(cwd));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window over the app.
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output()
}

/// The build folder of the note `rel` in the notebook at `root`: one per note
/// and notebook, so aux files are reused on the next build, and one per app
/// process, so two running copies of the app never share files.
pub fn build_key(root: &Path, rel: &str) -> String {
    let mut id = root.as_os_str().to_string_lossy().into_owned().into_bytes();
    id.push(0);
    id.extend_from_slice(rel.as_bytes());
    hash_hex(&id)[..32].to_string()
}

/// One lock per build folder: builds of the same note wait for each other.
fn build_lock(key: &str) -> Arc<Mutex<()>> {
    static LOCKS: Mutex<Option<HashMap<String, Arc<Mutex<()>>>>> = Mutex::new(None);
    let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.get_or_insert_with(HashMap::new).entry(key.to_string()).or_default().clone()
}

/// Builds the PDF of the note `path` from `latex` (texmark.js's output) with
/// the reader's `latexmk`, in the app's cache folder, so the notebook gets
/// only the PDF. Figures and `.bib` files are found next to the note.
#[tauri::command]
pub async fn build_pdf(app: AppHandle, state: State<'_, AppState>, path: String, latex: String) -> CmdResult<BuildPdf> {
    let v = vault(&state)?;
    let rel = cairn_core::path::normalize(&path)?;
    let note: PathBuf = v.fs().os_path(&rel).ok_or_else(|| CoreError::InvalidPath(rel.clone()))?;
    let cwd = note.parent().map(Path::to_path_buf).ok_or_else(|| CoreError::InvalidPath(rel.clone()))?;
    let stem = note.file_stem().and_then(|s| s.to_str()).unwrap_or("note").to_string();
    let key = build_key(&vault_id(&v), &rel);
    let build = app
        .path()
        .app_cache_dir()
        .map_err(|e| CoreError::Io(e.to_string()))?
        .join("texmark-build")
        .join(&key)
        .join(std::process::id().to_string());

    let rel2 = rel.clone();
    let made = tauri::async_runtime::spawn_blocking(move || -> CmdResult<(std::io::Result<std::process::Output>, PathBuf, Option<Vec<u8>>)> {
        let lock = build_lock(&key);
        let _g = lock.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::create_dir_all(&build).map_err(|e| CoreError::io(&rel2, e))?;
        let tex = build.join(format!("{stem}.tex"));
        std::fs::write(&tex, latex.as_bytes()).map_err(|e| CoreError::io(&rel2, e))?;
        let pdf_file = build.join(format!("{stem}.pdf"));
        let _ = std::fs::remove_file(&pdf_file);
        let out = run_latexmk(&build, &tex, &cwd);
        let pdf = match &out {
            Ok(o) if o.status.success() => std::fs::read(&pdf_file).ok(),
            _ => None,
        };
        Ok((out, build.join(format!("{stem}.log")), pdf))
    })
    .await
    .map_err(|e| CoreError::Io(e.to_string()))??;
    let (out, log_file, pdf) = made;
    let out = match out {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(CoreError::Io(
                "Build PDF needs LaTeX on this computer: install TeX Live or MiKTeX (with latexmk), then try again.".into(),
            ))
        }
        Err(e) => return Err(CoreError::Io(format!("could not run latexmk: {e}"))),
    };
    let Some(bytes) = pdf else {
        let log = std::fs::read_to_string(&log_file)
            .unwrap_or_else(|_| String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr));
        return Ok(BuildPdf { pdf: None, log: log_tail(&log, 30) });
    };
    let to = write_output(&app, &v, &rel, "pdf", &bytes, None)?;
    Ok(BuildPdf { pdf: Some(to), log: String::new() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn siblings() {
        assert_eq!(sibling("a/b/Heat flow.tmd", "tex"), "a/b/Heat flow.tex");
        assert_eq!(sibling("Note.md", "pdf"), "Note.pdf");
        assert_eq!(sibling("x/.hidden", "tex"), "x/.hidden.tex");
    }

    #[test]
    fn outputs_never_replace_a_file_texnotes_did_not_make() {
        assert_eq!(output_paths("a/Notes.tmd", "tex"), ["a/Notes.tex".to_string(), "a/Notes.tmd.tex".to_string()]);
        let marker = export_marker("a/Notes.tmd");
        assert!(marker.starts_with("% Made by TeXnotes from Notes.tmd:"));
        let ours = format!("{marker}\\documentclass{{article}}");
        // Nothing there: create it.
        assert_eq!(slot(None, None, Some(&marker)), Slot::Free);
        // A hand-written Notes.tex next to the note: never replaced.
        assert_eq!(slot(Some(b"\\documentclass{article} % mine"), None, Some(&marker)), Slot::Taken);
        // An export of Notes.md, which shares the name: not this note's.
        let md = format!("{}x", export_marker("a/Notes.md"));
        assert_eq!(slot(Some(md.as_bytes()), None, Some(&marker)), Slot::Taken);
        // This note's own export, or a file whose hash TeXnotes recorded.
        assert_eq!(slot(Some(ours.as_bytes()), None, Some(&marker)), Slot::Ours(hash_hex(ours.as_bytes())));
        let pdf = b"%PDF-1.5 built";
        assert_eq!(slot(Some(pdf), Some(&hash_hex(pdf)), None), Slot::Ours(hash_hex(pdf)));
        // An existing PDF TeXnotes did not write, or changed since.
        assert_eq!(slot(Some(pdf), None, None), Slot::Taken);
        assert_eq!(slot(Some(pdf), Some(&hash_hex(b"older")), None), Slot::Taken);
    }

    #[test]
    fn build_folders_are_unique_per_note_and_notebook() {
        let a = Path::new("/notes/one");
        // These two normalized to the same folder before.
        assert_ne!(build_key(a, "a-b/Note.tmd"), build_key(a, "a_b/Note.tmd"));
        assert_ne!(build_key(a, "Note.tmd"), build_key(Path::new("/notes/two"), "Note.tmd"));
        assert_eq!(build_key(a, "Note.tmd"), build_key(a, "Note.tmd"));
    }

    #[test]
    fn log_tail_starts_at_the_error() {
        let log = "This is pdfTeX\nline\n./a.tex:3: Undefined control sequence.\n! Emergency stop.\nmore\n";
        assert_eq!(log_tail(log, 2), "! Emergency stop.\nmore");
        assert_eq!(log_tail("a\nb\nc", 2), "b\nc");
    }
}
