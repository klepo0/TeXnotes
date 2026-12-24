//! The server end to end: JSON-RPC lines in, lines out, on a made-up notebook.

use std::io::Cursor;
use std::path::Path;

use serde_json::{Value, json};
use texnotes_mcp::{Options, Server, serve};

const HEAT: &str = "---\ntitle: Heat flow\nbibliography: refs.bib\n---\n# Setting {#sec:setting}\n\n::: theorem [Smoothing] {#thm:smooth}\nIf $u_0 \\in L^2$ then $u(t)$ is smooth for $t > 0$.\n:::\n\n::: lemma {#lem:energy}\nThe energy decreases [@evans, p. 3].\n:::\n\nBy @thm:smooth, see [[Waves]].\n";
const WAVES: &str = "# Waves\n\nUnlike @thm:smooth in [[Heat flow]], waves keep their roughness \\cite{evans,strauss}.\n\n::: definition [Wave speed] {#def:speed}\nThe speed is $c$.\n:::\n";
const BIB: &str = "@book{evans,\n  author = {Evans, L. C.},\n  title = {Partial Differential Equations},\n  year = {2010}\n}\n";

fn notebook() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("Heat flow.tmd"), HEAT).unwrap();
    std::fs::create_dir(d.path().join("Physics")).unwrap();
    std::fs::write(d.path().join("Physics/Waves.tmd"), WAVES).unwrap();
    std::fs::write(d.path().join("refs.bib"), BIB).unwrap();
    d
}

fn server(root: &Path, data: &Path, edits: bool) -> Server {
    server_with(root, data, edits, false)
}

fn server_with(root: &Path, data: &Path, edits: bool, unasked: bool) -> Server {
    Server::open(Options {
        root: root.into(),
        allow_edits: edits || unasked,
        edits_without_asking: unasked,
        data_dir: data.join("data"),
        cache_dir: data.join("cache"),
    })
    .unwrap()
}

fn hash_of(path: &Path) -> String {
    cairn_core::index::hash_hex(&cairn_core::index::hash_bytes(&std::fs::read(path).unwrap()))
}

/// Input that hands the server one line per read and runs an action just
/// before a line is read, so a test can change files while the server waits.
type Action = Option<Box<dyn FnOnce()>>;

struct Script(std::collections::VecDeque<(String, Action)>);

impl std::io::Read for Script {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some((line, action)) = self.0.pop_front() else { return Ok(0) };
        if let Some(a) = action {
            a();
        }
        let b = line.as_bytes();
        assert!(b.len() <= buf.len());
        buf[..b.len()].copy_from_slice(b);
        Ok(b.len())
    }
}

/// Sends `msgs` (one per line) and returns the server's messages.
fn run(srv: &mut Server, msgs: &[Value]) -> Vec<Value> {
    let input: String = msgs.iter().map(|m| m.to_string() + "\n").collect();
    let mut out = Vec::new();
    serve(srv, Cursor::new(input), &mut out).unwrap();
    String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn init(elicit: bool) -> Value {
    let caps = if elicit { json!({"elicitation": {}}) } else { json!({}) };
    json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": caps, "clientInfo": {"name": "test", "version": "1"}}})
}

fn call(id: u64, name: &str, args: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}})
}

fn text(reply: &Value) -> &str {
    reply.pointer("/result/content/0/text").and_then(Value::as_str).unwrap()
}

fn is_error(reply: &Value) -> bool {
    reply.pointer("/result/isError") == Some(&json!(true))
}

fn by_id(out: &[Value], id: u64) -> &Value {
    out.iter().find(|m| m["id"] == json!(id) && m.get("method").is_none()).unwrap()
}

#[test]
fn reads_searches_and_finds_structure() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), false);
    let out = run(
        &mut srv,
        &[
            init(false),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            call(2, "search_notes", json!({"query": "roughness"})),
            call(3, "read_note", json!({"path": "Waves"})),
            call(4, "find_results", json!({"kind": "thm"})),
            call(5, "find_label", json!({"key": "thm:smooth"})),
            call(6, "find_citations", json!({"key": "evans"})),
            call(7, "note_links", json!({"path": "Heat flow.tmd"})),
            call(8, "note_to_latex", json!({"path": "Heat flow.tmd"})),
            call(9, "edit_note", json!({"path": "Waves", "old_text": "c", "new_text": "d"})),
            call(10, "read_note", json!({"path": ".cairn/settings.json"})),
            call(11, "read_note", json!({"path": "../secret.tmd"})),
        ],
    );
    let init = by_id(&out, 0);
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert!(init["result"]["instructions"].as_str().unwrap().contains("read-only"));

    let names: Vec<&str> = by_id(&out, 1)["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"find_results") && !names.contains(&"edit_note"), "{names:?}");

    assert!(text(by_id(&out, 2)).contains("Physics/Waves.tmd"));
    let read = text(by_id(&out, 3));
    assert!(read.starts_with("path: Physics/Waves.tmd\nhash: "), "{read}");
    assert!(read.contains("waves keep their roughness"));

    let results: Value = serde_json::from_str(text(by_id(&out, 4))).unwrap();
    assert_eq!(results["total"], 1);
    assert_eq!(results["results"][0]["title"], "Smoothing");
    assert_eq!(results["results"][0]["label"], "thm:smooth");
    assert_eq!(results["results"][0]["lines"], "7–9");

    let label: Value = serde_json::from_str(text(by_id(&out, 5))).unwrap();
    assert_eq!(label["definedAt"][0]["path"], "Heat flow.tmd");
    assert!(label["definedAt"][0]["text"].as_str().unwrap().contains("smooth for $t > 0$"));
    let refs: Vec<&str> = label["referencedAt"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap()).collect();
    assert_eq!(refs, vec!["Heat flow.tmd", "Physics/Waves.tmd"]);

    let cites: Value = serde_json::from_str(text(by_id(&out, 6))).unwrap();
    assert_eq!(cites["bib"]["file"], "refs.bib");
    assert!(cites["bib"]["entry"].as_str().unwrap().contains("Partial Differential Equations"));
    assert_eq!(cites["citedAt"].as_array().unwrap().len(), 2);

    let links: Value = serde_json::from_str(text(by_id(&out, 7))).unwrap();
    assert_eq!(links["linksTo"][0]["note"], "Physics/Waves.tmd");
    assert_eq!(links["linkedFrom"][0]["from"], "Physics/Waves.tmd");

    let tex = text(by_id(&out, 8));
    assert!(tex.contains("\\begin{theorem}[Smoothing]") && tex.contains("\\label{thm:smooth}"), "{tex}");

    // Read-only: edits are refused, and nothing changed.
    assert!(is_error(by_id(&out, 9)) && text(by_id(&out, 9)).contains("read-only"));
    assert_eq!(std::fs::read_to_string(nb.path().join("Physics/Waves.tmd")).unwrap(), WAVES);
    // Hidden files and paths out of the notebook are not notes.
    assert!(is_error(by_id(&out, 10)));
    assert!(is_error(by_id(&out, 11)));
}

#[test]
fn edits_ask_the_person_first() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let waves = hash_of(&nb.path().join("Physics/Waves.tmd"));
    // The answers to the server's questions come after the calls; the server
    // waits for each and keeps the other messages for later.
    let out = run(
        &mut srv,
        &[
            init(true),
            call(1, "edit_note", json!({"path": "Waves", "old_text": "The speed is $c$.", "new_text": "The speed is $c > 0$.", "expected_hash": waves})),
            json!({"jsonrpc": "2.0", "method": "notifications/progress", "params": {}}),
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-1", "result": {"action": "decline"}}),
            call(2, "create_note", json!({"path": "New/Idea.tmd", "content": "# Idea\n"})),
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-2", "result": {"action": "accept", "content": {}}}),
            call(3, "export_latex", json!({"path": "Heat flow"})),
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-3", "result": {"action": "accept"}}),
        ],
    );
    let asks: Vec<&Value> = out.iter().filter(|m| m["method"] == "elicitation/create").collect();
    assert_eq!(asks.len(), 3);
    assert!(asks[0]["params"]["message"].as_str().unwrap().contains("edit \"Physics/Waves.tmd\""));

    assert!(is_error(by_id(&out, 1)) && text(by_id(&out, 1)).contains("said no"));
    assert_eq!(std::fs::read_to_string(nb.path().join("Physics/Waves.tmd")).unwrap(), WAVES);

    assert!(!is_error(by_id(&out, 2)), "{}", text(by_id(&out, 2)));
    assert_eq!(std::fs::read_to_string(nb.path().join("New/Idea.tmd")).unwrap(), "# Idea\n");

    assert_eq!(text(by_id(&out, 3)), "Exported Heat flow.tmd to Heat flow.tex.");
    let tex = std::fs::read_to_string(nb.path().join("Heat flow.tex")).unwrap();
    assert!(tex.starts_with("% Made by TeXnotes from Heat flow.tmd"));
    // The record of what TeXnotes made, where the app keeps it.
    assert!(data.path().join("data/texmark-outputs.json").exists());
}

#[test]
fn edits_without_a_question_form_and_stale_hashes() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server_with(nb.path(), data.path(), true, true);
    let waves = hash_of(&nb.path().join("Physics/Waves.tmd"));
    let heat = hash_of(&nb.path().join("Heat flow.tmd"));
    // A hand-written Waves.tex next to a note is never replaced by Export.
    std::fs::write(nb.path().join("Physics/Waves.tex"), "% mine\n").unwrap();
    let out = run(
        &mut srv,
        &[
            init(false),
            call(1, "edit_note", json!({"path": "Physics/Waves.tmd", "old_text": "$c$", "new_text": "$c_0$", "expected_hash": "0000"})),
            call(2, "edit_note", json!({"path": "Physics/Waves.tmd", "old_text": "$c$", "new_text": "$c_0$", "expected_hash": waves})),
            call(3, "replace_note", json!({"path": "Physics/Waves.tmd", "content": "x", "expected_hash": "0000"})),
            call(4, "edit_note", json!({"path": "Heat flow", "old_text": "smooth", "new_text": "regular", "expected_hash": heat})),
            call(7, "edit_note", json!({"path": "Heat flow", "old_text": "Setting", "new_text": "Set-up"})),
            call(5, "create_note", json!({"path": "Heat flow.tmd", "content": "x"})),
            call(6, "export_latex", json!({"path": "Waves"})),
        ],
    );
    assert!(!out.iter().any(|m| m["method"] == "elicitation/create"));
    assert!(text(by_id(&out, 1)).contains("changed since it was read"));
    assert!(!is_error(by_id(&out, 2)));
    assert!(std::fs::read_to_string(nb.path().join("Physics/Waves.tmd")).unwrap().contains("The speed is $c_0$."));
    assert!(is_error(by_id(&out, 3)));
    assert!(text(by_id(&out, 4)).contains("appears 3 times"), "{}", text(by_id(&out, 4)));
    assert!(text(by_id(&out, 5)).contains("already exists"));
    assert_eq!(text(by_id(&out, 6)), "Exported Physics/Waves.tmd to Physics/Waves.tmd.tex.");
    assert_eq!(std::fs::read_to_string(nb.path().join("Physics/Waves.tex")).unwrap(), "% mine\n");
    // An edit always needs the hash of the text it was read from.
    assert!(is_error(by_id(&out, 7)) && text(by_id(&out, 7)).contains("expected_hash"));
}

#[test]
fn a_client_that_cannot_ask_gets_no_changes() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let waves = hash_of(&nb.path().join("Physics/Waves.tmd"));
    let out = run(
        &mut srv,
        &[
            init(false),
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            call(2, "edit_note", json!({"path": "Waves", "old_text": "$c$", "new_text": "$d$", "expected_hash": waves})),
            call(3, "create_note", json!({"path": "X.tmd", "content": "x"})),
        ],
    );
    assert!(by_id(&out, 0)["result"]["instructions"].as_str().unwrap().contains("--allow-edits-without-asking"));
    let names: Vec<&str> = by_id(&out, 1)["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert!(!names.contains(&"edit_note") && !names.contains(&"create_note"), "{names:?}");
    for id in [2, 3] {
        assert!(is_error(by_id(&out, id)) && text(by_id(&out, id)).contains("Nothing was changed"), "{}", text(by_id(&out, id)));
    }
    assert_eq!(std::fs::read_to_string(nb.path().join("Physics/Waves.tmd")).unwrap(), WAVES);
    assert!(!nb.path().join("X.tmd").exists());
}

#[test]
fn export_is_of_the_revision_the_person_said_yes_to() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let note = nb.path().join("Heat flow.tmd");
    let lines: Vec<(Value, Action)> = vec![
        (init(true), None),
        (call(1, "export_latex", json!({"path": "Heat flow"})), None),
        // The note changes on disk while the question is open.
        (
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-1", "result": {"action": "accept"}}),
            Some(Box::new(move || std::fs::write(&note, "# Rewritten meanwhile, and longer\n").unwrap())),
        ),
    ];
    let script = Script(lines.into_iter().map(|(m, a)| (m.to_string() + "\n", a)).collect());
    let mut out = Vec::new();
    serve(&mut srv, std::io::BufReader::new(script), &mut out).unwrap();
    let out: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert!(is_error(by_id(&out, 1)) && text(by_id(&out, 1)).contains("changed while you were asked"), "{}", text(by_id(&out, 1)));
    assert!(!nb.path().join("Heat flow.tex").exists());
}

#[test]
fn sees_changes_made_on_disk_between_calls() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), false);
    run(&mut srv, &[init(false)]);
    std::fs::write(nb.path().join("Later.tmd"), "::: lemma [Fresh] {#lem:fresh}\nNew.\n:::\n").unwrap();
    let out = run(&mut srv, &[call(1, "find_results", json!({"query": "fresh"}))]);
    assert!(text(by_id(&out, 1)).contains("Later.tmd"));
}

#[test]
fn a_cancelled_call_changes_nothing_even_if_approved_later() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let out = run(
        &mut srv,
        &[
            init(true),
            call(1, "create_note", json!({"path": "Late.tmd", "content": "x"})),
            json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1, "reason": "user stopped"}}),
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-1", "result": {"action": "accept"}}),
            // A request cancelled before its turn is not run either.
            call(2, "create_note", json!({"path": "Later.tmd", "content": "x"})),
            json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 3}}),
            call(3, "find_results", json!({})),
            json!({"jsonrpc": "2.0", "id": "texnotes-ask-2", "result": {"action": "accept"}}),
            json!({"jsonrpc": "2.0", "id": 4, "method": "ping"}),
        ],
    );
    assert!(!nb.path().join("Late.tmd").exists());
    assert!(!out.iter().any(|m| m["id"] == json!(1) || m["id"] == json!(3)), "{out:?}");
    // The call that was not cancelled went on, and so does the connection.
    assert!(nb.path().join("Later.tmd").exists());
    assert!(!is_error(by_id(&out, 2)));
    assert_eq!(by_id(&out, 4)["result"], json!({}));
}

#[test]
fn a_client_with_only_url_questions_gets_no_changes() {
    let nb = notebook();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let mut url_only = init(false);
    url_only["params"]["capabilities"] = json!({"elicitation": {"url": {}}});
    let mut form = init(false);
    form["params"]["capabilities"] = json!({"elicitation": {"form": {}, "url": {}}});
    let tools = |out: &[Value]| -> Vec<String> {
        by_id(out, 1)["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
    };
    let out = run(&mut srv, &[url_only, json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})]);
    assert!(!tools(&out).contains(&"edit_note".to_string()));
    let out = run(&mut srv, &[form, json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})]);
    assert!(tools(&out).contains(&"edit_note".to_string()));
}

#[cfg(unix)]
#[test]
fn links_out_of_the_notebook_are_not_followed() {
    let nb = notebook();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "#secrettag\n\n::: theorem {#thm:secret}\nPrivate words.\n:::\n").unwrap();
    std::fs::create_dir(outside.path().join("dir")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("secret.md"), nb.path().join("Alias.md")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("dir"), nb.path().join("Elsewhere")).unwrap();
    let data = tempfile::tempdir().unwrap();
    let mut srv = server(nb.path(), data.path(), true);
    let alias = hash_of(&nb.path().join("Alias.md"));
    let out = run(
        &mut srv,
        &[
            init(true),
            call(1, "read_note", json!({"path": "Alias.md"})),
            call(2, "search_notes", json!({"query": "private"})),
            call(3, "find_label", json!({"key": "thm:secret"})),
            call(4, "list_notes", json!({})),
            call(5, "edit_note", json!({"path": "Alias.md", "old_text": "Private", "new_text": "Public", "expected_hash": alias})),
            call(6, "create_note", json!({"path": "Elsewhere/New.tmd", "content": "x"})),
            call(7, "notebook_overview", json!({})),
        ],
    );
    let overview: Value = serde_json::from_str(text(by_id(&out, 7))).unwrap();
    assert_eq!(overview["notes"], 2, "{overview}");
    assert!(!overview["tags"].to_string().contains("secrettag"), "{overview}");
    assert!(!overview["topFolders"].to_string().contains("Elsewhere"), "{overview}");
    assert!(is_error(by_id(&out, 1)));
    assert!(!text(by_id(&out, 2)).contains("Alias"));
    assert!(text(by_id(&out, 3)).starts_with("No label"));
    assert!(!text(by_id(&out, 4)).contains("Alias"));
    assert!(is_error(by_id(&out, 5)) && is_error(by_id(&out, 6)));
    assert!(!out.iter().any(|m| m["method"] == "elicitation/create"));
    assert!(std::fs::read_to_string(outside.path().join("secret.md")).unwrap().contains("Private"));
    assert!(!outside.path().join("dir/New.tmd").exists());
}
