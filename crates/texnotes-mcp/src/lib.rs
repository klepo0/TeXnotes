//! TeXnotes MCP server: lets an AI app on this computer (Claude Desktop,
//! Claude Code, Cursor, VS Code, …) search and read one notebook, find its
//! theorems, labels and citations, and, when the person allows it, create
//! and edit notes, export them to LaTeX and build their PDFs.
//!
//! It speaks the Model Context Protocol over stdio: the AI app starts
//! `TeXnotes mcp <notebook folder>` (or the `texnotes-mcp` binary) and talks
//! to it on stdin/stdout, one JSON-RPC message per line. Nothing listens on
//! the network. It works on the notebook's files directly, through
//! cairn-core, so it runs with or without the app open; the app sees its
//! changes as it sees any change on disk.
//!
//! Changes are off unless the server is started with `--allow-edits`, and
//! even then each change is put to the person first through the AI app's
//! question form (MCP elicitation); an app without one gets no changes.
//! `--allow-edits-without-asking` lets such an app change files with only its
//! own tool approval, which the tools' hints ask for, before each change.

pub mod latex;
pub mod scan;
mod tools;

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use cairn_core::{StdFs, TrashMode, Vault};
use serde_json::{Value, json};

/// The protocol versions this server speaks, newest first.
const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// The app's identifier: its data and cache folders are named after it.
const APP_ID: &str = "app.texmark.notes";

pub struct Options {
    /// The notebook folder.
    pub root: PathBuf,
    /// Offer the tools that change files, each change asked of the person
    /// through the client (MCP elicitation). Without a client that can ask,
    /// changes stay off unless `edits_without_asking`.
    pub allow_edits: bool,
    /// Changes through a client that cannot ask the person: its own tool
    /// approval, if any, is all that stands before them
    /// (`--allow-edits-without-asking`).
    pub edits_without_asking: bool,
    /// The app's local data folder (where it records what Export and Build
    /// PDF made) and cache folder (where Build PDF runs LaTeX).
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
}

impl Options {
    /// Options for the notebook `root`, with the app's own folders.
    pub fn new(root: PathBuf, allow_edits: bool, edits_without_asking: bool) -> Options {
        let data_dir = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join(APP_ID);
        let cache_dir = dirs::cache_dir().unwrap_or_else(std::env::temp_dir).join(APP_ID);
        Options { root, allow_edits: allow_edits || edits_without_asking, edits_without_asking, data_dir, cache_dir }
    }
}

pub struct Server {
    vault: Arc<Vault>,
    opts: Options,
    /// The client can ask the person a question (MCP elicitation).
    elicit: bool,
    next_id: u64,
}

impl Server {
    /// Changes are offered on this connection: allowed, and either the client
    /// can ask the person or the person allowed changes without asking.
    pub(crate) fn edits(&self) -> bool {
        self.opts.allow_edits && (self.elicit || self.opts.edits_without_asking)
    }

    pub fn open(opts: Options) -> Result<Server, String> {
        let root = std::fs::canonicalize(&opts.root)
            .map_err(|e| format!("cannot open the notebook folder {}: {e}", opts.root.display()))?;
        if !root.is_dir() {
            return Err(format!("{} is not a folder", root.display()));
        }
        let fs = StdFs::new(root.clone(), TrashMode::Vault).map_err(|e| e.to_string())?;
        let vault = Vault::open(Arc::new(fs)).map_err(|e| e.to_string())?;
        Ok(Server { vault: Arc::new(vault), opts: Options { root, ..opts }, elicit: false, next_id: 0 })
    }
}

/// The connection to the client: messages read but not handled yet (while
/// waiting for the answer to a question) and the output.
struct Conn<'a, R: BufRead, W: Write> {
    input: std::io::Lines<R>,
    out: &'a mut W,
    pending: VecDeque<Value>,
    /// Requests the client cancelled (their ids as JSON text).
    cancelled: HashSet<String>,
}

/// The request a `notifications/cancelled` message cancels, as JSON text.
fn cancels(m: &Value) -> Option<String> {
    if m.get("method").and_then(Value::as_str) != Some("notifications/cancelled") {
        return None;
    }
    m.pointer("/params/requestId").map(Value::to_string)
}

impl<R: BufRead, W: Write> Conn<'_, R, W> {
    fn send(&mut self, msg: &Value) -> std::io::Result<()> {
        let mut s = serde_json::to_string(msg)?;
        s.push('\n');
        self.out.write_all(s.as_bytes())?;
        self.out.flush()
    }

    /// The next message from the client, or `None` at the end of input.
    fn next(&mut self) -> std::io::Result<Option<Value>> {
        if let Some(m) = self.pending.pop_front() {
            return Ok(Some(m));
        }
        loop {
            let Some(line) = self.input.next().transpose()? else { return Ok(None) };
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(v) => return Ok(Some(v)),
                Err(e) => {
                    self.send(&json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": format!("parse error: {e}")}}))?;
                }
            }
        }
    }
}

/// What the person answered when asked to allow a change.
pub(crate) enum Answer {
    Yes,
    No,
    /// The client cannot ask: its approval of the tool call stands for it.
    CannotAsk,
    /// The client cancelled the tool call while the person was being asked.
    Cancelled,
}

/// Lets tools ask the person (through the client) while they run.
pub(crate) trait Ask {
    fn ask(&mut self, message: &str) -> std::io::Result<Answer>;
}

struct Asker<'c, 'a, R: BufRead, W: Write> {
    conn: &'c mut Conn<'a, R, W>,
    /// The tool call being run (its id as JSON text).
    call: String,
    elicit: bool,
    next_id: &'c mut u64,
}

impl<R: BufRead, W: Write> Ask for Asker<'_, '_, R, W> {
    fn ask(&mut self, message: &str) -> std::io::Result<Answer> {
        if !self.elicit {
            return Ok(Answer::CannotAsk);
        }
        *self.next_id += 1;
        let id = format!("texnotes-ask-{}", self.next_id);
        self.conn.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "elicitation/create",
            "params": {"message": message, "requestedSchema": {"type": "object", "properties": {}}},
        }))?;
        // Wait for the answer; keep whatever else comes for later.
        let mut held = Vec::new();
        let answer = loop {
            let Some(m) = self.conn.next()? else { break Answer::No };
            if let Some(c) = cancels(&m) {
                let ours = c == self.call;
                self.conn.cancelled.insert(c);
                if ours {
                    // Nothing more is done for this call, whatever the person answers later.
                    break Answer::Cancelled;
                }
                continue;
            }
            if m.get("id").and_then(Value::as_str) == Some(id.as_str()) && m.get("method").is_none() {
                let action = m.pointer("/result/action").and_then(Value::as_str);
                break if action == Some("accept") { Answer::Yes } else { Answer::No };
            }
            held.push(m);
        };
        self.conn.pending.extend(held);
        Ok(answer)
    }
}

/// Serves MCP on `input`/`output` until the input ends.
pub fn serve<R: BufRead, W: Write>(srv: &mut Server, input: R, output: &mut W) -> std::io::Result<()> {
    let mut conn = Conn { input: input.lines(), out: output, pending: VecDeque::new(), cancelled: HashSet::new() };
    while let Some(msg) = conn.next()? {
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        if method.is_empty() {
            // A response to nothing we asked, or a stray: ignore.
            continue;
        }
        if let Some(c) = cancels(&msg) {
            conn.cancelled.insert(c);
            continue;
        }
        let Some(id) = id else {
            // Other notifications (initialized, progress, …) need no answer.
            continue;
        };
        // A request cancelled before its turn came: not run, not answered.
        if conn.cancelled.remove(&id.to_string()) {
            continue;
        }
        let reply = match method.as_str() {
            "initialize" => Ok(srv.initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({"tools": tools::list(srv.edits())})),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                let edits = srv.edits();
                let mut asker = Asker { conn: &mut conn, call: id.to_string(), elicit: srv.elicit, next_id: &mut srv.next_id };
                let r = tools::call(&srv.vault, &srv.opts, edits, &mut asker, &name, &args)?;
                // A cancelled call gets no answer (MCP cancellation).
                if conn.cancelled.remove(&id.to_string()) {
                    continue;
                }
                Ok(match r {
                    Ok(text) => json!({"content": [{"type": "text", "text": text}]}),
                    Err(text) => json!({"content": [{"type": "text", "text": text}], "isError": true}),
                })
            }
            "resources/list" => Ok(json!({"resources": []})),
            "prompts/list" => Ok(json!({"prompts": []})),
            _ => Err((-32601, format!("method not found: {method}"))),
        };
        let msg = match reply {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err((code, message)) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
        };
        conn.send(&msg)?;
    }
    Ok(())
}

impl Server {
    fn initialize(&mut self, params: &Value) -> Value {
        let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
        let version = VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(VERSIONS[0]);
        // Form questions: `elicitation: {}` (before modes existed) or with
        // `form`. A client that offers only `url` cannot show one.
        self.elicit = params
            .pointer("/capabilities/elicitation")
            .and_then(Value::as_object)
            .is_some_and(|e| e.is_empty() || e.contains_key("form"));
        json!({
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": false}},
            "serverInfo": {"name": "texnotes", "title": "TeXnotes", "version": env!("CARGO_PKG_VERSION")},
            "instructions": tools::instructions(&self.opts, self.edits()),
        })
    }
}

const USAGE: &str = "TeXnotes MCP server: lets an AI app on this computer read (and, with --allow-edits, change) one notebook.

Usage: TeXnotes mcp [--allow-edits | --allow-edits-without-asking] <notebook folder>
       texnotes-mcp [same]

--allow-edits                 offer tools that change notes; each change is
                              asked of you through the AI app (MCP elicitation).
                              An AI app that cannot ask gets no such tools.
--allow-edits-without-asking  offer them to any AI app; only its own tool
                              approval, if it has one, stands before a change.

The AI app starts this command itself and talks to it on stdin and stdout.
See docs/manual/ai-apps.md for how to add it to Claude Desktop, Claude Code,
Cursor or VS Code.";

/// Runs the server from command-line arguments (without the program name,
/// or the `mcp` of `TeXnotes mcp`). Returns the exit code.
pub fn cli(args: &[String]) -> i32 {
    let mut allow_edits = false;
    let mut unasked = false;
    let mut root: Option<PathBuf> = None;
    for a in args {
        match a.as_str() {
            "--allow-edits" => allow_edits = true,
            "--allow-edits-without-asking" => unasked = true,
            "-h" | "--help" => {
                eprintln!("{USAGE}");
                return 0;
            }
            "--version" => {
                eprintln!("texnotes-mcp {}", env!("CARGO_PKG_VERSION"));
                return 0;
            }
            s if s.starts_with("--") => {
                eprintln!("unknown option {s}\n\n{USAGE}");
                return 2;
            }
            s => {
                if root.is_some() {
                    eprintln!("give one notebook folder\n\n{USAGE}");
                    return 2;
                }
                root = Some(PathBuf::from(s));
            }
        }
    }
    let Some(root) = root else {
        eprintln!("{USAGE}");
        return 2;
    };
    let mut srv = match Server::open(Options::new(root, allow_edits, unasked)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("texnotes-mcp: {e}");
            return 1;
        }
    };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    match serve(&mut srv, stdin.lock(), &mut stdout) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("texnotes-mcp: {e}");
            1
        }
    }
}
