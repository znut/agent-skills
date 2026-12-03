
_state_dir_file="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/agent.env"
_state_dir_cfg="${AGENT_STATE_DIR:-}"
if [ -z "$_state_dir_cfg" ] && [ -f "$_state_dir_file" ]; then
	while IFS='=' read -r _k _v || [ -n "$_k" ]; do
		[ "$_k" = state_dir ] && _state_dir_cfg="${_v/#\~\//$HOME/}"
	done < "$_state_dir_file"
fi
if [ -z "$_state_dir_cfg" ]; then
	echo "state-dir: set state_dir in $_state_dir_file (see tools/worker-draw/README.md §Env)" >&2
	unset _state_dir_file _state_dir_cfg _k _v
	return 1 2>/dev/null || false
else
	export EZOPD_STATE_DIR="$_state_dir_cfg"
	export EZOPD_GH_STATUS_DIR="$EZOPD_STATE_DIR/gh-status"
	export EZOPD_SESSION_BUS_DIR="$EZOPD_STATE_DIR/session-bus"
	export EZOPD_SELF_EVENTS_DIR="$EZOPD_STATE_DIR/self-events"
fi
if [ -z "${EZOPD_WORKTREES_DIR:-}" ] && _state_dir_common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
	_state_dir_primary=$(dirname "$_state_dir_common")
	EZOPD_WORKTREES_DIR="$_state_dir_primary-worktrees"
fi
export EZOPD_WORKTREES_DIR="${EZOPD_WORKTREES_DIR:-}"
unset _state_dir_common _state_dir_primary
unset _state_dir_file _state_dir_cfg _k _v

_state_dir_tmp="${TMPDIR:-/tmp}"
export EZOPD_RUNTIME_DIR="${EZOPD_RUNTIME_DIR:-${_state_dir_tmp%/}/ez-opd}"
unset _state_dir_tmp
export RUN_RECORD_DIR="$EZOPD_RUNTIME_DIR/run-records"
run_record_for() { printf '%s/%s\n' "$RUN_RECORD_DIR" "$1"; }
[ -n "${EZOPD_STATE_DIR:-}" ]
