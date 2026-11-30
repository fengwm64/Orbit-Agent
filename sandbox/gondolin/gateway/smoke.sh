#!/usr/bin/env bash
# M1 acceptance smoke for the Orbit Gondolin gateway (run from the Mac).
# Real checks live in smoke.mjs (JSON/NDJSON handling, concurrency, ssh ops).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$HERE/smoke.mjs"
