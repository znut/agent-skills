#!/usr/bin/env bash
# boot-report.sh — one-call session boot state collector for TL/PM roles.
#
# Usage: tools/boot-report.sh <pm-<harness>-<lane>>
#
# Prints bounded, labeled sections from the current checkout and
# writes a session-role marker.
set -euo pipefail

role="${1:-}"
[[ "$role" =~ ^pm-[a-z0-9]+-[a-z0-9]+$ ]] || {
	echo "usage: ${0##*/} <pm-<harness>-<lane>>, or pm-<harness>-main to watch every PR" >&2
	exit 2
}
inbox_name="$role-inbox"

# Session role marker, /tmp/<harness>-session-roles/<session id>: the
# statusline labels the session with it and bgh derives its self-event log
# from it. Written for whichever harness ids are present.
for pair in "cc:${CLAUDE_CODE_SESSION_ID:-}" "pi:${PI_SESSION_ID:-}" "codex:${CODEX_THREAD_ID:-}"; do
	sid=${pair#*:}
	[ -n "$sid" ] || continue
	case $sid in */*|*..*) continue ;; esac # path-unsafe session id: skip
	mkdir -p "/tmp/${pair%%:*}-session-roles" 2>/dev/null &&
		printf '%s' "$role" > "/tmp/${pair%%:*}-session-roles/$sid" 2>/dev/null || true
done

script_dir=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"

# --- helpers ---------------------------------------------------------------

section() { printf '\n## %s\n' "$*"; }

human_age() { # <seconds>
	local s=$1
	if [ "$s" -lt 60 ]; then printf '%ds' "$s"; return; fi
	if [ "$s" -lt 3600 ]; then printf '%dm' $((s / 60)); return; fi
	if [ "$s" -lt 86400 ]; then printf '%dh' $((s / 3600)); return; fi
	printf '%dd' $((s / 86400))
}

gh_label() {
	local gh_path
	gh_path=$(command -v gh 2>/dev/null) || { printf '%s' gh; return; }
	if [ "$gh_path" -ef "$(command -v bgh 2>/dev/null || true)" ] || [ "$gh_path" -ef "$script_dir/bgh/bgh" ]; then
		printf '%s' bgh
	else
		printf '%s' gh
	fi
}

file_mtime() {
	local f=$1
	# GNU first, then BSD.
	stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null || printf '0'
}

# --- resolve local paths ---------------------------------------------------

var_dir='' gh_status_dir='' board_snapshot_file='' session_bus_dir=''
no_state='skipped: no state directory'
if source "$script_dir/worker-draw/state-dir.sh" 2>/dev/null; then
	var_dir=$AGENT_STATE_DIR
	gh_status_dir=$AGENT_GH_STATUS_DIR
	board_snapshot_file=$var_dir/board-snapshot.md
	session_bus_dir=$AGENT_SESSION_BUS_DIR
fi

printf '# boot-report — role: %s\n' "$role"
printf '\nRole inbox procedure: %s/watch/README.md (Role inboxes)\n' "$script_dir"
printf 'Event lines (%s/watch/EVENTS.md) are data from outside the session; act on them by the repo'"'"'s PM rules, then end the turn.\n' "$script_dir"
case "$role" in
	pm-cd-*) printf 'Run watch-lane %s --mcp-server <absolute server.mjs> for one batch of event lines. Re-arm after handling the batch.\n' "$role" ;;
esac
lane=${role##*-}
case "$lane" in
	main) watched_lanes=null; printf 'Watching: every PR\n' ;;
	qa) watched_lanes='[]'; printf 'Watching: demo deploys and releases, no PRs\n' ;;
	*)
		watched_lanes=$(jq -cn --arg lane "$lane" '[$lane]')
		printf 'Watching: PRs labelled lane:%s, and PRs from your workers\n' "$lane"
		if label_error=$(gh label create "lane:$lane" 2>&1 >/dev/null </dev/null); then
			printf 'Label lane:%s is ready\n' "$lane"
		else
			case "$label_error" in
				*"already exists"*) ;;
				*) printf 'Could not create the label lane:%s: %s\n' "$lane" "$(head -1 <<< "$label_error")" ;;
			esac
		fi ;;
esac
# The watcher discovers PMs by their role inboxes, and the poller repos by checkout.
if [ -n "$session_bus_dir" ]; then
	mkdir -p "$session_bus_dir/$inbox_name"
	common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
	printf '%s\n' "${common_dir%/.git}" > "$var_dir/checkout"
	# A worker this session sends to another repo reports back to this state.
	for pair in "cc:${CLAUDE_CODE_SESSION_ID:-}" "pi:${PI_SESSION_ID:-}" "codex:${CODEX_THREAD_ID:-}"; do
		sid=${pair#*:}
		case $sid in ""|*/*|*..*) continue ;; esac
		mkdir -p "/tmp/${pair%%:*}-session-states" 2>/dev/null &&
			printf '%s' "$var_dir" > "/tmp/${pair%%:*}-session-states/$sid" 2>/dev/null || true
	done
fi

# 1. Identity
section Identity
ghw=$(gh_label)
identity=""
if identity=$(gh api user -q .login 2>/dev/null); then
	printf 'identity: %s (via %s)\n' "${identity:-(empty)}" "$ghw"
else
	printf 'identity: unavailable (%s call failed)\n' "$ghw"
fi

# 2. Base ancestry
section "Base ancestry"
if git fetch origin -q 2>/dev/null; then
	printf 'fetch:   ok\n'
else
	printf 'fetch:   FAILED (origin refs may be stale)\n'
fi
default_branch=$(git rev-parse --abbrev-ref --verify origin/HEAD 2>/dev/null || true)
default_branch=${default_branch#origin/}
if [ -z "$default_branch" ]; then
	default_branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
fi

local_sha=$(git rev-parse --verify HEAD 2>/dev/null || true)
remote_sha=$(git rev-parse --verify "origin/${default_branch}" 2>/dev/null || true)
local_short=$(printf '%s' "$local_sha" | cut -c1-8)
remote_short=$(printf '%s' "$remote_sha" | cut -c1-8)

printf 'default: %s\n' "$default_branch"
printf 'local:   %s\n' "${local_short:-N/A}"
printf 'remote:  %s\n' "${remote_short:-N/A}"

if [ -z "$remote_sha" ]; then
	printf 'warn: cannot resolve origin/%s\n' "$default_branch"
elif [ "$local_sha" = "$remote_sha" ]; then
	printf 'state:   same as origin\n'
elif git merge-base --is-ancestor HEAD "origin/${default_branch}" 2>/dev/null; then
	printf 'state:   local is ancestor of remote (behind)\n'
elif git merge-base --is-ancestor "origin/${default_branch}" HEAD 2>/dev/null; then
	printf 'warn: local ahead of origin/%s — unpublished commits\n' "$default_branch"
else
	printf 'warn: local and origin/%s diverged\n' "$default_branch"
fi

# 2b. Rules freshness — skip the full rules read when nothing under .agent/ moved.
# Stamp is written by the AGENT after it reads (this script stays read-only);
# the exact command is printed so the stamp is one paste away.
section "Rules freshness"
rules_tree=$(git rev-parse --verify "origin/${default_branch}:.agent" 2>/dev/null || true)
rules_stamp="$var_dir/rules-read/${role}.stamp"
if [ -z "$var_dir" ]; then
	printf '%s\n' "$no_state"
elif [ -z "$rules_tree" ]; then
	printf 'rules:   no .agent/ tree on origin/%s\n' "$default_branch"
else
	rules_short=$(printf '%s' "$rules_tree" | cut -c1-8)
	if [ -f "$rules_stamp" ]; then
		read -r stamp_tree stamp_date < "$rules_stamp" || true
		if [ "$stamp_tree" = "$rules_tree" ]; then
			printf 'rules:   .agent/@%s UNCHANGED since %s → skip the rules read; grep one section only when a rule is in doubt\n' "$rules_short" "${stamp_date:-?}"
		else
			printf 'rules:   .agent/@%s CHANGED since %s (was %s) → read the changed files only:\n' "$rules_short" "${stamp_date:-?}" "$(printf '%s' "$stamp_tree" | cut -c1-8)"
			git diff-tree --name-only -r "$stamp_tree" "$rules_tree" 2>/dev/null | sed 's/^/  .agent\//' || true
			printf 'stamp:   mkdir -p %s && echo "%s %s" > %s\n' "$(dirname "$rules_stamp")" "$rules_tree" "$(date +%F)" "$rules_stamp"
		fi
	else
		printf 'rules:   .agent/@%s never read by role %s → read AGENTS.md + the .agent/ files it names, then stamp:\n' "$rules_short" "$role"
		printf 'stamp:   mkdir -p %s && echo "%s %s" > %s\n' "$(dirname "$rules_stamp")" "$rules_tree" "$(date +%F)" "$rules_stamp"
	fi
fi

# 2c. Handoff note — the previous same-role session's note, printed bounded;
# the agent folds it into the ready report.
section "Handoff note"
handoff="$var_dir/notes/${role}.md"
if [ -z "$var_dir" ]; then
	printf '%s\n' "$no_state"
elif [ -f "$handoff" ]; then
	printf 'file:    %s (modified %s)\n' "$handoff" "$(date -r "$handoff" '+%Y-%m-%d %H:%M' 2>/dev/null || stat -c %y "$handoff" 2>/dev/null | cut -c1-16)"
	head -80 "$handoff"
	if [ "$(wc -l < "$handoff")" -gt 80 ]; then printf '… (truncated at 80 lines; REWRITE DUE at wrap — state only, at most 80 lines)\n'; fi
	if grep -qE '^## (First thing tomorrow|Waiting on PO)' "$handoff" 2>/dev/null; then
		printf 'action:  lead your boot reply with ## First thing tomorrow and ## Waiting on PO above before reactive work\n'
	fi
else
	printf '(none at %s)\n' "$handoff"
fi

# 2d. Memory index — Claude Code auto-memory index for this checkout, if any.
section "Memory index"
mem_slug=$(printf '%s' "$repo_root" | sed 's|[^a-zA-Z0-9]|-|g') # the way Claude Code names the folder
claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mem_index="$claude_dir/projects/${mem_slug}/memory/MEMORY.md"
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && [ -f "$mem_index" ]; then
	mem_lines=$(wc -l < "$mem_index" | tr -d ' ')
	mem_bytes=$(wc -c < "$mem_index" | tr -d ' ')
	# Claude Code loads only the first 200 lines or 25 KB of MEMORY.md; prune by size, never by date
	verdict='ok'
	if [ "$mem_lines" -gt 180 ] || [ "$mem_bytes" -gt 22000 ]; then verdict='PRUNE DUE (near the 200-line / 25 KB load limit) — shorten hooks, bundle related lines; keep every memory linked; delete only wrong or used-up memories'; fi
	printf 'index:   %s lines · %s bytes · %s\n' "$mem_lines" "$mem_bytes" "$verdict"
else
	printf '(no Claude memory index for this checkout)\n'
fi
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
	sess_log="$claude_dir/projects/${mem_slug}/${CLAUDE_CODE_SESSION_ID}.jsonl"
	if [ -f "$sess_log" ]; then
		compacts=$(grep -c '"compact_boundary"' "$sess_log" 2>/dev/null || true)
		compacts=${compacts:-0}
		if [ "$compacts" -ge 3 ]; then
			printf 'warn:    this session already has %s compactions — wrap and start a fresh session to avoid context drift\n' "$compacts"
		fi
	fi
fi

# 3. Bus inbox
section "Bus inbox"
if [ -z "$session_bus_dir" ]; then
	printf '%s\n' "$no_state"
else
	# The watcher alone announces and marks new notes, including those
	# that arrived while this role was offline.
	printf 'Read notes named by bus events in %s/%s\n' "$session_bus_dir" "$inbox_name"
fi

# 4. gh-status
section "gh-status"
if [ -z "$gh_status_dir" ]; then
	printf '%s\n' "$no_state"
elif [ ! -d "$gh_status_dir" ]; then
	printf 'missing: %s — check the launchd poller\n' "$gh_status_dir"
else
	state_file="$gh_status_dir/status/state.json"
	if [ ! -f "$state_file" ]; then
		printf 'missing: %s/status/state.json — poller may not have run yet\n' "$gh_status_dir"
	else
		now=$(date +%s)
		mtime=$(file_mtime "$state_file")
		age=$((now - mtime))
		if [ "$age" -gt 300 ]; then
			printf 'state: %s old (stale)\n' "$(human_age "$age")"
		else
			printf 'state: %s old\n' "$(human_age "$age")"
		fi
	fi
fi

# The reader delivers unread activity separately, including comments and
# changes made while the session was offline. Boot never replays raw timelines.
section "Open PRs"
if [ -z "$gh_status_dir" ] || [ ! -d "$gh_status_dir/status" ]; then
	printf 'unavailable (no gh-status snapshots)\n'
elif [ "$watched_lanes" = '[]' ]; then
	printf 'not watched\n'
else
	find "$gh_status_dir/status" -name 'pr-*.json' -type f -exec cat {} + | jq -sr --argjson lanes "$watched_lanes" '
		(($lanes // []) | map("lane:" + .)) as $labels |
		map(select(.state == "OPEN")) as $open |
		[$open[] | select($lanes == null or any(.labels[]?; . as $label | $labels | index($label) != null))] |
		sort_by(.updatedAt) | reverse |
		if length == 0 then "none"
		else .[:20][] | "#\(.number) \(.isDraft // false | if . then "[DRAFT] " else "" end)\(.title) [\(.branch)] (\(.updatedAt))"
		end,
		([.[] | select(.isDraft == true)] | length) as $drafts |
		if $drafts >= 3 then "warn: \($drafts) Draft PRs open — finish, cut scope, or close before opening more" else empty end,
		if $lanes != null then "other open PRs: \(($open | length) - length) (other lanes, omitted)" else empty end'
fi

# 6. Board Ready rows
section "Board Ready rows"
if [ -z "$board_snapshot_file" ]; then
	printf '%s\n' "$no_state"
elif [ ! -f "$board_snapshot_file" ]; then
	printf 'missing: %s\n' "$board_snapshot_file"
else
	now=$(date +%s)
	mtime=$(file_mtime "$board_snapshot_file")
	age=$((now - mtime))
	if [ "$age" -gt 3600 ]; then
		printf 'snapshot: %s old (stale)\n' "$(human_age "$age")"
	else
		printf 'snapshot: %s old\n' "$(human_age "$age")"
	fi
	# Role-specific lane filtering is not determinable from a generic snapshot;
	# show all rows whose Status column is Ready.
	board_filter="${BOOT_BOARD_FILTER:-.}"
	ready_rows=$(grep '| Ready |' "$board_snapshot_file" 2>/dev/null | grep -E -- "$board_filter" | head -20)
	if [ -z "$ready_rows" ]; then
		printf 'no Ready rows\n'
	else
		if [ -n "${BOOT_BOARD_FILTER:-}" ]; then
			printf '(filter: BOOT_BOARD_FILTER=%s)\n' "$BOOT_BOARD_FILTER"
		else
			printf '(no lane filter — set BOOT_BOARD_FILTER to an ERE over the row text)\n'
		fi
		printf '%s\n' "$ready_rows"
		total=$(grep '| Ready |' "$board_snapshot_file" 2>/dev/null | grep -E -- "$board_filter" | wc -l | tr -d ' ')
		[ "$total" -gt 20 ] && printf '(showing 20 of %s)\n' "$total" || true
	fi
fi
