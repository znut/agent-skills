
_state_dir_file="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/agent.env"
_state_dir_cfg="${AGENT_STATE_DIR:-}"
if [ -z "$_state_dir_cfg" ] && [ -f "$_state_dir_file" ]; then
	while IFS= read -r _state_dir_line || [ -n "$_state_dir_line" ]; do
		case "$_state_dir_line" in
			state_dir=*)
				_state_dir_cfg=${_state_dir_line#state_dir=}
				_state_dir_cfg=${_state_dir_cfg%$'\r'}
				_state_dir_cfg=${_state_dir_cfg/#\~\//$HOME/}
				break
				;;
		esac
	done < "$_state_dir_file"
fi
if [ -z "$_state_dir_cfg" ]; then
	echo "state-dir: set state_dir in $_state_dir_file (see tools/worker-draw/README.md §Env)" >&2
	unset _state_dir_file _state_dir_cfg _state_dir_line
	return 1 2>/dev/null || false
fi
export AGENT_STATE_DIR="$_state_dir_cfg"
export AGENT_GH_STATUS_DIR="$AGENT_STATE_DIR/gh-status"
export AGENT_SESSION_BUS_DIR="$AGENT_STATE_DIR/session-bus"
export AGENT_SELF_EVENTS_DIR="$AGENT_STATE_DIR/self-events"
export EZOPD_STATE_DIR="$AGENT_STATE_DIR"
export EZOPD_GH_STATUS_DIR="$AGENT_GH_STATUS_DIR"
export EZOPD_SESSION_BUS_DIR="$AGENT_SESSION_BUS_DIR"
export EZOPD_SELF_EVENTS_DIR="$AGENT_SELF_EVENTS_DIR"
AGENT_WORKTREES_DIR="${AGENT_WORKTREES_DIR:-${EZOPD_WORKTREES_DIR:-}}"
if [ -z "$AGENT_WORKTREES_DIR" ] && _state_dir_common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
	_state_dir_primary=$(dirname "$_state_dir_common")
	AGENT_WORKTREES_DIR="$_state_dir_primary-worktrees"
fi
export AGENT_WORKTREES_DIR
export EZOPD_WORKTREES_DIR="$AGENT_WORKTREES_DIR"
unset _state_dir_common _state_dir_primary
unset _state_dir_file _state_dir_cfg _state_dir_line

_state_dir_tmp="${TMPDIR:-/tmp}"
export AGENT_RUNTIME_DIR="${AGENT_RUNTIME_DIR:-${EZOPD_RUNTIME_DIR:-${_state_dir_tmp%/}/agent-tools}}"
export EZOPD_RUNTIME_DIR="$AGENT_RUNTIME_DIR"
unset _state_dir_tmp
export RUN_RECORD_DIR="$AGENT_RUNTIME_DIR/run-records"
run_record_for() { printf '%s/%s\n' "$RUN_RECORD_DIR" "$1"; }
