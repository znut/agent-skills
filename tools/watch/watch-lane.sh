#!/usr/bin/env bash
set -euo pipefail
here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
source "$here/../launchers/watch-wait.sh"

usage() {
	echo "usage: $0 <pm|tl-product|tl-platform> [pr-number...] [--issue N...]" >&2
	exit 2
}

role="${1:-}"
shift || true
case "$role" in
	pm) inbox_name="pm-inbox"; lane=pm ;;
	tl-product) inbox_name="tl-product-inbox"; lane=product ;;
	tl-platform) inbox_name="tl-platform-inbox"; lane=platform ;;
	*) usage ;;
esac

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
label_cache="$watch_list_dir/$role.labels"
exclude_pm="${AGENT_WATCH_LANE_EXCLUDE_PM:-0}"
if [ "$role" != pm ] && [ "$exclude_pm" = 1 ]; then
	label_cache="$label_cache.exclude-pm"
fi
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

self_swallow_ids() {
	local new_lines="$1"
	[ -n "$self_ids_file" ] && [ -f "$self_ids_file" ] || return 1

	local -a ids=()
	local line id
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		id=$(printf '%s' "$line" | jq -r '.id // empty' 2>/dev/null)
		[ -n "$id" ] || return 1
		ids+=("$id")
	done <<< "$new_lines"
	[ "${#ids[@]}" -gt 0 ] || return 1

	for id in "${ids[@]}"; do
		grep -Fxq -- "$id" "$self_ids_file" || return 1
	done
	printf '%s\n' "${ids[@]}"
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

all_bare_approvals() {
	local new_lines="$1"
	printf '%s\n' "$new_lines" | jq -es 'all(.[]; .type == "approved" and ((.body // "") == ""))' >/dev/null 2>&1
}

prune_ids() {
	local ids_file="$1" tmp
	tmp="${ids_file}.tmp.$$"
	grep -vFxf - "$ids_file" > "$tmp" 2>/dev/null || true
	mv "$tmp" "$ids_file"
}

describe_events() {
	local prefix="$1" n="$2" lines="$3" out
	out=$(printf '%s\n' "$lines" | jq -Rr --arg bot "$bot_login" '
		def clean:
			(. // "")
			| gsub("(?s)<!--.*?-->"; "")
			| gsub("!\\[(?<p>P[0-9]) Badge\\]\\([^)]*\\)"; .p)
			| gsub("!\\[[^\\]]*\\]\\([^)]*\\)"; "")
			| gsub("<[^>]*>"; "")
			| gsub("\\*\\*"; "")
			| split("\n")
			| map(gsub("^[#>\\s]+"; "") | gsub("\\s+"; " ") | gsub("\\s+$"; ""))
			| map(select(length > 0)) | (.[0] // "")
			| gsub("(gh[pousr]_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]{12,}"; "[redacted]")
			| gsub("(?i)bearer [A-Za-z0-9._~+/=-]{12,}"; "bearer [redacted]")
			| if length > 160 then .[0:159] + "…" else . end;
		def tail_text: clean | if . == "" then "" else ": " + . end;
		fromjson? | select(.type != null) |
		(.actor // "unknown") as $a |
		if .type == "commented" then
			if $a == $bot then empty
			elif (.body // "" | test("codex-review-receipt")) then empty
			elif (.body // "" | test("codex-review-state:v1")) then
				(.body | capture("\"code_review\":\\{\"commit_sha\":\"(?<sha>[0-9a-f]+)\".*?\"status\":\"(?<st>[a-z_]+)\"") // null) as $c |
				if $c then "\($a) codex review \($c.st) on \($c.sha[0:9])" else "\($a) commented" + (.body | tail_text) end
			elif .kind == "review-thread" then "\($a) review \((.path // "") | split("/") | last):\(.line // "?")" + (.body | tail_text)
			elif .kind == "review" then "\($a) review" + (.body | tail_text)
			else "\($a) commented" + (.body | tail_text) end
		elif .type == "approved" then "approved by \($a)" + (.body | tail_text)
		elif .type == "changes-requested" then "changes requested by \($a)" + (.body | tail_text)
		elif (.type | startswith("checks-")) then "checks: \(.type | ltrimstr("checks-")) on \((.sha // "") | .[0:9])"
		else "\(.type)" + (if .sha then " \(.sha[0:9])" else "" end) end
	') || out=""
	[ -n "$out" ] || return 1
	printf '%s\n' "$out" | awk -v p="$prefix" -v n="$n" '
		NR <= 5 { print p ":" n " " $0 }
		END { if (NR > 5) print p ":" n " +" NR - 5 " more" }'
}

bus_detail() {
	awk '
		NR == 1 && $0 != "---" { exit }
		NR > 1 && $0 == "---" { exit }
		/^from:/ { sub(/^from:[ \t]*/, ""); from = $0 }
		/^(subject|re):/ { sub(/^[a-z]+:[ \t]*/, ""); if (subj == "") subj = $0 }
		END {
			gsub(/"/, "\x27", subj)
			if (length(subj) > 160) subj = substr(subj, 1, 159) "…"
			if (from != "") printf " from=%s", from
			if (subj != "") printf " subject=\"%s\"", subj
		}' "$1" 2>/dev/null | tr -d '\r'
}

merged_detail() {
	local who
	who=$(bgh pr view "$1" --json mergedBy --jq '.mergedBy.login // empty' 2>/dev/null </dev/null || true)
	[ -z "$who" ] || printf ' by %s' "$who"
}

mkdir -p "$cursor_dir"

worker_baseline="$cursor_dir/worker-baseline"
if [ ! -f "$worker_baseline" ]; then
	(set -o noclobber; : > "$worker_baseline") 2>/dev/null || [ -f "$worker_baseline" ]
fi

fire_worker_event() {
	local marker record task owner agent cursor status exit_code
	[ -d "$RUN_RECORD_DIR" ] || return 0
	while IFS= read -r -d '' marker; do
		record="${marker%/done}"
		task="${record##*/}"
		[[ "$task" =~ ^[a-z0-9-]+$ ]] || continue
		cursor="$cursor_dir/worker-done-$task"
		[ "$marker" -nt "$cursor" ] || continue
		IFS= read -r owner 2>/dev/null < "$record/lane" || continue
		[ "$owner" = "$lane" ] || continue
		IFS= read -r agent 2>/dev/null < "$record/agent" || continue
		[ "$agent" != reviewer ] || continue
		status=
		exit_code=$(cat "$record/exit-code" 2>/dev/null || true)
		if [ "$exit_code" = 0 ]; then
			status=$(awk '/^status: *(pass|blocked|awaiting_external|review_pending)[[:space:]]*$/ { status = $2 } END { print status }' \
				"$record/last-message" 2>/dev/null || true)
		fi
		touch -r "$marker" "$cursor" 2>/dev/null || continue
		printf 'worker:%s %s\n' "$task" "${status:-stopped}"
		exit 0
	done < <(find "$RUN_RECORD_DIR" -mindepth 2 -maxdepth 2 -type f -name done -newer "$worker_baseline" -print0)
}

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
	if [ "$cursors_initialized" = 1 ]; then
		echo 0 > "$cfile"
	elif [ -f "$log" ]; then
		wc -l < "$log" | tr -d ' ' > "$cfile"
	else
		echo 0 > "$cfile"
	fi
}

main_red_seen="$watch_list_dir/$role.main-red-seen"
if [ "$role" != pm ] && [ ! -f "$main_red_seen" ]; then
	: > "$main_red_seen"
	for marker in "$events"/main-health-*.red; do
		[ -f "$marker" ] || continue
		marker="${marker##*/main-health-}"
		printf '%s\n' "${marker%.red}" >> "$main_red_seen"
	done
fi

open_label_prs() {
	bgh pr list --state open --json number,labels --limit 100 2>/dev/null |
		jq -r --arg label "lane:$lane" --arg role "$role" --arg exclude_pm "$exclude_pm" \
			'.[] | select(any(.labels[]?; .name == $label)) | select($exclude_pm != "1" or $role == "pm" or all(.labels[]?; .name != "lane:pm")) | "open:\(.number)"'
}

merged_label_prs() {
	local since
	since=$(jq -nr 'now - 30 * 86400 | strftime("%Y-%m-%dT00:00:00Z")') || return 1
	bgh api --paginate "repos/{owner}/{repo}/issues?state=closed&labels=lane%3A$lane&since=$since&per_page=100" 2>/dev/null |
		jq -r --arg role "$role" --arg exclude_pm "$exclude_pm" \
			'.[] | select(.pull_request.merged_at != null) | select($exclude_pm != "1" or $role == "pm" or all(.labels[]?; .name != "lane:pm")) | "merged:\(.number)"'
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

fire_bus_event() {
	local f
	f=$(find "$inbox" -maxdepth 1 -type f ! -name '.*' | head -1)
	if [ -n "$f" ]; then
		echo "bus:$f$(bus_detail "$f")"
		exit 0
	fi
}

while true; do
	[ "$cursors_initialized" = 0 ] || fire_bus_event
	refresh_label_prs

	watch_prs=("${pr_numbers[@]+"${pr_numbers[@]}"}")
	while IFS= read -r n; do
		[ -n "$n" ] && watch_prs+=("$n")
	done < <(read_label_ids open; read_list_ids pr)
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
		[ "$role" != tl-platform ] || ensure_cursor ci
		printf '1\n' > "$cursor_dir/.initialized"
		cursors_initialized=1
		fire_bus_event
	fi

	fire_worker_event

	while IFS= read -r n; do
		[ -f "$events/pr-$n.merged" ] || continue
		is_merged_seen "$n" && continue
		mark_merged_seen "$n"
		echo "merged:$n$(merged_detail "$n")"
		exit 0
	done < <({
		printf '%s\n' "${watch_prs[@]+"${watch_prs[@]}"}"
		read_label_ids merged
	} | awk 'FILENAME != "-" { seen[$0] = 1; next } NF && !("pr-" $0 in seen)' \
		"$merged_baseline_file" "$merged_seen_file" -)

	for n in "${watch_prs[@]+"${watch_prs[@]}"}"; do
		[ ! -f "$events/pr-$n.merged" ] || continue
		ensure_cursor "pr-$n"
		log="$events/pr-$n.log"
		[ -f "$log" ] || continue
		total=$(wc -l < "$log" | tr -d ' ')
		prev=$(cat "$cursor_dir/pr-$n" 2>/dev/null || echo 0)
		if [ "$total" -lt "$prev" ]; then
			prev=0
			echo 0 > "$cursor_dir/pr-$n"
		fi
		[ "$total" -gt "$prev" ] || continue
		new_lines=$(tail -n +"$((prev + 1))" "$log")
		echo "$total" > "$cursor_dir/pr-$n"
		matched=$(self_swallow_ids "$new_lines") && {
			prune_ids "$self_ids_file" <<< "$matched"
			continue
		}
		all_bot_comments "$new_lines" && continue
		all_bare_approvals "$new_lines" && continue
		describe_events activity "$n" "$new_lines" || echo "activity:$n"
		exit 0
	done
	for n in "${watch_issues[@]+"${watch_issues[@]}"}"; do
		ensure_cursor "issue-$n"
		log="$events/issue-$n.log"
		[ -f "$log" ] || continue
		total=$(wc -l < "$log" | tr -d ' ')
		prev=$(cat "$cursor_dir/issue-$n" 2>/dev/null || echo 0)
		if [ "$total" -lt "$prev" ]; then
			prev=0
			echo 0 > "$cursor_dir/issue-$n"
		fi
		[ "$total" -gt "$prev" ] || continue
		new_lines=$(tail -n +"$((prev + 1))" "$log")
		echo "$total" > "$cursor_dir/issue-$n"
		matched=$(self_swallow_ids "$new_lines") && {
			prune_ids "$self_ids_file" <<< "$matched"
			continue
		}
		all_bot_comments "$new_lines" && continue
		all_bare_approvals "$new_lines" && continue
		describe_events issue-activity "$n" "$new_lines" || echo "issue-activity:$n"
		exit 0
	done
	if [ "$role" != pm ]; then
		for marker in "$events"/main-health-*.red; do
			[ -f "$marker" ] || continue
			sha="${marker##*/main-health-}"
			sha="${sha%.red}"
			grep -Fxq -- "$sha" "$main_red_seen" && continue
			printf '%s\n' "$sha" >> "$main_red_seen"
			printf 'main-red:%s %s\n' "$sha" "$marker"
			exit 0
		done
	fi
	log="$events/ci.log"
	if [ "$role" = tl-platform ]; then
		ensure_cursor ci
		if [ -f "$log" ]; then
			total=$(wc -l < "$log" | tr -d ' ')
			prev=$(cat "$cursor_dir/ci" 2>/dev/null || echo 0)
			if [ "$total" -lt "$prev" ]; then
				prev=0
				echo 0 > "$cursor_dir/ci"
			fi
			if [ "$total" -gt "$prev" ]; then
				last=$total
			[ $((total - prev)) -gt "$ci_fire_cap" ] && last=$((prev + ci_fire_cap))
				echo "$last" > "$cursor_dir/ci"
				fires=$(sed -n "$((prev + 1)),${last}p" "$log" | jq -Rr 'fromjson? | select(.type != "host-strain" and .type != "main-red") | "ci:\(.type) run=\(.run) branch=\(.branch)"')
				[ -n "$fires" ] && { printf '%s\n' "$fires"; exit 0; }
			fi
		fi
	fi
	wait_for_next_poll_or_exit "$max_wait" "$wait_started" "$timeout_message"
done
