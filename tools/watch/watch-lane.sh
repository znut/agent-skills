#!/usr/bin/env bash
set -euo pipefail
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
exec bun --config=/dev/null --no-env-file "$here/reader.ts" "$@"
