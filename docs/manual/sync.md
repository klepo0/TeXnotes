# Sync with Git and GitHub

TeXnotes syncs a notebook between your devices through a Git repository, such as a private repository on GitHub. Each device commits its changes, fetches the others', merges and pushes, so the repository always holds the whole notebook and the history of every note. Sync is optional: TeXnotes works without it.

Any Git host that serves repositories over HTTPS and takes an access token works too (GitLab, Gitea, Forgejo, Bitbucket). This page uses GitHub.

Sync does not copy files or folders whose names start with a dot. So the `.cairn` folder does not sync, and settings, CSS snippets, plugins and the font file stay on each device. Files with such names in the repository, such as `.gitignore` or a `.github/` folder, stay in the repository as they are and do not appear in the notebook. If you make a file in the notebook with the name of a folder that holds only such files, that file does not sync and the sync status lists it as skipped until you rename it.

## What the repository can see

Notes go to the repository as they are, not encrypted. Anyone who can read the repository can read your notes, and so can GitHub. Use a private repository, and give TeXnotes (or the access token) only that repository. The repository also records each device's name (as the author of its commits) and when each change was made.

TeXnotes 0.1.0 synced through a TeXnotes server of your own, with notes encrypted on each device. That server is gone from TeXnotes: a notebook that was set up for it starts with sync off, and its notes stay as they are on each device. Set up Git sync on each device as below.

## Set up sync

There are two ways to connect: **Sign in with GitHub**, or an access token, which works with any Git host. Sign in with GitHub needs a build of TeXnotes made with its GitHub App; if Settings, then Sync, shows the access token form and no Sign in with GitHub button, use an access token.

### Sign in with GitHub

1. Create a private repository on GitHub, for example `notes`, if you do not have one yet. Settings, then Sync, has a link that opens GitHub's page for a new private repository. The repository can be empty, or it can already have files: they are merged with the notebook at the first sync.
2. In Settings, then Sync, press **Sign in with GitHub**. TeXnotes shows a code such as `WDJB-MJHT`. Press **Copy code and open GitHub**, sign in to GitHub if it asks, paste the code and press Authorize. TeXnotes goes on by itself.
3. Pick the notebook's repository: TeXnotes picks none for you. The list shows the repositories you let TeXnotes use. The first time, it is empty: press **Choose repositories on GitHub**, choose **Only select repositories**, pick the notebook's repository and press Install (or Save), then **Refresh list**.
4. Check **This device's name** (the author of the device's commits, and part of the name of its conflict copies) and press **Connect and sync**. For a public repository, TeXnotes asks first, naming the repository, since anyone could read the notes there.

TeXnotes can only read and write the files of the repositories you chose. It never sees your password, and it gets no access to your other repositories, your account settings or your issues. The sign-in is kept in TeXnotes' app data on this device. It renews itself as sync runs; after about six months without a sync, sync shows "the GitHub sign-in has run out": turn sync off and sign in again. To take TeXnotes' access away, open GitHub's Settings, then Applications, then Installed GitHub Apps.

Do steps 2 to 4 on each device.

### With an access token

Where there is a Sign in with GitHub button, press **Or connect with an access token** under it.

1. A repository, as above.
2. Create a fine-grained personal access token on GitHub. The link in the form opens GitHub's page with the name, an expiry of a year and read and write access to **Contents** filled in. Under **Repository access**, choose **Only select repositories** and pick the notebook's repository; leave every other permission on No access. Copy the token GitHub shows (it starts with `github_pat_`). A classic token with the `repo` scope works too, but it can reach every repository of your account. For a public repository, sync can fetch without a token, but it cannot push.
3. On each device, enter:
   - **Repository URL**: the repository's address, such as `https://github.com/you/notes`. The address of a page in the repository (`…/tree/main/Maths`) is taken back to the repository's.
   - **Access token**: the token from step 2. TeXnotes keeps it in its app data on this device and sends it only to the repository's host.
   - **Branch**: leave it empty for the repository's default branch (`main` for an empty repository).
   - **This device's name**: the author of the device's commits, and part of the name of its conflict copies.

Then press Connect and sync. TeXnotes asks the repository first, so a wrong address or a token that cannot see the repository sets nothing up, and the form says what was wrong.

When the token expires, sync shows "Sync error" with "the repository refused the access token". Make a new token, turn sync off and connect again with the new token.

The web version for iPhone and iPad connects the same way, with an access token (it has no Sign in with GitHub): see [iPhone, iPad and other browsers](web.md).

## When sync runs

Sync runs about 10 seconds after you stop typing, every minute, and when you click the sync status in the status bar. Each sync that finds changes makes one commit, named after the files it changed and the device, for example "Groups.tmd and Rings.tmd (from laptop)". If a sync you start yourself (by clicking the sync status, or with Sync now in the command palette) fails, a message says why.

## Conflicts

When two devices change the same note before they sync, the second one to sync merges the two versions. Changes to different parts of a note are merged line by line. This holds for notes (`.tmd`, `.md`) and for `.txt`, `.tex`, `.bib`, `.sty` and `.cls` files.

If both devices changed the same or neighbouring lines, either side rewrote more than about 20,000 lines, or the file is not text (an image, a PDF), TeXnotes keeps both. The device that merges keeps its own version under the note's name and saves the other version next to it as "Note (conflict 2026-10-03 1530 laptop).md", with the date and time in UTC and the name of that device. Settings, then Sync, lists it under "Conflict copies". Compare the two and delete the one you do not need.

A note deleted on one device and edited on another is kept, with the edit.

A change that comes from the repository never replaces an edit you made while the sync ran: then your edit stays, and the incoming version is saved as a conflict copy.

## Renames, deleted files and version history

Git does not record renames, so a renamed note syncs as a deleted note and a new one. On the other devices the old one goes to the trash, as other deleted files do. Deleted files go to the trash (`.trash/` in the notebook folder on Android). On Windows, what the Recycle Bin cannot take, such as a file on a network share or a USB stick, goes to `.trash/` in the notebook folder too.

With sync on, "Version history" in a file's menu in the file tree ("Show version history of current note" in the command palette) lists the commits that changed the note, newest first, with the device that made each one, and can restore an earlier version. Restoring syncs first, so the text it replaces stays in the history; if that sync fails, TeXnotes restores nothing. The history shows what this device has fetched, so it works offline too. A note's history starts again under a new name after a rename.

The repository has the full history on GitHub as well, and any Git tool can read it.

## Files not synced

A file that cannot sync does not hold up the others. The status bar then says "Synced · 1 file not synced", and Settings, then Sync, lists each such file under "Files not synced" with its reason:

- larger than 100 MB, which GitHub does not take;
- unreadable here;
- a file from the repository that cannot be saved on this device, for example a name that Windows does not allow, or a name that differs only in case from another file there; it stays in the repository as it is;
- a name with a backslash.

A file drops off the list once it syncs.

## When sync stops

If the notebook folder has no files at all on a device that has synced before, for example a moved folder or an unmounted drive, sync stops without sending anything, and the sync status shows "Sync error" with the reason. Files in hidden folders such as `.cairn` and `.trash` do not count. If you deleted every note on purpose, add a note and sync again.

If the repository refuses a push for a reason other than newer commits, such as a protected branch or a rule of the repository, the sync error quotes what the repository said.

## Turning sync off

Settings, then Sync, then Turn off stops syncing on this device. Notes stay on the device and in the repository. TeXnotes forgets the token and its copy of the repository; connecting again fetches the repository again and merges it with the notebook, so nothing is duplicated: files with the same name and content are taken as the same, and files that differ get conflict copies.

## Working with the repository elsewhere

The repository is an ordinary Git repository. You can clone it, read and edit notes on GitHub or in VS Code, and push: TeXnotes merges those commits like another device's. TeXnotes keeps its own copy of the repository in its app data, not in the notebook folder, so the notebook folder has no `.git` folder and a clone elsewhere does not get in the way.
