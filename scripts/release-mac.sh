#!/usr/bin/env bash
# Adds the macOS installers to a GitHub release (normally the draft the Release workflow made for a tag).
# Run on a Mac from the repo root:  scripts/release-mac.sh v2.2.0
# It checks out nothing, and refuses to build anything but the tagged commit. Don't edit the folder while it runs.
set -euo pipefail
tag="${1:?usage: scripts/release-mac.sh <tag, like v2.2.0>}"
version="${tag#v}"
[ "$(node -p 'require("./package.json").version')" = "$version" ] || { echo "package.json isn't $version: check out $tag first" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] && [ "$(git rev-parse HEAD)" = "$(git rev-parse "$tag^{commit}")" ] || { echo "build from a clean checkout of $tag: git worktree add --detach <folder> $tag" >&2; exit 1; }
gh release view "$tag" >/dev/null || { echo "no release $tag yet: push the tag and wait for the Release workflow" >&2; exit 1; }

npm test
rm -rf dist
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --publish never

out=$(mktemp -d)
cp dist/TV-Tracker-"$version"-*.dmg dist/TV-Tracker-"$version"-*.zip "$out"/
scripts/stable-names.sh "$out" 2>/dev/null
# merge our checksums with the ones CI uploaded for Windows and Linux
gh release download "$tag" -p SHA256SUMS.txt -D "$out/ci" 2>/dev/null || true
# (ours win: on a second run the list already has the first run's Mac files)
cat "$out/SHA256SUMS.txt" "$out/ci/SHA256SUMS.txt" 2>/dev/null | awk '!seen[$2]++' | sort -k2 > "$out/SHA256SUMS.merged"
mv "$out/SHA256SUMS.merged" "$out/SHA256SUMS.txt"
gh release upload "$tag" --clobber "$out"/TV-Tracker-* "$out"/SHA256SUMS.txt
rm -rf "$out" dist
echo "Added the macOS installers to $tag. Publish it: gh release edit $tag --draft=false --latest"
