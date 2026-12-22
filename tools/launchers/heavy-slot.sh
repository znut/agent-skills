#!/usr/bin/env bash
set -euo pipefail

[[ -z "${CI:-}" ]] || exec "$@"
[[ -z "${AGENT_HEAVY_SLOT_HELD:-}" ]] || exec "$@"
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
caps_lib="$here/../worker-draw/worker-caps.sh"
[[ -f "$caps_lib" ]] || exec "$@"
source "$caps_lib"
status=0
load_heavy_slots || status=$?
(( status != 1 )) || exec "$@"
(( status == 0 )) || exit "$status"

slot_dir="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/heavy-slots"
mkdir -p "$slot_dir"
export AGENT_HEAVY_SLOT_HELD=1
exec perl "$here/heavy-slot.pl" "$slot_dir" "$HEAVY_SLOTS" "$(pwd -P)" "$@"
