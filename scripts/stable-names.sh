#!/usr/bin/env bash
# Copies release installers to version-free names so README buttons can link to
# https://github.com/Danetag/tv-tracker/releases/latest/download/<name>,
# then (re)writes SHA256SUMS.txt for everything in the folder. Installers that aren't there
# are skipped (CI builds Windows and Linux; scripts/release-mac.sh adds macOS).
# Usage: scripts/stable-names.sh <dir with the built installers>
set -euo pipefail
cd "${1:?usage: stable-names.sh <dir>}"
copy() { # <regex for the versioned file> <stable name>
  local f; f=$(ls | grep -E "^TV-Tracker-[0-9][0-9.]*$1\$" | head -1 || true)
  if [ -n "$f" ]; then cp "$f" "$2"; echo "$f -> $2"; else echo "skipped (not built here): $2" >&2; fi
}
copy '-arm64\.dmg'       TV-Tracker-mac-arm64.dmg
copy '-x64\.dmg'         TV-Tracker-mac-x64.dmg
copy '-setup\.exe'       TV-Tracker-windows-setup.exe   # the combined x64 + ARM installer
copy '-x86_64\.AppImage' TV-Tracker-linux-x86_64.AppImage
copy '-arm64\.AppImage'  TV-Tracker-linux-arm64.AppImage
rm -f SHA256SUMS.txt
shasum -a 256 TV-Tracker-* > SHA256SUMS.txt
