//! AI apps (MCP): `TeXnotes mcp <notebook folder>` runs the TeXnotes MCP
//! server (crates/texnotes-mcp) instead of the app, and the command
//! "Copy setup for AI apps (MCP)" gives the lines an AI app needs to start it.

use cairn_core::CoreError;
use serde_json::json;
use tauri::State;

use crate::AppState;

/// When the app was started as `TeXnotes mcp …`: runs the server on stdio
/// and returns its exit code; otherwise `None`.
pub fn run_if_asked() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("mcp") {
        return None;
    }
    Some(texnotes_mcp::cli(&args[1..]))
}

/// The `mcpServers` entry that starts the server for the open notebook,
/// read only: as JSON, for an AI app's settings file.
#[tauri::command]
pub fn mcp_setup(state: State<'_, AppState>) -> Result<String, CoreError> {
    let vault = state.vault.read().clone().ok_or_else(|| CoreError::NotFound("no notebook is open".into()))?;
    let root = std::path::PathBuf::from(vault.fs().describe());
    let root = dunce::canonicalize(&root).unwrap_or(root);
    // An AppImage runs from a mount that goes when the app closes: name the
    // .AppImage file itself, which its runtime gives in APPIMAGE.
    let exe = match std::env::var_os("APPIMAGE").filter(|p| !p.is_empty()) {
        Some(p) => std::path::PathBuf::from(p),
        None => std::env::current_exe().map_err(|e| CoreError::Io(e.to_string()))?,
    };
    let exe = dunce::canonicalize(&exe).unwrap_or(exe);
    let name = root.file_name().and_then(|n| n.to_str()).unwrap_or("notebook");
    // A key per notebook, so several can be added side by side.
    let key: String = format!("texnotes-{name}")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let entry = json!({ "mcpServers": { key: { "command": exe, "args": ["mcp", root] } } });
    Ok(serde_json::to_string_pretty(&entry).unwrap_or_default())
}
