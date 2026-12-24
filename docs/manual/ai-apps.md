# AI apps (MCP)

TeXnotes can let an AI app on your computer work with a notebook: Claude Desktop, Claude Code, Cursor, VS Code and other apps that speak the [Model Context Protocol](https://modelcontextprotocol.io) (MCP). The AI app can then search and read your notes, follow the links between them, find theorems, labels and citations, and, if you allow it, create and edit notes, export them to LaTeX and build their PDFs. The AI app uses its own account and model; TeXnotes sends nothing anywhere.

It is off until you add it to an AI app. The AI app starts TeXnotes' MCP server itself, on your computer, and talks to it through a pipe: nothing listens on the network. The server works on the notebook's files directly, so TeXnotes itself does not need to be open, and when it is, it shows the AI app's changes as it shows any change made on disk. It serves one notebook, the folder you give it, and never reads or writes outside it or in its hidden folders such as `.cairn`.

The desktop app only: Android has no MCP server.

## Add it to an AI app

1. Open the notebook in TeXnotes.
2. Run **Copy setup for AI apps (MCP)** from the command palette (Ctrl+P). It copies an entry like this, with your own paths:

   ```json
   {
     "mcpServers": {
       "texnotes-maths": {
         "command": "C:\\Users\\you\\AppData\\Local\\TeXnotes\\cairn.exe",
         "args": ["mcp", "C:\\Users\\you\\Documents\\Maths"]
       }
     }
   }
   ```

3. Paste it into the AI app's MCP settings:
   - **Claude Desktop:** Settings, Developer, Edit Config opens `claude_desktop_config.json`. Put the entry inside its `"mcpServers"` (add that if the file has none), save, and restart Claude Desktop.
   - **Claude Code:** `claude mcp add texnotes -- "<command>" mcp "<notebook folder>"`, with the command and folder from the copied entry.
   - **Cursor:** `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` for every project, takes the same `"mcpServers"` entry.
   - **VS Code:** MCP: Add Server in the command palette, or `.vscode/mcp.json`, where the entry goes under `"servers"` instead of `"mcpServers"`.

The command is the program itself, `cairn.exe` in the install folder on Windows (see [Windows](windows.md)), followed by `mcp` and the notebook's folder. For a second notebook, add a second entry with another name and folder.

## Reading, and allowing changes

The entry as copied can only read. To let the AI app change notes too, add `"--allow-edits"` to its arguments:

```json
"args": ["mcp", "--allow-edits", "C:\\Users\\you\\Documents\\Maths"]
```

Even then, you are asked before each change: the AI app shows the server's own question, with what will change, and nothing changes unless you say yes. This needs an AI app that can show a server's question (MCP elicitation), as VS Code and others can. An AI app that cannot gets no tools that change files, and the server tells it why.

For such an AI app, `"--allow-edits-without-asking"` in place of `"--allow-edits"` offers the changing tools anyway. Then the server cannot ask you, and only the AI app's own approval of each tool call, if it has one and you have not told it to always allow the tool, stands before a change. The server marks those tools as changing files so that apps which ask do.

Edits never overwrite a note that changed since the AI app read it: every edit carries the hash of the text it was read from, so the AI app must read the note again first. Export and Build PDF make the file from the revision you were asked about, and make nothing if the note changes meanwhile. New notes never replace an existing file, and Export and Build PDF replace only what they made from the same note before, as in the app. Nothing is deleted or renamed.

## What the AI app can do

Reading (always):

| Tool | What it does |
| --- | --- |
| `notebook_overview` | The notebook's folder, how many notes it has, its top folders, tags and `.bib` files. |
| `list_notes` | Notes by path, with their titles, in the whole notebook or one folder. |
| `search_notes` | Full-text search, with the same query syntax as the app's search. |
| `read_note` | A note's text, in parts for long notes. |
| `note_links` | A note's headings, its links and embeds, and the notes that link to it. |
| `find_results` | Theorems, lemmas, definitions, remarks and the other theorem kinds, by kind, note or words. |
| `find_label` | Where a label such as `thm:main` is defined and every `@thm:main`, `\ref`, `\cref` or `\eqref` to it. |
| `find_citations` | A citation key's `.bib` entry and the notes that cite it, the keys a note cites, or every cited key. |
| `note_to_latex` | The note as a LaTeX document, as Export to LaTeX makes it, without writing a file. |

Changing (only with `--allow-edits`, and asked first, or with `--allow-edits-without-asking`):

| Tool | What it does |
| --- | --- |
| `create_note` | A new `.tmd` or `.md` note. |
| `edit_note` | Replaces one passage of a note. |
| `replace_note` | Replaces a note's whole text. |
| `export_latex` | Export to LaTeX: the `.tex` next to the note. |
| `build_pdf` | Build PDF with LaTeX, with this computer's TeX Live or MiKTeX, or LaTeX's errors when it fails. |

The server also tells the AI app how TeXmark is written, so the notes it writes use `::: theorem`, `@thm:x`, `[@key]` and the rest.

`find_results` and `find_label` give each block's kind, title, label and lines, not its number: "Theorem 1.2" is worked out when the note is drawn, so the AI app should read the note or look at TeXnotes for numbers.

## Without the app

For a computer without TeXnotes installed, or for development, the server is also a program of its own, `texnotes-mcp`, built from `crates/texnotes-mcp`:

```bash
cargo build --release -p texnotes-mcp
target/release/texnotes-mcp --allow-edits ~/Notes
```

It takes the same arguments as `cairn mcp`.
