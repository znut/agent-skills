
# Each repo has its own state and draw log; provider quota is shared by the machine.
if [ -z "${AGENT_STATE_DIR:-}" ]; then
	_state_dir_out="$(bun --config=/dev/null --no-env-file "$(dirname "${BASH_SOURCE[0]}")/../lib/config.mjs")" || _state_dir_out=""
	AGENT_STATE_DIR="${_state_dir_out%%$'\n'*}"
	AGENT_PROVIDERS_DIR="${AGENT_PROVIDERS_DIR:-${_state_dir_out#*$'\n'}}"
	unset _state_dir_out
fi
if [ -z "$AGENT_STATE_DIR" ]; then
	echo "state-dir: could not read the state directory; is bun on PATH?" >&2
	return 1 2>/dev/null || false
fi
export AGENT_STATE_DIR
export AGENT_PROVIDERS_DIR="${AGENT_PROVIDERS_DIR:-$AGENT_STATE_DIR/providers}"
export AGENT_GH_STATUS_DIR="$AGENT_STATE_DIR/gh-status"
export AGENT_SESSION_BUS_DIR="$AGENT_STATE_DIR/session-bus"
export AGENT_SELF_EVENTS_DIR="$AGENT_STATE_DIR/self-events"
AGENT_WORKTREES_DIR="${AGENT_WORKTREES_DIR:-}"
if [ -z "$AGENT_WORKTREES_DIR" ] && _state_dir_common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
	_state_dir_primary=$(dirname "$_state_dir_common")
	AGENT_WORKTREES_DIR="$_state_dir_primary-worktrees"
fi
export AGENT_WORKTREES_DIR
unset _state_dir_common _state_dir_primary

_state_dir_tmp="${TMPDIR:-/tmp}"
export AGENT_RUNTIME_DIR="${AGENT_RUNTIME_DIR:-${_state_dir_tmp%/}/agent-tools}"
unset _state_dir_tmp
export RUN_RECORD_DIR="$AGENT_RUNTIME_DIR/run-records"
run_record_for() { printf '%s/%s\n' "$RUN_RECORD_DIR" "$1"; }
