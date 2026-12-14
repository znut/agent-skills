#!/usr/bin/env bash
set -euo pipefail
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
if [[ "${2:-}" == --mcp-server ]]; then
	if [[ "${CODEX_MCP_NODE_PATH:-}" != /* || ! -x "${CODEX_MCP_NODE_PATH:-}" ]]; then
		printf '%s\n' 'watch-lane: set CODEX_MCP_NODE_PATH to the absolute path of the Codex app Node binary.' >&2
		exit 2
	fi
	exec "$CODEX_MCP_NODE_PATH" "$here/reader.ts" "$@"
fi
exec bun --config=/dev/null --no-env-file "$here/reader.ts" "$@"
