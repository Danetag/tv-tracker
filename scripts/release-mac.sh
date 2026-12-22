#!/usr/bin/env bash
# Adds the macOS installers to a GitHub release (normally the draft the Release workflow made for a tag).
# Run on a Mac from the repo root:  scripts/release-mac.sh v2.2.0
# It checks out nothing: build from the tagged commit (git switch --detach v2.2.0) if main has moved on.
set -euo pipefail
tag="${1:?usage: scripts/release-mac.sh <tag, like v2.2.0>}"
version="${tag#v}"
[ "$(node -p 'require("./package.json").version')" = "$version" ] || { echo "package.json isn't $version: check out $tag first" >&2; exit 1; }
gh release view "$tag" >/dev/null || { echo "no release $tag yet: push the tag and wait for the Release workflow" >&2; exit 1; }

npm test
rm -rf dist
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --publish never

out=$(mktemp -d)
cp dist/TV-Tracker-"$version"-*.dmg dist/TV-Tracker-"$version"-*.zip "$out"/
scripts/stable-names.sh "$out" 2>/dev/null
# merge our checksums with the ones CI uploaded for Windows and Linux
gh release download "$tag" -p SHA256SUMS.txt -D "$out/ci" 2>/dev/null || true
cat "$out/ci/SHA256SUMS.txt" "$out/SHA256SUMS.txt" 2>/dev/null | sort -k2 -u > "$out/SHA256SUMS.merged"
mv "$out/SHA256SUMS.merged" "$out/SHA256SUMS.txt"
(cd "$out" && gh release upload "$tag" --clobber TV-Tracker-* SHA256SUMS.txt)
rm -rf "$out" dist
echo "Added the macOS installers to $tag. Publish it: gh release edit $tag --draft=false --latest"
