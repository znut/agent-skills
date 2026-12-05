#!/usr/bin/env bash
set -euo pipefail

exec bun --config=/dev/null --no-env-file "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/force-push-guard.ts"
