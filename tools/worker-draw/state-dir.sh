
_state_dir_primary=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo .)")
_state_dir_file="$_state_dir_primary/.agent/local.env"
_state_dir_cfg="${AGENT_STATE_DIR:-${EZOPD_STATE_DIR:-}}"
EZOPD_WORKTREES_DIR=""
EZOPD_REFERENCES_DIR=""
if [ -f "$_state_dir_file" ]; then
	while IFS='=' read -r _k _v || [ -n "$_k" ]; do
		_v="${_v/#\~\//$HOME/}"
		case "$_k" in
			state_dir) [ -n "$_state_dir_cfg" ] || _state_dir_cfg="$_v" ;;
			worktrees_dir) EZOPD_WORKTREES_DIR="$_v" ;;
			references_dir) EZOPD_REFERENCES_DIR="$_v" ;;
		esac
	done < "$_state_dir_file"
fi
if [ -z "$_state_dir_cfg" ]; then
	echo "state-dir: missing $_state_dir_file (or its state_dir key) — see README §Machine setup" >&2
	return 1 2>/dev/null || false
else
	export EZOPD_STATE_DIR="$_state_dir_cfg"
	export EZOPD_WORKTREES_DIR EZOPD_REFERENCES_DIR
	export EZOPD_GH_STATUS_DIR="$EZOPD_STATE_DIR/gh-status"
	export EZOPD_SESSION_BUS_DIR="$EZOPD_STATE_DIR/session-bus"
	export EZOPD_SELF_EVENTS_DIR="$EZOPD_STATE_DIR/self-events"
fi
unset _state_dir_primary _state_dir_file _state_dir_cfg _k _v

_state_dir_tmp="${TMPDIR:-/tmp}"
export EZOPD_RUNTIME_DIR="${EZOPD_RUNTIME_DIR:-${_state_dir_tmp%/}/ez-opd}"
unset _state_dir_tmp
export RUN_RECORD_DIR="$EZOPD_RUNTIME_DIR/run-records"
export RUN_RECORD_LEGACY_DIR="$EZOPD_RUNTIME_DIR/kimi-children"
run_record_for() {
	if [ -d "$RUN_RECORD_DIR/$1" ] || [ ! -d "$RUN_RECORD_LEGACY_DIR/$1" ]; then printf '%s/%s\n' "$RUN_RECORD_DIR" "$1"; else printf '%s/%s\n' "$RUN_RECORD_LEGACY_DIR" "$1"; fi
}
[ -n "${EZOPD_STATE_DIR:-}" ]
