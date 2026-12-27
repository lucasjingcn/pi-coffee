#!/usr/bin/env bash
set -euo pipefail
probe=(docker run --rm --network none -v "$PWD/scripts/probe-worker.mjs:/app/scripts/probe-worker.mjs:ro")
"${probe[@]}" "$1" node scripts/probe-worker.mjs
"${probe[@]}" -v "$PWD/dist/pi-coordinator.js:/opt/pi-coffee-extension.js:ro" \
  -e PI_COFFEE_EXTENSION=/opt/pi-coffee-extension.js "$1" node scripts/probe-worker.mjs
