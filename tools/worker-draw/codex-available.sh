#!/usr/bin/env bash
# Stand-in for `codex-child.sh available` (provider-gate.sh's CODEX_CHILD):
# same check as ez-opd's codex_cli_ready, copied.
[[ "${1:-}" == available ]] || { echo "Usage: codex-available.sh available" >&2; exit 2; }
command -v codex > /dev/null 2>&1 || { echo "codex-available: codex CLI not found on PATH" >&2; exit 1; }
codex login status > /dev/null 2>&1 || { echo "codex-available: codex CLI is not logged in" >&2; exit 1; }
