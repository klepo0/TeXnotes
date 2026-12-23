# Windows

## Install

The Windows installer, `TeXnotes_<version>_x64-setup.exe` on the [releases page](https://github.com/klepo0/TeXnotes/releases), is for Windows 10 and 11 on x86_64.

It is not signed, so Windows SmartScreen says "Windows protected your PC" when you run it: choose More info, then Run anyway. On a Windows 11 PC where Smart App Control is on, there is no Run anyway: Windows blocks unsigned apps that it does not know, so it can block the installer and TeXnotes outright.

The installer installs TeXnotes for your user account, without administrator rights, by default in `%LOCALAPPDATA%\TeXnotes` (you can choose another folder). TeXnotes needs the WebView2 Runtime, which Windows 11 and an up-to-date Windows 10 already have; if it is missing, the installer downloads it from Microsoft.

To update, run the installer of the new version. Over an older TeXnotes it installs into the same folder, from the Welcome page straight to the install, and keeps the app data and TeXnotes' shortcuts. Over the same version or a newer one it first shows a page about the installed version. Choosing to uninstall it there, which is the preselected choice over a newer version, runs that version's uninstaller, which offers to delete the app data: leave that box unticked to keep it.

## App data and uninstalling

TeXnotes keeps its own files (the recent notebooks, plugin approvals and sync state) in `%APPDATA%\app.texmark.notes`, and the data of its window, such as each notebook's open tabs, in `%LOCALAPPDATA%\app.texmark.notes`. Uninstalling leaves both unless you tick "Delete the application data", and never touches your notebooks. It also leaves the registry key `HKCU\Software\texmark\TeXnotes`, where the installer keeps the install folder, unless you tick that box.

## Deleted notes

A deleted note, folder or file goes to the Recycle Bin. Where the Recycle Bin cannot take it, as on a network share, a mapped drive or a USB stick, or when it is larger than the Recycle Bin of its drive takes, it goes to the notebook's `.trash` folder instead, which File Explorer shows but TeXnotes' file tree does not. The [known limits](known-limits.md#windows) give the details.

## TeXnotes' log

TeXnotes writes its log to standard error. The installed `cairn.exe` is a Windows program without a console, so its log goes nowhere unless you send it to a file. To keep it, close TeXnotes and start it from PowerShell:

```powershell
$env:RUST_LOG = "info"
Start-Process "$env:LOCALAPPDATA\TeXnotes\cairn.exe" -RedirectStandardError "$env:USERPROFILE\texnotes-log.txt"
```

TeXnotes started this way gets the `RUST_LOG` setting of that PowerShell window, and writes its log to `texnotes-log.txt` in your user folder until it closes. `info` is the level TeXnotes uses when `RUST_LOG` is not set; `debug` writes more. If you installed TeXnotes in another folder, use that folder's `cairn.exe`.

## File names

Windows does not allow some names that other systems do: names with `< > : " | ? *`, names that end in a dot or a space, and device names such as CON, NUL, COM1 or LPT1, with any extension. A file with such a name from another device does not sync to Windows; Settings, then Sync, lists it under "Files not synced".

The [known limits](known-limits.md#windows) list what works differently on Windows. To build TeXnotes on Windows, see [Build on Windows](building.md#build-on-windows).
