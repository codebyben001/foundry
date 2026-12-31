#!/usr/bin/env bash
set -euo pipefail

# Historical entry point: retain compatibility, but never provision or migrate.
root="$(cd "$(dirname "$0")/.." && pwd -P)"
exec node "$root/scripts/release-preflight.mjs" "$@"
