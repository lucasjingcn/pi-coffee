#!/usr/bin/env bash
# Exercise the exact archive destined for release, away from the checkout.
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pi="$PWD/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
tar -xzf "$1" -C "$work"
cd "$work/package"
test ! -d src
npm install --omit=dev --ignore-scripts --no-audit --no-fund
unset PI_COFFEE_EXTENSION PI_COFFEE_SKILLS_DIR
node scripts/probe-worker.mjs "$pi"
mv dist/pi-coordinator.js "$work/extension.js"
if node scripts/probe-worker.mjs "$pi" > "$work/error" 2>&1; then
  echo "Missing extension was accepted" >&2
  exit 1
fi
grep -q extension_load_failed "$work/error"
printf "import './missing-dependency.js';\n" > dist/pi-coordinator.js
if node scripts/probe-worker.mjs "$pi" > "$work/error" 2>&1; then
  echo "Broken extension was accepted" >&2
  exit 1
fi
grep -q extension_load_failed "$work/error"
echo "Missing and broken extension rejected"
