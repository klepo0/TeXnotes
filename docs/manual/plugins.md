# Plugins

A plugin is a JavaScript file in `.cairn/plugins/` inside the notebook folder. Turn it on under Settings, then Plugins, on each device where it should run. Each plugin runs in its own sandbox (a Web Worker) with no access to the page, the network or the file system. It talks to Cairn only through the `cairn` object, and only with the permissions it declares at the top of the file.

## Installing a plugin

In Settings, then Plugins, press **Install from file…** and pick the plugin's `.js` file. TeXnotes copies it into `.cairn/plugins/` (under a name made only of letters, digits, `.`, `_` and `-`) and lists it, off. Turn it on to review what it asks for and start it. Installing a file with the name of a plugin already there replaces that plugin after you confirm, and the new file is off until you turn it on again. **Remove** deletes a plugin's file from the notebook.

Each plugin in the list shows what its header says about it: version, author, licence and home page. A plugin keeps its own licence: installing one does not change TeXnotes' MIT licence, and TeXnotes' licence says nothing about the plugin's.

The [TeXglass plugin](#the-texglass-plugin) is one you can install this way.

## An example

```js
// @name Selection stats
// @description Counts the words in the selection.
// @permissions editor
cairn.commands.register("count", "Count selected words", async () => {
  const text = (await cairn.editor.getSelection()) ?? "";
  await cairn.ui.toast(`${text.split(/\s+/).filter(Boolean).length} words`);
});
```

## The API

- `cairn.commands.register(id, name, handler)` and `cairn.ui.toast(text)`: always allowed.
- `cairn.notes.list()` and `cairn.notes.read(path)`: permission `read`.
- `cairn.latex.setRenderer(render, { css, script })`: permission `render`; see [Renderer plugins](#renderer-plugins).
- `cairn.notes.write(path, content)`: permission `write`.
- `cairn.editor.activePath()`, `cairn.editor.getSelection()` and `cairn.editor.replaceSelection(text)`: permission `editor`. They act on the note on screen and give null or false while no note is shown. In the reading view, `replaceSelection` gives false, and `getSelection` gives the selection the note last had in the editor.

`notes.read` and `notes.write` reach only Markdown notes outside dot-folders, and never leave the notebook folder through a symlink.

A plugin can register up to 200 commands, which appear in the command palette and can get hotkeys. A command still running after 2 seconds shows a notice. If a plugin's command runs for more than 30 seconds, or the plugin stops responding or floods the app with messages, Cairn stops the plugin and turns it off. Plugins have no memory limit, so a plugin that keeps allocating memory can make the window go blank.

## The header

The comment lines at the top of a plugin file describe it:

```js
// @name TeXglass
// @version 1.5.1
// @author Khoa Le
// @license PolyForm-Noncommercial-1.0.0
// @homepage https://github.com/klepo0/TeXglass
// @description Draws .tex files with TeXglass.
// @permissions render
```

`@name`, `@description` and `@permissions` work as above. `@version`, `@author`, `@license` and `@homepage` (an `https://` address) are shown in Settings, then Plugins, and change nothing else. The `cairn` object is also called `texnotes`.

## Renderer plugins

A plugin with the `render` permission can draw the notebook's LaTeX files (`.tex`, `.ltx`, `.latex`) in place of TeXnotes' own converter, in the desktop app (the [web version](web.md) keeps its own converter, and says so when such a plugin starts):

```js
// @name My LaTeX drawer
// @permissions render
cairn.latex.setRenderer(async (doc) => {
  const text = await doc.read(doc.path);
  return { html: `<pre>${text.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</pre>`, title: "", warnings: [] };
}, {
  css: "pre { white-space: pre-wrap; }",
  script: "document.querySelector('pre').title = 'Drawn by my plugin';",
});
```

For each LaTeX file on screen TeXnotes calls `render(doc)` in the plugin's sandbox, with:

- `doc.path`: the file's path in the notebook.
- `doc.read(path)`: the text of a file of the notebook, or null (also for files in dot-folders and files that are not text).
- `doc.exists(path)`: whether the notebook holds that file.
- `doc.imageUrl(path)`: an address the page can show that image of the notebook at, or null if there is no such file.

Paths are plain paths inside the notebook, such as `paper/fig.png`: one that starts with `/` or has `..`, `.` or an empty part is refused. A file that a symlink leads out of the notebook or into a hidden folder reads as missing (null), and so does one that cannot be read.

These work only while that page is being drawn. `render` gives back `{ html, title, warnings }`. TeXnotes sanitizes the HTML as it does its own pages (no scripts, forms or frames), and draws it with the plugin's `css` and `script` in a frame of its own, so the stylesheet and the script reach that page and nothing else. That frame is sandboxed: its script cannot reach TeXnotes' window, its storage or your notebook, and the frame loads nothing from the network (no requests, no other pages; images and fonts only from `data:` addresses and the notebook's own images). The TeXglass plugin uses its script to lay out diagrams. The page's `<html>` carries `data-theme="light"` or `data-theme="dark"`, following TeXnotes' theme. The tab says which plugin drew the page, and draws it again when a file the plugin read changes on disk, or when a file it looked for and did not find turns up (a missing `\input` or figure arriving by sync, say): the frame then keeps its scroll position and its script, swaps the page's HTML and fires a `pageupdate` event on `document`. Links to places on the page scroll there; a web link first asks you, showing its address, before it opens in your browser (the plugin's script could otherwise send notebook text out in an address); the app's own keys, such as the command palette, work while the page has the focus, and the page takes the focus when it opens so the arrow keys scroll it.

The last plugin turned on that sets a renderer draws; when it is turned off, the one before it, or TeXnotes' own converter, draws again. A page that takes more than 30 seconds stops the plugin, as a command does.

## The TeXglass plugin

The TeXglass plugin draws `.tex` files with the current [TeXglass](https://github.com/klepo0/TeXglass) converter, which draws more than TeXnotes' own: TikZ pictures and commutative diagrams, many more packages, and the paper's own macros. It is one file, `texglass-texnotes-plugin.js`, attached to each TeXglass release and made by `node texnotes-plugin/build.js` in the TeXglass repository. Install it as above and turn it on: it asks for the `render` permission only.

Its licence is TeXglass's, PolyForm Noncommercial 1.0.0, not TeXnotes' MIT licence: free for non-commercial use. TeXnotes itself does not include it.

## Turning a plugin on

Turning a plugin on records an approval on that device, in `plugin-approvals.json` in Cairn's configuration folder (`~/.config/app.texmark.notes/` on Linux, `%APPDATA%\app.texmark.notes\` on Windows), never in the notebook folder. On Windows with a roaming profile, Windows copies that folder to the other computers you sign in to, so the approval holds there too for a notebook at the same path (see the [known limits](known-limits.md#windows)). The approval holds a hash of the plugin file and the permissions you approved, so a change to the file, or moving the notebook folder, turns the plugin off until you turn it on again.

A plugin that the notebook lists but this device has not approved stays off, and a toast says so when you open the notebook. Only `.js` files directly in `.cairn/plugins/` can run, and Settings, then Plugins, lists them. A plugin file larger than 16 MB cannot run. It can leave that list empty, and if the notebook's settings turn it on, it can keep other plugins from starting. Remove the file or make it smaller (see the [known limits](known-limits.md#files-and-links)).
