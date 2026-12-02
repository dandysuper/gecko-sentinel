#!/usr/bin/env bash
# Build a Catalyst AppSail (Node runtime) bundle for the ApeGuard server.
# Usage: deploy/catalyst/build.sh <out-dir> [public-base-url]
# Secrets are NOT written here; they are injected into <out-dir>/app-config.json
# by deploy/catalyst/write-config.sh from a local env file (never committed).
set -euo pipefail
OUT="${1:?out dir}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
npm run build >/dev/null
rm -rf "$OUT/app"; mkdir -p "$OUT/app"
cp -r dist public package.json package-lock.json "$OUT/app/"
(cd "$OUT/app" && npm ci --omit=dev --ignore-scripts >/dev/null)
echo "bundle ready: $OUT/app ($(du -sh "$OUT/app" | cut -f1))"
