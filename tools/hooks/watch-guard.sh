#!/usr/bin/env bash
# Stop hook: a booted PM/TL re-arms its watcher after every fire.
# Missing cwd, unreadable input, or stop_hook_active -> allow.
# A `<session_id>.wrapped` marker beside the role marker allows the stop.
# Repo opt-out: `- watch_guard: off` under `## Hook settings` in
# .agent/orchestrate.md.

input=$(cat)

parsed=$(printf '%s' "$input" | jq -er 'select(.stop_hook_active != true) | [(.cwd // ""), (.session_id // "")] | @tsv' 2>/dev/null) || exit 0
cwd="${parsed%%$'\t'*}"
sid="${parsed#*$'\t'}"
[ -d "$cwd" ] || exit 0
cwd=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null) || exit 0

command grep -qE '^[[:space:]]*-[[:space:]]*watch_guard:[[:space:]]*off' "$cwd/.agent/orchestrate.md" 2>/dev/null && exit 0

# Role-scoping: this session's role marker decides WHICH watcher must be
# alive. A bare `pgrep watch-lane.sh` false-passes on a PEER session's
# watcher (all role sessions share the machine), and non-role sessions
# (workers, ad-hoc) own no watcher at all — no marker → out of scope.
role=""
case "$sid" in ""|*/*|*..*) ;; *) role=$(cat "/tmp/cc-session-roles/$sid" 2>/dev/null || true) ;; esac
[ -n "$role" ] || exit 0

# Wrapped session: wrap touches /tmp/cc-session-roles/<session_id>.wrapped
# (orchestrate/session-bus.md §Wrap) — the user wrapped the session on purpose.
[ -f "/tmp/cc-session-roles/$sid.wrapped" ] && exit 0

case "$role" in pm|tl-product|tl-platform) ;; *) exit 0 ;; esac
if pgrep -f "watch-lane(\.sh)? $role([[:space:]]|$)" > /dev/null 2>&1; then
	exit 0
fi

echo "watch-guard: no '$role' watcher alive. Arm 'watch-lane $role' as background Bash; never loop it." >&2
exit 2
