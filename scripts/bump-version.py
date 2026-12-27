"""Raises TeXnotes' version in every file that carries it.

    python3 scripts/bump-version.py patch|minor|major

Prints the new version. The version lives in Cargo.toml (workspace.package,
shared by the crates), Cargo.lock (the workspace's own packages),
app/package.json, app/package-lock.json and app/src-tauri/tauri.conf.json.
The Release files workflow runs this; run it by hand only to release from a
clone.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def bumped(old: str, part: str) -> str:
    major, minor, patch = (int(x) for x in old.split("."))
    if part == "major":
        return f"{major + 1}.0.0"
    if part == "minor":
        return f"{major}.{minor + 1}.0"
    if part == "patch":
        return f"{major}.{minor}.{patch + 1}"
    sys.exit(f"Give patch, minor or major, not {part!r}")


def replace(path: Path, pattern: str, repl: str, count: int) -> None:
    text = path.read_text(encoding="utf-8")
    new, n = re.subn(pattern, repl, text, count=count, flags=re.M)
    if n != count:
        sys.exit(f"{path.relative_to(ROOT)}: expected {count} version line(s), found {n}")
    path.write_text(new, encoding="utf-8", newline="\n")


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    cargo = ROOT / "Cargo.toml"
    m = re.search(r'^\[workspace\.package\][^\[]*?^version = "(\d+\.\d+\.\d+)"$',
                  cargo.read_text(encoding="utf-8"), re.M | re.S)
    if not m:
        sys.exit("Cargo.toml has no [workspace.package] version")
    old = m.group(1)
    new = bumped(old, sys.argv[1])
    o = re.escape(old)

    replace(cargo, rf'^(\[workspace\.package\][^\[]*?^version = )"{o}"$', rf'\1"{new}"', 1)

    # The workspace's own packages are the ones without a source line.
    lock = ROOT / "Cargo.lock"
    blocks = lock.read_text(encoding="utf-8").split("\n[[package]]\n")
    changed = 0
    for i, b in enumerate(blocks[1:], 1):
        if "\nsource = " not in b and f'\nversion = "{old}"' in b:
            blocks[i] = b.replace(f'\nversion = "{old}"', f'\nversion = "{new}"', 1)
            changed += 1
    if not changed:
        sys.exit(f"Cargo.lock has no workspace package at {old}")
    lock.write_text("\n[[package]]\n".join(blocks), encoding="utf-8", newline="\n")

    replace(ROOT / "app/package.json", rf'^(  "version": )"{o}"', rf'\1"{new}"', 1)
    # The lock file's own version, at the top and under packages[""].
    replace(ROOT / "app/package-lock.json", rf'^(  "version": |      "version": )"{o}"', rf'\1"{new}"', 2)
    replace(ROOT / "app/src-tauri/tauri.conf.json", rf'^(  "version": )"{o}"', rf'\1"{new}"', 1)

    pkg = json.loads((ROOT / "app/package-lock.json").read_text(encoding="utf-8"))
    if pkg["version"] != new or pkg["packages"][""]["version"] != new:
        sys.exit("app/package-lock.json: the wrong version lines changed")
    print(new)


if __name__ == "__main__":
    main()
