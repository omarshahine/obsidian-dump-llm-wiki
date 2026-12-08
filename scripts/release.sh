#!/usr/bin/env bash
# Release helper for obsidian-dump-llm-wiki.
#
# Usage:
#   scripts/release.sh <version> [notes-file]
#   scripts/release.sh 1.0.1
#   scripts/release.sh 1.1.0 release-notes.md
#
# Steps:
#   1. Validate version (X.Y.Z) and clean working tree
#   2. Bump manifest.json, package.json, versions.json
#   3. Build production bundle (main.js)
#   4. Commit, tag, push main + tag
#   5. Create GitHub release with main.js, manifest.json, styles.css

set -euo pipefail

VERSION="${1:-}"
NOTES_FILE="${2:-}"
# Resolve and validate before changing directories or touching release state.
if [[ -n "$NOTES_FILE" ]]; then
  if [[ ! -f "$NOTES_FILE" || ! -r "$NOTES_FILE" ]]; then
    echo "error: notes must be a readable file" >&2
    exit 1
  fi
  NOTES_FILE="$(cd "$(dirname "$NOTES_FILE")" && pwd)/$(basename "$NOTES_FILE")"
fi

if [[ -z "$VERSION" ]]; then
  echo "error: version required. usage: $0 <version> [notes-file]" >&2
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "error: version must be X.Y.Z (got '$VERSION')" >&2
  exit 1
fi

# Repo root
cd "$(dirname "$0")/.."

if [[ -n "$(git status --porcelain)" ]]; then
  echo "error: working tree is dirty. commit or stash first." >&2
  git status --short >&2
  exit 1
fi

RESUMING=false
if git rev-parse "refs/tags/$VERSION" >/dev/null 2>&1; then
  if [[ "$(git rev-parse "refs/tags/$VERSION^{commit}")" != "$(git rev-parse HEAD)" ]] ||
     [[ "$(node -p "require('./manifest.json').version")" != "$VERSION" ]] ||
     [[ "$(node -p "require('./package.json').version")" != "$VERSION" ]]; then
    echo "error: existing tag does not identify the intended release commit" >&2
    exit 1
  fi
  RESUMING=true
fi
if [[ "$(git symbolic-ref --short HEAD)" != main ]]; then
  echo "error: releases must run on main" >&2
  exit 1
fi
REMOTE_TAG="$(git ls-remote origin "refs/tags/$VERSION" "refs/tags/$VERSION^{}")"
if [[ -n "$REMOTE_TAG" ]]; then
  if [[ "$RESUMING" != true ]]; then
    echo "error: remote tag exists without a verified local release tag" >&2
    exit 1
  fi
  REMOTE_COMMIT="$(echo "$REMOTE_TAG" | awk 'END {print $1}')"
  if [[ "$REMOTE_COMMIT" != "$(git rev-parse HEAD)" ]]; then
    echo "error: remote tag does not identify the intended release commit" >&2
    exit 1
  fi
fi

if [[ "$RESUMING" != true ]]; then
echo "==> Bumping to $VERSION"

MIN_APP_VERSION="$(node -p "require('./manifest.json').minAppVersion")"

node -e "
  const fs = require('fs');
  const m = JSON.parse(fs.readFileSync('manifest.json','utf8'));
  m.version = '$VERSION';
  fs.writeFileSync('manifest.json', JSON.stringify(m, null, 2) + '\n');
  const p = JSON.parse(fs.readFileSync('package.json','utf8'));
  p.version = '$VERSION';
  fs.writeFileSync('package.json', JSON.stringify(p, null, 2) + '\n');
  const v = JSON.parse(fs.readFileSync('versions.json','utf8'));
  v['$VERSION'] = '$MIN_APP_VERSION';
  fs.writeFileSync('versions.json', JSON.stringify(v, null, 2) + '\n');
"

fi

echo "==> Building"
npm run build >/dev/null

for f in main.js manifest.json styles.css; do
  [[ -f "$f" ]] || { echo "error: missing release asset $f" >&2; exit 1; }
done

if [[ "$RESUMING" != true ]]; then
  echo "==> Committing & tagging"
  git add manifest.json package.json versions.json
  if ! git diff --cached --quiet; then
    git commit -m "Release $VERSION"
  fi
  git tag -a "$VERSION" -m "Release $VERSION"
fi

echo "==> Pushing"
git push origin main
git push origin "$VERSION"

echo "==> Creating GitHub release"
# Query by tag so older releases are found; only a 404 permits creation.
if ASSETS="$(gh api "repos/{owner}/{repo}/releases/tags/$VERSION" --jq '.assets[] | [.name, .digest] | @tsv' 2>&1)"; then
  for asset in main.js manifest.json styles.css; do
    if echo "$ASSETS" | cut -f1 | grep -Fxq "$asset"; then
      EXPECTED="sha256:$(node -e 'const fs = require("fs"), crypto = require("crypto"); console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$asset")"
      ACTUAL="$(echo "$ASSETS" | awk -F '\t' -v name="$asset" '$1 == name {print $2}')"
      if [[ "$ACTUAL" != "$EXPECTED" ]]; then
        echo "error: existing release asset $asset does not match the local build or has no digest" >&2
        exit 1
      fi
    fi
  done
  # Validate every existing asset before mutating the release.
  for asset in main.js manifest.json styles.css; do
    if ! echo "$ASSETS" | cut -f1 | grep -Fxq "$asset"; then
      gh release upload "$VERSION" "$asset"
    fi
  done
elif [[ "$ASSETS" != *"(HTTP 404)"* ]]; then
  echo "error: unable to inspect existing release: $ASSETS" >&2
  exit 1
elif [[ -n "$NOTES_FILE" ]]; then
  gh release create "$VERSION" main.js manifest.json styles.css \
    --verify-tag --title "$VERSION" --notes-file "$NOTES_FILE"
else
  gh release create "$VERSION" main.js manifest.json styles.css \
    --verify-tag --title "$VERSION" --generate-notes
fi

echo "==> Done: https://github.com/omarshahine/obsidian-dump-llm-wiki/releases/tag/$VERSION"
