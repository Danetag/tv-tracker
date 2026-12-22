#!/bin/sh
# Build TV Tracker.app for this Mac and install it to /Applications (ad-hoc signed).
# Usage: npm run install-app
set -e
cd "$(dirname "$0")/.."
if [ "$(uname -m)" = "arm64" ]; then ARCH=arm64; OUT=dist/mac-arm64; else ARCH=x64; OUT=dist/mac; fi
npx electron-builder --mac dir --$ARCH --publish never
osascript -e 'quit app "TV Tracker"' 2>/dev/null || true
sleep 1
rm -rf "/Applications/TV Tracker.app"
# ditto without extended attributes: synced folders (iCloud, Dropbox) add Finder
# metadata that makes codesign fail
ditto --norsrc --noextattr --noacl "$OUT/TV Tracker.app" "/Applications/TV Tracker.app"
codesign --force --deep --sign - "/Applications/TV Tracker.app"
echo "Installed /Applications/TV Tracker.app"
