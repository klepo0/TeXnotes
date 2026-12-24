//! `texnotes-mcp [--allow-edits] <notebook folder>`: the MCP server on its
//! own, for development and for computers without the app. The app runs the
//! same server as `TeXnotes mcp …`.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(texnotes_mcp::cli(&args));
}
