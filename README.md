<p align="center">
  <img src="app/src-tauri/icons/icon.png" width="112" alt="TeXnotes logo: a page with a curly d">
</p>

<h1 align="center">TeXnotes</h1>

TeXnotes is a local-first notes app for mathematics, for Linux, Windows and Android, with a web version for iPhone and iPad. Notes are written in [TeXmark](https://github.com/klepo0/texmark), Markdown that is secretly LaTeX: `$x^2$` and `$$ … $$` are maths, `::: theorem` opens a theorem, `@thm:main` refers to it, and any LaTeX command still works. A notebook is an ordinary folder of `.tmd` (and `.md`) files, so you can open the same folder in VS Code, put it under Git, or back it up however you like. Sync between your devices is optional, through a Git repository such as a private one on GitHub: each sync is a commit, so the repository keeps every note's history. See [Sync with Git and GitHub](docs/manual/sync.md).

TeXnotes is based on [Cairn](https://github.com/lucas-pospor/cairn) by Lucas Pospor (MIT), and keeps its notebooks, links, graph, search, plugins and Android app. Sync goes through Git instead of Cairn's own server. What it adds is TeXmark:

- **Maths everywhere.** KaTeX draws `$…$`, `\(…\)`, `$$…$$`, `\[…\]` and `equation`, `align`, `gather` and the other display environments, in the reading view and in Live Preview as you type. A note's `\newcommand`, `\renewcommand`, `\def` and `\DeclareMathOperator` work in all its formulas. The editor completes LaTeX commands, your macros, environments, labels and `.bib` keys as you type.
- **Theorems, numbered like the PDF.** `::: theorem [Title] {#thm:x}` … `:::` (or `\begin{theorem}`) shows "Theorem 1.2 (Title)." Theorem kinds share one counter within the section, sections are numbered in `.tmd` notes, and labelled equations get (1), (2), … as LaTeX numbers them.
- **References.** `@thm:x`, `\cref{…}`, `\ref{…}` and `\eqref{…}` show "Theorem 1.2", "Section 3" or "(4)" and jump there; citations `[@key, p. 3]` and `\cite{…}` show their keys; `^[…]` and `\footnote{…}` become footnotes.
- **Export to LaTeX and Build PDF.** The commands *Export to LaTeX* and *Build PDF with LaTeX* (Ctrl+Shift+B) turn the note into a full LaTeX document with [texmark.js](https://github.com/klepo0/texmark), the same converter as the TeXmark VS Code extension. Build PDF uses `latexmk` from your own TeX Live or MiKTeX and puts the PDF next to the note.
- **Read LaTeX papers.** A `.tex` file opens as a drawn page, with its `\input` files, macros, numbering, references and reference list, so a paper sits beside your notes. See [LaTeX files](docs/manual/notebooks-and-files.md#latex-files). The [TeXglass plugin](docs/manual/plugins.md#the-texglass-plugin) draws them with TikZ pictures and many more packages.
- **Plugins.** Install a plugin file from Settings; plugins run sandboxed, with the permissions you approve, and can add commands or draw `.tex` files. See [Plugins](docs/manual/plugins.md).
- **AI apps (MCP).** Claude Desktop, Claude Code, Cursor, VS Code and other AI apps on your computer can search and read a notebook through TeXnotes' MCP server, find its theorems, labels and citations, and, if you allow it, edit notes, export them and build their PDFs, asking you before each change. See [AI apps (MCP)](docs/manual/ai-apps.md).

## Screenshots

![A TeXmark note in the reading view: title block, numbered sections, a displayed equation with its number, a theorem, a proof and a remark](docs/images/texmark-reading.png)

![The same note in Live Preview: maths, the theorem heading and references drawn while typing](docs/images/texmark-live-preview.png)

The manual is in [docs/manual](docs/manual/README.md). [Writing in TeXmark](docs/manual/texmark.md) covers what this app adds; the other pages come from Cairn and describe notebooks, links, search, sync and plugins. The [known limits](docs/manual/known-limits.md) page lists what the app does not do yet.

## Install

On Windows 10 or 11, download `TeXnotes_<version>_x64-setup.exe` from the [releases page](https://github.com/klepo0/TeXnotes/releases) and run it. The installer is not signed yet, so Windows SmartScreen warns about it: choose More info, then Run anyway. [Windows](docs/manual/windows.md) has the details. Linux and Android builds are not released yet; build them yourself as below.

On an iPhone or iPad, use the web version: open https://texnotes-app.github.io/ in Safari (coming soon: until its first build is published, that address shows a placeholder) and add it to the Home Screen, then connect it to the GitHub repository your computer syncs with. See [iPhone, iPad and other browsers](docs/manual/web.md).

## Building

To build the app yourself, see [Building from source](docs/manual/building.md).

## Tests

Core logic (file operations, change detection, link parsing and resolution, search):

```bash
cargo test -p cairn-core
```

So does Git sync (`crates/texnotes-git`). Its HTTP tests run `git http-backend`, so they need `git` installed:

```bash
cargo test -p texnotes-git
```

So does the Rust code of the app itself (`app/src-tauri`, package `cairn`). Run its unit tests with `--lib`, which builds only the tests and leaves the built app alone:

```bash
cargo test -p cairn --lib
```

UI logic (tree building, link helpers, Markdown rendering):

```bash
cd app && npm test
```

Type-check the UI:

```bash
cd app && npm run check
```

End-to-end tests drive the real app through WebDriver, so they need `tauri-driver` (the tests look for it in `~/.cargo/bin`, or set `TAURI_DRIVER`) and, on Linux, `WebKitWebDriver` (shipped with WebKitGTK on most distributions; Debian and Ubuntu package it as `webkit2gtk-driver`). WebDriver testing is not available on macOS, and the desktop end-to-end tests are run on Linux. On Windows, a run uses your own Cairn settings in `%APPDATA%\app.cairn.notes`: its test notebooks join your recent notebooks and are gone afterwards, so the next normal start opens the Welcome screen.

```bash
cargo install tauri-driver --locked
cd app && npm run e2e:build && npm run e2e
```

The tests create a throwaway notebook in the system temp folder and check the results on disk. Some of the accessibility and Android tests still connect to Cairn's old sync server and need updating for Git sync.

Run the Rust tests per crate, with `-p`. A plain `cargo build`, or `cargo test` at the workspace root, relinks `target/debug/cairn` without the UI built in. That binary expects the Vite dev server, so the end-to-end tests stop working until you run `npm run e2e:build` again.

On Linux, to run end-to-end test files without windows on your desktop, or several runs at once, use `scripts/e2e-headless.sh` from the repository root. It needs `mutter`: each run gets its own headless Wayland display (`mutter --headless`) and its own WebDriver ports (`CAIRN_WD_PORT` and `CAIRN_WD_NATIVE_PORT`). It passes its arguments to `node --test`:

```bash
scripts/e2e-headless.sh e2e/app.test.mjs
```

Two more desktop test files are in `scripts/`. `npm run e2e` does not run them, so use the headless runner:

```bash
scripts/e2e-headless.sh scripts/adv-fs-e2e.test.mjs scripts/adv-links-e2e.test.mjs
```

Android end-to-end tests run on an emulator or phone through adb (they clear the app's data). The test files share the device, so run them one at a time, from the repository root after `. scripts/android-env.sh`:

```bash
node --test --test-concurrency=1 e2e/android/*.test.mjs
```

They need a debug APK (`cd app && npx tauri android build --debug --apk --target x86_64` for the emulator).

The emulator's memory use grows over long runs. `scripts/adv-android-run-all.sh` runs each test file on a freshly booted emulator instead, using an AVD named `cairn-test`. It runs every file in `e2e/android/`, or the files you name, writes logs to `e2e/.tmp/android-run/` and prints a summary at the end:

```bash
scripts/adv-android-run-all.sh e2e/android/adv_saf.test.mjs
```

`scripts/adv-android-watchdog.sh` kills the emulator when its memory use, or the machine's free memory, crosses a limit: with `-gpu swiftshader_indirect`, its GPU emulation was seen growing to 18 GB during long runs. Pass it the emulator's process ID, for example after starting the emulator in the background:

```bash
emulator -avd cairn-test -no-window -no-audio & scripts/adv-android-watchdog.sh $!
```

`e2e/android/local_network.test.mjs` checks the Nearby devices permission (see [Sync on the local network](docs/manual/android.md#sync-on-the-local-network)). It needs an emulator with Android 17 (API 37) and skips on older ones. With an AVD named `cairn-test-37` made from the `system-images;android-37.0;google_apis;x86_64` image:

```bash
AVD=cairn-test-37 scripts/adv-android-run-all.sh e2e/android/local_network.test.mjs
```

To check it on a phone with Android 17 by hand: serve a Git repository over HTTP from a computer in the same Wi-Fi network (for example with Gitea, or `git http-backend` behind a web server) and note its address (for example `http://192.168.1.20:3000/me/notes.git`). Install the APK. If Cairn has or had the Nearby devices permission, reset it with `adb shell pm revoke app.cairn.notes android.permission.ACCESS_LOCAL_NETWORK` and `adb shell pm clear-permission-flags app.cairn.notes android.permission.ACCESS_LOCAL_NETWORK user-set user-fixed`: after a removal in Android settings alone, Android takes the first Don't allow as final. Open Settings, then Sync. Enter that address as the repository URL, fill in the rest and press Connect and sync. Android shows its prompt for nearby devices. Press Don't allow: within a few seconds, not after 30, the sync error names the server, says it is on your local network and names the setting. Press Connect and sync again and Allow: the notebook syncs. Then remove the permission in Android settings and open Cairn again: Settings, then Sync, shows "Press Sync now to allow it", no prompt shows by itself, and Sync now shows the prompt.

## Performance testing

Generate a large notebook and time how long the core takes to open and query it:

```bash
node scripts/gen-vault.mjs /tmp/big-notebook 10000
```

```bash
cargo run --release -p cairn-core --example bench_open -- /tmp/big-notebook
```

The app logs how long it took from process start to the first painted screen (`UI ready ... ms after process start`).

## Project layout

```
crates/cairn-core/   notebook (Vault in the code), file system abstraction, parser, index, search (Rust, no UI)
crates/texnotes-git/ Git sync: commit, fetch, merge rules, push, HTTPS transport for libgit2
crates/texnotes-mcp/ MCP server for AI apps
app/src-tauri/       Tauri shell: commands, file watcher, sync thread, vault:// protocol
app/src-tauri/gen/android/  Android project; SafPlugin.kt is the Storage Access Framework bridge, LocalNetworkPlugin.kt asks for the local network permission
app/src/             Svelte UI and CodeMirror extensions
app/src/web/         the web version's backend: notes in IndexedDB, index, search, sync through GitHub's API
app/web/sw.js        the web version's service worker (offline use, images in notes)
app/src/lib/corePlugins/  core plugins (Templates, Daily notes, Unique note creator, Random note)
e2e/                 end-to-end tests against the built app (WebDriver on the desktop, adb on Android)
scripts/             build, test and benchmark helpers
docs/manual/         the user manual, also on the website
site/                the website: page templates, styles and build script
docs/PLAN.md         plan, decisions, status
docs/RELEASE_NOTES.md  what is in each release
docs/images/         screenshots used in the README, the manual and the website
LICENSE              MIT license
```

## Code signing policy

The Windows installers of Cairn are not signed yet. Once code signing through SignPath is set up, they will be signed with a certificate from the SignPath Foundation: free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- Only releases built from this repository's source by the GitHub Actions workflow will be signed. The signing request will come from that workflow, and a local build is never signed.
- Committers and reviewers: [Lucas Pospor](https://github.com/lucas-pospor)
- Approvers (each release will be approved by hand before it is signed): [Lucas Pospor](https://github.com/lucas-pospor)

### Privacy policy

Cairn does not collect or send telemetry, analytics or crash reports, and it does not check for updates. It makes network connections in only two cases:

- **Sync**, if you connect a Git repository. TeXnotes then talks to the repository address you entered, and only to it, and, if you sign in with GitHub, to github.com and api.github.com for the sign-in and the list of repositories you let it use. What the repository holds is described under [What the repository can see](docs/manual/sync.md#what-the-repository-can-see).
- **The web version** talks to the site that serves it (only to load the app) and, for sync, to `api.github.com` with your token. It keeps notes, settings and the token in the browser on your device.
- **Remote images.** A note that links to an image by an `https://` address makes the window load that image from its host, which then sees your IP address and the request. Cairn loads no other remote content, and plugins have no network access.

Cairn stores your notes, settings and plugin approvals only on your device and in the notebook folder you choose.

## License

MIT (see [LICENSE](LICENSE)).
