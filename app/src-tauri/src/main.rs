// Prevents an extra console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `TeXnotes mcp <notebook folder>`: the MCP server for AI apps, not the app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(code) = cairn_app_lib::mcp::run_if_asked() {
        std::process::exit(code);
    }
    cairn_app_lib::run()
}
