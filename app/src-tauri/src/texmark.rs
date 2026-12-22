//! TeXmark: Export to LaTeX and Build PDF. The page turns a note into
//! LaTeX with texmark.js; these commands write the `.tex` next to the note,
//! or run the reader's own `latexmk` on it and put the PDF next to the note.

use std::path::{Path, PathBuf};
use std::process::Command;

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

/// Writes `latex` as the `.tex` next to the note `path`, over an older one. Returns its path.
#[tauri::command]
pub async fn export_latex(app: AppHandle, state: State<'_, AppState>, path: String, latex: String) -> CmdResult<String> {
    let v = vault(&state)?;
    let to = sibling(&path, "tex");
    let r = v.write_file(&to, latex.as_bytes(), None)?;
    emit(&app, &r.changes);
    Ok(to)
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
    // One build folder per note, so aux files of a note are reused on the next build.
    let key: String = rel.chars().map(|c| if c.is_alphanumeric() { c } else { '_' }).collect();
    let build = app
        .path()
        .app_cache_dir()
        .map_err(|e| CoreError::Io(e.to_string()))?
        .join("texmark-build")
        .join(key);
    std::fs::create_dir_all(&build).map_err(|e| CoreError::io(&rel, e))?;
    let tex = build.join(format!("{stem}.tex"));
    std::fs::write(&tex, latex.as_bytes()).map_err(|e| CoreError::io(&rel, e))?;

    let (build2, tex2) = (build.clone(), tex.clone());
    let out = tauri::async_runtime::spawn_blocking(move || run_latexmk(&build2, &tex2, &cwd))
        .await
        .map_err(|e| CoreError::Io(e.to_string()))?;
    let out = match out {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(CoreError::Io(
                "Build PDF needs LaTeX on this computer: install TeX Live or MiKTeX (with latexmk), then try again.".into(),
            ))
        }
        Err(e) => return Err(CoreError::Io(format!("could not run latexmk: {e}"))),
    };
    let log = std::fs::read_to_string(build.join(format!("{stem}.log")))
        .unwrap_or_else(|_| String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr));
    let pdf_file = build.join(format!("{stem}.pdf"));
    if !out.status.success() || !pdf_file.exists() {
        return Ok(BuildPdf { pdf: None, log: log_tail(&log, 30) });
    }
    let bytes = std::fs::read(&pdf_file).map_err(|e| CoreError::io(&rel, e))?;
    let to = sibling(&rel, "pdf");
    let r = v.write_file(&to, &bytes, None)?;
    emit(&app, &r.changes);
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
    fn log_tail_starts_at_the_error() {
        let log = "This is pdfTeX\nline\n./a.tex:3: Undefined control sequence.\n! Emergency stop.\nmore\n";
        assert_eq!(log_tail(log, 2), "! Emergency stop.\nmore");
        assert_eq!(log_tail("a\nb\nc", 2), "b\nc");
    }
}
