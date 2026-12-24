//! TeXmark: Export to LaTeX and Build PDF. The page turns a note into
//! LaTeX with texmark.js; these commands write the `.tex` next to the note,
//! or run the reader's own `latexmk` on it and put the PDF next to the note.
//! Where the files go and the build itself are in
//! `cairn_core::texmark_out`, which the MCP server shares.

use std::path::PathBuf;

use cairn_core::texmark_out;
use cairn_core::CoreError;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::emit;

use crate::AppState;

type CmdResult<T> = Result<T, CoreError>;

fn vault(state: &State<'_, AppState>) -> CmdResult<std::sync::Arc<cairn_core::Vault>> {
    state
        .vault
        .read()
        .clone()
        .ok_or_else(|| CoreError::NotFound("no notebook is open".into()))
}

/// The record of what TeXnotes wrote, in the app's local data folder.
fn ledger(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| CoreError::Io(e.to_string()))?
        .join(texmark_out::LEDGER_FILE))
}

/// Writes `latex` as the `.tex` next to the note `path`, replacing only an
/// earlier export of the same note. Returns its path.
#[tauri::command]
pub async fn export_latex(app: AppHandle, state: State<'_, AppState>, path: String, latex: String) -> CmdResult<String> {
    let v = vault(&state)?;
    let rel = cairn_core::path::normalize(&path)?;
    let (to, changes) = texmark_out::export_latex(&v, &ledger(&app)?, &rel, &latex)?;
    emit(&app, &changes);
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

/// Builds the PDF of the note `path` from `latex` (texmark.js's output) with
/// the reader's `latexmk`, in the app's cache folder, so the notebook gets
/// only the PDF. Figures and `.bib` files are found next to the note.
#[tauri::command]
pub async fn build_pdf(app: AppHandle, state: State<'_, AppState>, path: String, latex: String) -> CmdResult<BuildPdf> {
    let v = vault(&state)?;
    let rel = cairn_core::path::normalize(&path)?;
    let cache = app.path().app_cache_dir().map_err(|e| CoreError::Io(e.to_string()))?;
    let (v2, rel2) = (v.clone(), rel.clone());
    let built = tauri::async_runtime::spawn_blocking(move || texmark_out::build_pdf(&v2, &cache, &rel2, &latex))
        .await
        .map_err(|e| CoreError::Io(e.to_string()))??;
    let Some(bytes) = built.pdf else {
        return Ok(BuildPdf { pdf: None, log: built.log });
    };
    let (to, changes) = texmark_out::write_output(&v, &ledger(&app)?, &rel, "pdf", &bytes)?;
    emit(&app, &changes);
    Ok(BuildPdf { pdf: Some(to), log: String::new() })
}
