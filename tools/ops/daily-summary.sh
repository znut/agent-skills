#!/usr/bin/env bash
set -euo pipefail
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
exec bun run "$here/daily-summary.ts" "$@"
