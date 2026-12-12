#!/usr/bin/env bash
set -euo pipefail
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
source "$here/../launchers/watch-wait.sh"

usage() {
	echo "usage: $0 <pm-<harness>-<lane>> [pr-number...] [--issue N...]" >&2
	exit 2
}

role="${1:-}"
shift || true
[[ "$role" =~ ^pm-[a-z0-9]+-[a-z0-9]+$ ]] || usage
inbox_name="$role-inbox"
lane="${role##*-}"

wait_started="$SECONDS"
max_wait="${AGENT_WATCH_LANE_MAX_WAIT:-3300}"
check_watch_wait_limit "$max_wait" AGENT_WATCH_LANE_MAX_WAIT || exit $?
timeout_message="timeout: no event in 55m. Check open work (chains file, handoff note, unanswered asks, queued tickets) and continue it before re-arming"
pr_numbers=()
issue_numbers=()
mode=pr
while [ $# -gt 0 ]; do
	case "$1" in
		--issue) mode=issue ;;
		--*) usage ;;
		*)
			if [ "$mode" = issue ]; then
				issue_numbers+=("$1")
			else
				pr_numbers+=("$1")
			fi
			;;
	esac
	shift
done

ci_fire_cap=20

source "$here/../worker-draw/state-dir.sh"
cursor_dir="${AGENT_WATCH_LANE_CURSOR_DIR:-$AGENT_STATE_DIR/watch-lane-cursors/$role}"
case "${AGENT_WATCH_LANE_CURSOR_DIR:-}" in ""|/*) ;; *) echo "watch-lane: AGENT_WATCH_LANE_CURSOR_DIR must be absolute" >&2; exit 2 ;; esac
bus_dir="$AGENT_SESSION_BUS_DIR"
gh_dir="$AGENT_GH_STATUS_DIR"
inbox="$bus_dir/$inbox_name"
events="$gh_dir/events"

[ -d "$inbox" ] || { echo "watch-lane: inbox missing: $inbox" >&2; exit 2; }
[ -d "$events" ] || { echo "watch-lane: events dir missing: $events" >&2; exit 2; }

watch_list_dir="$gh_dir/watch"
watch_list_file="$watch_list_dir/$role.list"
merged_seen_file="$watch_list_dir/merged-seen/$role.merged-seen"
merged_baseline_file="$watch_list_dir/merged-seen/$role.baseline"
label_cache="$watch_list_dir/$role.role-labels"
mkdir -p "$(dirname "$watch_list_file")" "$(dirname "$merged_seen_file")"
touch "$merged_seen_file"

if [ ! -f "$merged_baseline_file" ]; then
	baseline_tmp=$(mktemp "$merged_baseline_file.XXXXXX")
	for marker in "$events"/pr-*.merged; do
		[ -f "$marker" ] || continue
		marker_name="${marker##*/}"
		printf '%s\n' "${marker_name%.merged}"
	done > "$baseline_tmp"
	ln "$baseline_tmp" "$merged_baseline_file" 2>/dev/null || [ -f "$merged_baseline_file" ]
	rm "$baseline_tmp"
fi

is_merged_seen() {
	[ -f "$merged_seen_file" ] || return 1
	grep -Fxq -- "pr-$1" "$merged_seen_file" 2>/dev/null
}

mark_merged_seen() {
	printf 'pr-%s\n' "$1" >> "$merged_seen_file"
}

read_list_ids() {
	[ -f "$watch_list_file" ] || return 0
	grep -E "^${1}:[0-9]+[[:space:]]*\$" "$watch_list_file" 2>/dev/null | sed -E "s/^${1}:([0-9]+).*/\\1/"
}

read_label_ids() {
	[ -f "$label_cache" ] || return 0
	awk -F: -v kind="$1" '$1 == kind { print $2 }' "$label_cache"
}

self_ids_file="$AGENT_SELF_EVENTS_DIR/$role.ids"

bot_login="${AGENT_WATCH_LANE_BOT_LOGIN:-$(git config user.name 2>/dev/null || true)}"

# Ids in a batch that this session's own bgh calls created.
self_ids_in() {
	[ -n "$self_ids_file" ] && [ -s "$self_ids_file" ] || return 0
	jq -Rr 'fromjson? | .id // empty' <<< "$1" 2>/dev/null | grep -Fxf "$self_ids_file" || true
}

all_bot_comments() {
	local new_lines="$1"
	local line type actor
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		type=$(printf '%s' "$line" | jq -r '.type // empty' 2>/dev/null)
		actor=$(printf '%s' "$line" | jq -r '.actor // empty' 2>/dev/null)
		[ "$type" = "commented" ] && [ "$actor" = "$bot_login" ] || return 1
	done <<< "$new_lines"
	return 0
}

prune_ids() {
	local ids_file="$1" tmp
	tmp="${ids_file}.tmp.$$"
	grep -vFxf - "$ids_file" > "$tmp" 2>/dev/null || true
	mv "$tmp" "$ids_file"
}

export AGENT_WATCH_LANE_BOT_LOGIN="$bot_login"
event_lines() {
	bun --config=/dev/null --no-env-file "$here/event-lines.ts" "$@" || { echo "watch-lane: event-lines $1 failed" >&2; return 1; }
}

batch=""
emit() {
	[ -z "$1" ] || batch+="$1"$'\n'
}

bus_fields() {
	awk '
		NR == 1 && $0 != "---" { exit }
		NR > 1 && $0 == "---" { exit }
		/^from:/ { sub(/^from:[ \t]*/, ""); from = $0 }
		/^(subject|re):/ { sub(/^[a-z]+:[ \t]*/, ""); if (subj == "") subj = $0 }
		END { printf "%s\037%s\n", from, subj }' "$1" 2>/dev/null | tr -d '\r'
}

mkdir -p "$cursor_dir"

worker_baseline="$cursor_dir/worker-baseline"
if [ ! -f "$worker_baseline" ]; then
	(set -o noclobber; : > "$worker_baseline") 2>/dev/null || [ -f "$worker_baseline" ]
fi

cursors_initialized=0
if [ -f "$cursor_dir/.initialized" ] || [ -f "$cursor_dir/ci" ]; then
	cursors_initialized=1
else
	for previous_cursor in "$cursor_dir"/pr-* "$cursor_dir"/issue-*; do
		[ -f "$previous_cursor" ] || continue
		cursor_number="${previous_cursor##*/}"
		cursor_number="${cursor_number#*-}"
		case "$cursor_number" in ""|*[!0-9]*) continue ;; esac
		cursors_initialized=1
		break
	done
fi
ensure_cursor() {
	local name="$1"
	local cfile="$cursor_dir/$name" log="$events/$name.log"
	[ -f "$cfile" ] && return 0
	if [ "$cursors_initialized" = 1 ] && [ "$name" != ci ]; then
		echo 0 > "$cfile"
	elif [ -f "$log" ]; then
		wc -l < "$log" | tr -d ' ' > "$cfile"
	else
		echo 0 > "$cfile"
	fi
}

open_label_prs() {
	bgh pr list --state open --label "lane:$lane" --json number,labels --limit 100 2>/dev/null |
		jq -r --arg label "lane:$lane" '.[] | select(any(.labels[]?; .name == $label)) | "open:\(.number)"'
}

merged_label_prs() {
	local since
	since=$(jq -nr 'now - 30 * 86400 | strftime("%Y-%m-%dT00:00:00Z")') || return 1
	bgh api --paginate "repos/{owner}/{repo}/issues?state=closed&labels=lane%3A$lane&since=$since&per_page=100" 2>/dev/null |
		jq -r --arg label "lane:$lane" '.[] | select(.pull_request.merged_at != null and any(.labels[]?; .name == $label)) | "merged:\(.number)"'
}

label_last_refresh=0
label_refresh_interval=300

refresh_label_prs() {
	local now
	now=$(date +%s)
	if [ "$label_last_refresh" -ne 0 ] && [ "$((now - label_last_refresh))" -lt "$label_refresh_interval" ]; then
		return 0
	fi
	local open_prs merged_prs keep_cache=0 tmp
	if ! open_prs=$(open_label_prs); then
		open_prs=""
		keep_cache=1
		echo "watch-lane: bgh pr list failed, keeping previous label-derived PR set" >&2
	fi
	if ! merged_prs=$(merged_label_prs); then
		merged_prs=""
		keep_cache=1
		echo "watch-lane: merged PR list failed, keeping previous label-derived PR set" >&2
	fi
	tmp=$(mktemp "$label_cache.XXXXXX")
	{
		if [ "$keep_cache" = 1 ] && [ -f "$label_cache" ]; then
			cat "$label_cache"
		fi
		printf '%s\n' "$open_prs" "$merged_prs"
	} | awk 'NF && !seen[$0]++' > "$tmp"
	mv "$tmp" "$label_cache"
	label_last_refresh="$now"
}

bus_seen="$inbox/.seen"
fire_bus_events() {
	local f name from subject
	while IFS= read -r f; do
		name="${f##*/}"
		grep -Fxq -- "$name" "$bus_seen" 2>/dev/null && continue
		printf '%s\n' "$name" >> "$bus_seen"
		IFS=$'\037' read -r from subject < <(bus_fields "$f") || true
		emit "bus:${from:-unknown} $name${subject:+ $(jq -Rn --arg s "$subject" '$s')}"
	done < <(find "$inbox" -maxdepth 1 -type f ! -name '.*' | sort)
}

first_line_sum() {
	[ -s "$1" ] || return 0
	head -n 1 "$1" | cksum | cut -d' ' -f1
}

pr_status() {
	jq -r 'select(.state == "OPEN" and .isDraft == false and (.headOid // "") != "") | .headOid' \
		"$gh_dir/status/pr-$1.json" 2>/dev/null || true
}

codex_poll_stamp="$cursor_dir/codex-poll"
codex_poll_interval=60

poll_codex_approvals() {
	local now n out
	now=$(date +%s)
	[ "$((now - $(cat "$codex_poll_stamp" 2>/dev/null || echo 0)))" -ge "$codex_poll_interval" ] || return 0
	printf '%s\n' "$now" > "$codex_poll_stamp"
	for n in "${watch_prs[@]+"${watch_prs[@]}"}"; do
		[ ! -f "$events/pr-$n.merged" ] || continue
		[ -n "$(pr_status "$n")" ] || continue
		out=$(event_lines codex "$n" "$cursor_dir/codex-$n") || continue
		emit "$out"
	done
}

while true; do
	batch=""
	[ "$cursors_initialized" = 0 ] || fire_bus_events
	refresh_label_prs

	watch_prs=("${pr_numbers[@]+"${pr_numbers[@]}"}")
	while IFS= read -r n; do
		[ -n "$n" ] && watch_prs+=("$n")
	done < <(read_label_ids open)
	watch_issues=("${issue_numbers[@]+"${issue_numbers[@]}"}")
	while IFS= read -r n; do
		[ -n "$n" ] && watch_issues+=("$n")
	done < <(read_list_ids issue)

	if [ "$cursors_initialized" = 0 ]; then
		for n in "${watch_prs[@]+"${watch_prs[@]}"}"; do
			ensure_cursor "pr-$n"
		done
		for n in "${watch_issues[@]+"${watch_issues[@]}"}"; do
			ensure_cursor "issue-$n"
		done
		ensure_cursor ci
		printf '1\n' > "$cursor_dir/.initialized"
		cursors_initialized=1
		fire_bus_events
	fi

	emit "$(event_lines workers "$lane" "$cursor_dir")"

	while IFS= read -r n; do
		[ -f "$events/pr-$n.merged" ] || continue
		is_merged_seen "$n" && continue
		mark_merged_seen "$n"
		sha=$(jq -Rr 'fromjson? | select(.type == "merged") | .sha // empty' "$events/pr-$n.log" 2>/dev/null | tail -1 | cut -c1-9 || true)
		emit "pr:$n merged${sha:+ $sha}"
	done < <({
		printf '%s\n' "${watch_prs[@]+"${watch_prs[@]}"}"
		read_label_ids merged
	} | awk 'FILENAME != "-" { seen[$0] = 1; next } NF && !("pr-" $0 in seen)' \
		"$merged_baseline_file" "$merged_seen_file" -)

	for kind in pr issue; do
		if [ "$kind" = pr ]; then
			numbers=("${watch_prs[@]+"${watch_prs[@]}"}")
		else
			numbers=("${watch_issues[@]+"${watch_issues[@]}"}")
		fi
		for n in "${numbers[@]+"${numbers[@]}"}"; do
			[ "$kind" = issue ] || [ ! -f "$events/pr-$n.merged" ] || continue
			ensure_cursor "$kind-$n"
			log="$events/$kind-$n.log"
			[ -f "$log" ] || continue
			total=$(wc -l < "$log" | tr -d ' ')
			prev=$(cat "$cursor_dir/$kind-$n" 2>/dev/null || echo 0)
			if [ "$total" -lt "$prev" ]; then
				prev=0
				echo 0 > "$cursor_dir/$kind-$n"
			fi
			[ "$total" -gt "$prev" ] || continue
			new_lines=$(tail -n +"$((prev + 1))" "$log")
			echo "$total" > "$cursor_dir/$kind-$n"
			own=$(self_ids_in "$new_lines")
			if [ -n "$own" ]; then
				# Drop only the session's own comments: a batch that mixed one with other events used to pass whole.
				new_lines=$(jq -Rr --arg own "$own" '. as $raw | (fromjson? // {}) as $e | select(($own | split("\n") | index(($e.id // "") | tostring)) | not) | $raw' <<< "$new_lines")
				prune_ids "$self_ids_file" <<< "$own"
				[ -n "$new_lines" ] || continue
			fi
			all_bot_comments "$new_lines" && continue
			if ! out=$(event_lines timeline "$kind" "$n" "$cursor_dir/codex-$n" <<< "$new_lines"); then
				echo "$prev" > "$cursor_dir/$kind-$n"
				continue
			fi
			emit "$out"
		done
	done

	poll_codex_approvals

	log="$events/ci.log"
	if [ -f "$log" ]; then
		ensure_cursor ci
		total=$(wc -l < "$log" | tr -d ' ')
		prev=$(cat "$cursor_dir/ci" 2>/dev/null || echo 0)
		first=$(first_line_sum "$log")
		stored=$(cat "$cursor_dir/ci-first" 2>/dev/null || true)
		rotated=""
		if { [ -n "$stored" ] && [ "$stored" != "$first" ]; } || { [ -z "$stored" ] && [ "$total" -lt "$prev" ]; }; then
			if [ -z "$stored" ] || [ "$(first_line_sum "$log.1")" = "$stored" ]; then
				rotated=$(tail -n +"$((prev + 1))" "$log.1" 2>/dev/null || true)
			fi
			prev=0
		fi
		if [ "$total" -gt "$prev" ] || [ -n "$rotated" ]; then
			last=$total
			[ $((total - prev)) -gt "$ci_fire_cap" ] && last=$((prev + ci_fire_cap))
			if out=$({ [ -z "$rotated" ] || printf '%s\n' "$rotated"; sed -n "$((prev + 1)),${last}p" "$log"; } | event_lines ci-log "$lane"); then
				echo "$last" > "$cursor_dir/ci"
				printf '%s\n' "$first" > "$cursor_dir/ci-first"
				emit "$out"
			fi
		elif [ -z "$stored" ] && [ -n "$first" ]; then
			printf '%s\n' "$first" > "$cursor_dir/ci-first"
		fi
	fi

	if [ -n "$batch" ]; then
		printf '%s' "$batch"
		exit 0
	fi
	wait_for_next_poll_or_exit "$max_wait" "$wait_started" "$timeout_message"
done
