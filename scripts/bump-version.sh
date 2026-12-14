#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RAW_VERSION="${1:-}"

if [[ -z "$RAW_VERSION" ]]; then
  echo "Usage: $0 <version> (e.g. 1.2.3 or v1.2.3)" >&2
  exit 1
fi

# Strip optional leading 'v'
VERSION="${RAW_VERSION#v}"

# Validate SemVer (e.g. 1.0.0, 1.2.3-beta.1)
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "Error: Invalid SemVer version '$RAW_VERSION'. Expected format like 1.2.3 or v1.2.3." >&2
  exit 1
fi

python3 - "$ROOT_DIR" "$VERSION" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
version = sys.argv[2]

def update_file(path: pathlib.Path, new_content: str) -> bool:
    old_content = path.read_text(encoding="utf-8")
    if old_content == new_content:
        return False
    path.write_text(new_content, encoding="utf-8")
    return True

# 1. Cargo.toml ([workspace.package] version)
cargo_toml = root / "Cargo.toml"
cargo_text = cargo_toml.read_text(encoding="utf-8")
new_cargo_text, count = re.subn(
    r'(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")',
    rf'\g<1>{version}\g<2>',
    cargo_text,
    count=1,
    flags=re.MULTILINE,
)
if count != 1:
    sys.exit("Error: Could not find [workspace.package] version in Cargo.toml")
update_file(cargo_toml, new_cargo_text)

# Discover workspace member crate names from Cargo.toml
members_block = re.search(r'members\s*=\s*\[([\s\S]*?)\]', cargo_text)
workspace_crates = []
if members_block:
    for member in re.findall(r'"([^"]+)"', members_block.group(1)):
        member_toml = root / member / "Cargo.toml"
        if member_toml.exists():
            m = re.search(r'^name\s*=\s*"([^"]+)"', member_toml.read_text(encoding="utf-8"), flags=re.MULTILINE)
            if m:
                workspace_crates.append(m.group(1))

# 2. Cargo.lock (workspace member packages)
cargo_lock = root / "Cargo.lock"
if cargo_lock.exists() and workspace_crates:
    lock_text = cargo_lock.read_text(encoding="utf-8")
    for crate in workspace_crates:
        lock_text = re.sub(
            rf'(\[\[package\]\]\nname = "{re.escape(crate)}"\nversion = ")[^"]+(")',
            rf'\g<1>{version}\g<2>',
            lock_text,
            count=1,
        )
    update_file(cargo_lock, lock_text)

# 3. package.json (preserve exact formatting)
pkg_json = root / "package.json"
pkg_text = pkg_json.read_text(encoding="utf-8")
new_pkg_text, count = re.subn(
    r'^(\s*"version"\s*:\s*")[^"]+(")',
    rf'\g<1>{version}\g<2>',
    pkg_text,
    count=1,
    flags=re.MULTILINE,
)
if count != 1:
    sys.exit("Error: Could not find version in package.json")
update_file(pkg_json, new_pkg_text)

# 4. package-lock.json (root version and packages[""].version, preserve formatting)
pkg_lock = root / "package-lock.json"
if pkg_lock.exists():
    pkg_lock_text = pkg_lock.read_text(encoding="utf-8")
    pkg_lock_text, c1 = re.subn(
        r'(\{\n\s*"name"\s*:\s*"[^"]+",\n\s*"version"\s*:\s*")[^"]+(")',
        rf'\g<1>{version}\g<2>',
        pkg_lock_text,
        count=1,
    )
    pkg_lock_text, c2 = re.subn(
        r'("packages"\s*:\s*\{\n\s*""\s*:\s*\{\n\s*"name"\s*:\s*"[^"]+",\n\s*"version"\s*:\s*")[^"]+(")',
        rf'\g<1>{version}\g<2>',
        pkg_lock_text,
        count=1,
    )
    if c1 != 1 or c2 != 1:
        sys.exit("Error: Could not update root/workspace version in package-lock.json")
    update_file(pkg_lock, pkg_lock_text)

# 5. src-tauri/tauri.conf.json (preserve formatting)
tauri_conf = root / "src-tauri" / "tauri.conf.json"
tauri_text = tauri_conf.read_text(encoding="utf-8")
new_tauri_text, count = re.subn(
    r'^(\s*"version"\s*:\s*")[^"]+(")',
    rf'\g<1>{version}\g<2>',
    tauri_text,
    count=1,
    flags=re.MULTILINE,
)
if count != 1:
    sys.exit("Error: Could not find version in src-tauri/tauri.conf.json")
update_file(tauri_conf, new_tauri_text)

print(f"Updated version to {version} across:")
print("  - Cargo.toml")
if cargo_lock.exists():
    print(f"  - Cargo.lock ({len(workspace_crates)} workspace crates)")
print("  - package.json")
if pkg_lock.exists():
    print("  - package-lock.json")
print("  - src-tauri/tauri.conf.json")
PY
