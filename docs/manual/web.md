# iPhone, iPad and other browsers (web version)

TeXnotes also runs in a web browser, which is how it works on an iPhone or iPad. It is the same app as on the desktop (the editor, Live Preview, maths, theorems, references, LaTeX completion, search, links, tags, the graph and plugins), with two differences (and renderer plugins, such as the TeXglass plugin, draw `.tex` files only on the desktop: see [Plugins](plugins.md#renderer-plugins)):

- **Notes are kept in the browser**, not in a folder. Each browser has its own notebooks, private to it.
- **Sync goes through GitHub's web API**, with an access token, to the same kind of repository the desktop app syncs with. Connect the phone and the computer to the same repository and they share the notes.

The web version needs nothing from the network once it has opened, except GitHub for sync: notes open and save offline, and sync catches up when the phone is online again.

## Where it is

The web version is at **https://texnotes-app.github.io/**. It has that address to itself: a web browser keeps one website's data apart from another's by its address up to the first `/` (its origin), and no other site is served from `texnotes-app.github.io`, so no other site can read the notes and the token it keeps.

You can also put it up yourself, at an address of its own: see [Building and hosting it](#building-and-hosting-it).

## Put it on the Home Screen

On an iPhone or iPad, open the web version in Safari, press **Share**, then **Add to Home Screen**. TeXnotes then opens from its icon like an app, full screen, also offline.

Use it from the Home Screen icon. Safari may delete what a website keeps after a few weeks without a visit, but not what a Home Screen app keeps, so notes kept in a Safari tab are less safe than notes kept in the Home Screen app. A notebook that syncs is safe either way: its notes are in the repository too. The Home Screen app and Safari keep separate notes, so a notebook made in Safari is not in the Home Screen app.

## Get your notes from the desktop app

1. On the computer, set up sync with a GitHub repository, if it is not set up yet: see [Sync with Git and GitHub](sync.md).
2. Make a fine-grained access token for the repository, as in [With an access token](sync.md#with-an-access-token): **Only select repositories**, the notebook's repository, and read and write access to **Contents**. You can use the same token as the computer, or make one for the phone so you can revoke it alone.
3. In the web version, press **Create a notebook** and give it a name.
4. Open **Settings**, then **Sync**, and enter the repository's address (such as `https://github.com/you/notes`), the token, and a name for this device (`iPhone` is filled in). Press **Connect and sync**.

The notes arrive in the first sync. From then on, sync runs about 10 seconds after you stop typing, every minute while the app is open, and when it comes back to the screen. **Sync now** in Settings, or a tap on the sync status in the status bar, syncs at once.

The web version follows the desktop app's rules for [conflicts](sync.md#conflicts): text edited on both devices is merged line by line, and when both changed the same lines, this device keeps its version and the other one is saved as a conflict copy, such as `Groups (conflict 2026-12-29 1530 iPhone).tmd`. [Version history](sync.md#renames-deleted-files-and-version-history) works too: it reads the note's commits from GitHub.

The token is kept in the browser on this device and sent only to `api.github.com`.

## What the web version cannot do

- **Sign in with GitHub.** GitHub's sign-in for apps does not answer web pages, so the web version connects with an access token only.
- **Other Git hosts.** It syncs with GitHub only, not with GitLab, Gitea or a self-hosted server.
- **Build PDF** needs LaTeX on a computer. **Export to LaTeX** works: it writes the `.tex` next to the note, and sync takes it to the computer.
- **AI apps (MCP)** connect to the desktop app only.
- **Folders on the device.** Notebooks live in the browser; there is no folder to open in other apps. Images you paste or add are kept and synced with the notes.
- Deleted notes go to a hidden `.trash` folder in the browser, not to a system trash, and are not synced.
- A repository with more files than GitHub lists at once (about 100,000) cannot be synced from the web version.

## Building and hosting it

`npm run build:web` in `app/` builds the web version into `app/dist-web/`: plain files that any static web host can serve. The site at https://texnotes-app.github.io/ is built from `main` by a workflow in the [texnotes-app/texnotes-app.github.io](https://github.com/texnotes-app/texnotes-app.github.io) repository, within an hour of each change once CI has passed on it, web end-to-end test included (or at once when run by hand); until then the site keeps the last version that passed. https://texnotes-app.github.io/commit.txt names the commit it serves. To put it up yourself, serve those files from an address of its own (its own domain or subdomain): a site that shares its origin with other pages shares its notes and token with them. `npm run dev:web` serves it for development at http://localhost:1430/. The browser backend is in `app/src/web/`; the build puts it in place of the one that talks to the desktop app (`app/src/lib/backend.ts`), so the rest of the app is the same code. See [Building from source](building.md#web-version).
