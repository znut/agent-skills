#!/usr/bin/env bash
readonly DRAW_LOCK="${AGENT_RUNTIME_DIR:-}/spawn-worker-draw.lock"

load_heavy_slots() {
	local file="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/worker-caps.json"
	[[ -f "$file" ]] || return 1
	HEAVY_SLOTS="$(jq -er 'if has("heavySlots") then .heavySlots else 2 end | select(type == "number" and . > 0 and . == floor)' "$file")" || {
		echo "worker-caps: invalid heavySlots in $file" >&2
		return 2
	}
}

load_worker_caps() {
	local file="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/worker-caps.json" val key
	[[ -f "$file" ]] || { CLAUDE_CAP=3 CODEX_CAP=3 ANTIGRAVITY_CAP=3 TOTAL_CAP=6; return 0; }
	for key in claude codex antigravity total; do
		val="$(jq -er --arg k "$key" '.[$k] | select(type == "number" and . >= 0 and . == floor)' "$file" 2>/dev/null)" || {
			echo "worker-caps: missing or invalid key '$key' in $file" >&2
			return 1
		}
		case "$key" in
			claude) CLAUDE_CAP="$val" ;;
			codex) CODEX_CAP="$val" ;;
			antigravity) ANTIGRAVITY_CAP="$val" ;;
			total) TOTAL_CAP="$val" ;;
		esac
	done
}

load_lane_cap() {
	local file="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/worker-caps.json" lane="${1:-}"
	lane_cap=""
	[[ -n "$lane" && -f "$file" ]] || return 0
	lane_cap="$(jq -er --arg l "$lane" '.lanes[$l] // empty | select(type == "number" and . >= 0 and . == floor)' "$file" 2>/dev/null || true)"
}

acquire_draw_lock() {
	local waited=0 holder start
	mkdir -p "$(dirname "$DRAW_LOCK")"
	while ! mkdir "$DRAW_LOCK" 2>/dev/null; do
		holder="$(head -n 1 "$DRAW_LOCK/pid" 2>/dev/null || true)"
		if [[ -n "$holder" ]]; then
			start="$(tail -n +2 "$DRAW_LOCK/pid" 2>/dev/null || true)"
			if ! ps -p "$holder" > /dev/null 2>&1 || { [[ -n "$start" ]] && [[ "$start" != "$(ps -o lstart= -p "$holder" 2>/dev/null)" ]]; }; then
				rm -rf "$DRAW_LOCK"
				continue
			fi
		fi
		[[ "$waited" -lt "${DRAW_LOCK_WAIT:-120}" ]] || { echo "worker-caps: draw lock stuck (holder pid ${holder:-?})" >&2; return 1; }
		sleep 1
		waited=$((waited + 1))
	done
	printf '%s\n%s\n' "$$" "$(ps -o lstart= -p $$)" > "$DRAW_LOCK/pid"
	trap 'release_draw_lock' EXIT
}

release_draw_lock() {
	trap - EXIT
	rm -rf "$DRAW_LOCK"
}

process_matches() {
	local pid start state
	pid="$(cat "$1/pid" 2>/dev/null || true)"
	start="$(cat "$1/pid-start" 2>/dev/null || true)"
	[[ "$pid" =~ ^[0-9]+$ ]] || return 1
	state="$(ps -o stat= -p "$pid" 2>/dev/null)" || return 1
	[[ "$state" != *Z* && ( -z "$start" || "$start" == "$(ps -o lstart= -p "$pid" 2>/dev/null)" ) ]]
}

# a native worker lives inside its owner Claude session; the session file holds its pid and UTC start
owner_session_live() {
	local f pid start
	for f in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/sessions/*.json; do
		[[ -f "$f" ]] && jq -e --arg s "$1" '.sessionId == $s' "$f" > /dev/null 2>&1 || continue
		pid="$(jq -r '.pid' "$f")" start="$(jq -r '.procStart // ""' "$f")"
		[[ "$pid" =~ ^[0-9]+$ && -n "$start" && "$(TZ=UTC ps -o lstart= -p "$pid" 2>/dev/null | sed 's/ *$//')" == "$start" ]] && return 0
	done
	return 1
}

native_provider() { jq -r '.provider // "claude"' "$1/native" 2>/dev/null || echo claude; }

# The one liveness rule for a native worker: its owner Claude session runs and Claude Code's own
# subagent meta does not say finished. Marker files (started, done) never keep it alive.
# A Codex one lives while the Codex process that started it runs.
native_live() {
	local session id pid
	if [[ -f "$1/native" && "$(native_provider "$1")" == codex ]]; then
		pid="$(sed -n 1p "$1/owner-pid" 2>/dev/null)"
		[[ -n "$pid" && "$(ps -o lstart= -p "$pid" 2>/dev/null)" == "$(sed -n 2p "$1/owner-pid")" ]]
		return
	fi
	[[ -f "$1/native" ]] && session="$(cat "$1/owner-session" 2>/dev/null)" && owner_session_live "$session" || return 1
	id="$(cat "$1/agent-id" 2>/dev/null)" || return 0
	! jq -e '.finished == true' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$session/subagents/agent-$id.meta.json" > /dev/null 2>&1
}

is_worker() { [[ "$1" == worker || "$1" == worker-* ]]; }

reap_run_tree() {
	is_worker "$1" && [[ -z "$3" ]] || return 0
	local lib
	lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
	(cd "$2" && source "$lib/state-dir.sh" && source "$lib/../launchers/reap-worktree.sh" && REAP_KEEP_PROXY=1 reap_worktree "$2" --apply) > /dev/null 2>&1 || true
}

worker_owner_session() {
	printf '%s\n' "${AGENT_OWNER_SESSION:-${CLAUDE_CODE_SESSION_ID:-${CODEX_THREAD_ID:-${PI_SESSION_ID:-}}}}"
}

register_worker_out() {
	local out="$1" parent key
	mkdir -p "$RUN_RECORD_DIR"
	parent="$(cd "$RUN_RECORD_DIR" && pwd -P)"
	if [[ "${out##*/}" != .* && "${out%/*}" -ef "$parent" ]]; then
		return 0
	fi
	mkdir -p "$parent/.external"
	key="$(printf '%s' "$out" | shasum -a 256)"
	[[ -L "$parent/.external/${key%% *}" ]] || ln -s "$out" "$parent/.external/${key%% *}"
}

count_workers() {
	local target_lane="${1:-}" d provider wlane record counted=()
	claude_live=0 codex_live=0 antigravity_live=0 lane_live=0
	for d in "$RUN_RECORD_DIR"/* "$RUN_RECORD_DIR"/.external/*; do
		[[ -d "$d" && ! -f "$d/done" ]] || continue
		if [[ -f "$d/native" ]]; then
			native_live "$d" || continue
			provider="$(native_provider "$d")"
		elif [[ -f "$d/pid" && -f "$d/agent" && -f "$d/provider" ]] && is_worker "$(<"$d/agent")"; then
			provider="$(<"$d/provider")"
			case "$provider" in claude | openai | codex | antigravity) ;; *) continue ;; esac
			if ! process_matches "$d"; then
				echo 137 > "$d/exit-code"
				touch "$d/done"
				continue
			fi
			[[ ! -f "$d/queue-pid" ]] || continue
		else
			continue
		fi
		for record in ${counted[@]+"${counted[@]}"}; do
			[[ ! "$d" -ef "$record" ]] || continue 2
		done
		counted+=("$d")
		case "$provider" in
			claude) claude_live=$((claude_live + 1)) ;;
			openai | codex) codex_live=$((codex_live + 1)) ;;
			antigravity) antigravity_live=$((antigravity_live + 1)) ;;
		esac
		if [[ -n "$target_lane" ]]; then
			wlane="$(cat "$d/lane" 2>/dev/null || true)"
			if [[ -z "$wlane" && -f "$d/native" ]]; then
				wlane="$(jq -r '.lane // empty' "$d/native" 2>/dev/null || true)"
			fi
			[[ "$wlane" != "$target_lane" ]] || lane_live=$((lane_live + 1))
		fi
	done
	total_live=$((claude_live + codex_live + antigravity_live))
}

worker_capacity() {
	local target_lane="${3:-}"
	load_worker_caps || return 1
	load_lane_cap "$target_lane"
	count_workers "$target_lane"
	case "$1" in
		claude) provider_live=$claude_live provider_cap=$CLAUDE_CAP ;;
		codex) provider_live=$codex_live provider_cap=$CODEX_CAP ;;
		antigravity) provider_live=$antigravity_live provider_cap=$ANTIGRAVITY_CAP ;;
	esac
	busy=""
	if (( total_live >= TOTAL_CAP )); then
		busy="total $total_live/$TOTAL_CAP busy (machine-wide)"
	elif (( provider_live >= provider_cap )); then
		busy="$1 $provider_live/$provider_cap busy (machine-wide)"
	elif [[ -n "$lane_cap" ]] && (( lane_live >= lane_cap )); then
		busy="lane $target_lane $lane_live/$lane_cap busy"
	fi
}

# Dependencies capture the earlier dispatch, even if its worker exits before its PR closes.
worker_dependency() {
	local out="$1" task branch dispatched record started
	[[ -s "$out/dependencies" ]] || return 0
	while read -r task branch dispatched; do
		record="$RUN_RECORD_DIR/$task"
		started="$dispatched"
		if [[ "$(cat "$record/dispatch-ms" 2>/dev/null || true)" == "$dispatched" ]]; then
			if [[ -f "$record/queue-pid" && ! -f "$record/done" ]]; then
				busy="waiting for $task PR to merge or close"
				return
			fi
			if [[ -s "$record/start-epoch" ]]; then
				started="$(cat "$record/start-epoch")000"
				[[ "$started" =~ ^[0-9]+$ ]] && (( started >= dispatched )) || started="$dispatched"
			fi
		fi
		# Without the GitHub poller no PR state arrives, so the finished run is enough.
		if [[ ! -d "$AGENT_GH_STATUS_DIR/status" ]]; then
			[[ -d "$record" && ! -f "$record/done" ]] || continue
			busy="waiting for $task to finish"
			return
		fi
		if ! jq -e -n --arg branch "$branch" --argjson started "$started" '
			any(inputs; .branch == $branch and (.state == "MERGED" or .state == "CLOSED")
				and (((.mergedAt // .closedAt // .updatedAt) | fromdateiso8601? // 0) * 1000 + 999 >= $started))
		' "$AGENT_GH_STATUS_DIR"/status/pr-*.json >/dev/null 2>&1; then
			busy="waiting for $task PR to merge or close"
			return
		fi
	done < "$out/dependencies"
	# Keep dependencies while capacity also blocks the run. A reopened PR must
	# still be closed when the worker is admitted.
}

worker_queued() { echo "$busy, queued" >&2; }

worker_started() {
	printf '%s %d/%d · total %d/%d\n' "$1" "$((provider_live + 1))" "$provider_cap" "$((total_live + 1))" "$TOTAL_CAP" >&2
}

record_worker_start() {
	local out="$1" cwd="$2" head remote_rev="" local_rev="" branch
	head="$(git -C "$cwd" rev-parse --verify HEAD 2>/dev/null)" || return 0
	if [[ -s "$out/continues" ]] && ! git -C "$cwd" symbolic-ref -q HEAD > /dev/null; then
		branch="$(cat "$out/continues")"
		remote_rev="$(git -C "$cwd" rev-parse --verify "refs/remotes/origin/$branch" 2>/dev/null || true)"
		local_rev="$(git -C "$cwd" rev-parse --verify "refs/heads/$branch" 2>/dev/null || true)"
	fi
	printf '%s %s %s\n' "$head" "$remote_rev" "$local_rev" > "$out/start-rev"
}

admit_native() {
	date +%s > "$1/start-epoch"
	perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000' > "$1/start-ms"
	worker_started "$2" 2>&1 | tee "$1/admission" >&2
	rm -f "$1/done"
}

require_free_record() {
	if [[ -f "$1/native" && ! -f "$1/done" ]]; then
		native_live "$1" || touch "$1/done"
	elif [[ -f "$1/queue-pid" && ! -f "$1/done" ]] && ! process_matches "$1"; then
		echo 137 > "$1/exit-code"
		touch "$1/done"
	fi
	[[ -f "$1/done" || ( ! -f "$1/native" && ! -f "$1/pid" ) ]] || {
		echo "worker already running or queued in $1" >&2
		return 1
	}
}

child_dispatch_admission() {
	local out="$1"
	if [[ -n "${WORKER_DISPATCH_PID:-}" && -f "$out/queue-pid" &&
		"$(cat "$out/queue-pid")" == "$WORKER_DISPATCH_PID" ]]; then
		[[ ! -f "$out/done" ]] || return 1
		worker_dependency "$out"
	else
		require_free_record "$out" || return 1
		rm -f "$out"/{dependencies,dispatch-ms,dispatch-state,role-state,dispatch-branch,ticket}
	fi
}

reap_dead_queued_child() {
	[[ -f "$1/queue-pid" ]] || return 0
	acquire_draw_lock || return 1
	if [[ -f "$1/queue-pid" && ! -f "$1/done" ]] && ! process_matches "$1"; then
		echo 137 > "$1/exit-code"
		touch "$1/done"
	fi
	release_draw_lock
}

stop_child_tree() {
	local pid="$1" i
	[[ "$pid" =~ ^[0-9]+$ ]] || return 0
	kill -TERM -- "-$pid" 2>/dev/null || true
	pkill -TERM -P "$pid" 2>/dev/null || true
	kill -TERM "$pid" 2>/dev/null || true
	for i in 1 2 3 4 5 6 7 8 9 10; do
		kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null || return 0
		sleep 0.2
	done
	kill -KILL -- "-$pid" 2>/dev/null || true
	pkill -KILL -P "$pid" 2>/dev/null || true
	kill -KILL "$pid" 2>/dev/null || true
}

stop_queued_child() {
	local qpid=""
	acquire_draw_lock || exit 1
	if [[ -f "$1/queue-pid" && ! -f "$1/done" ]]; then
		qpid="$(cat "$1/queue-pid" 2>/dev/null || true)"
		echo 143 > "$1/exit-code"
		touch "$1/done"
		release_draw_lock
		stop_child_tree "$qpid"
		return 0
	fi
	release_draw_lock
	return 1
}

start_child_process() {
	perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash "$1" "$2" < /dev/null > /dev/null 2>&1 &
	local pid=$!
	[[ "$2" != _queued ]] || echo "$pid" > "$CHILD_OUT/queue-pid"
	echo "$pid" > "$CHILD_OUT/pid"
	ps -o lstart= -p "$pid" > "$CHILD_OUT/pid-start" || true
}

publish_child() {
	if ! is_worker "$CHILD_AGENT"; then
		start_child_process "$1" _child
		echo "$CHILD_OUT"
		return
	fi
	if [[ -n "$busy" ]]; then
		worker_queued 2>&1 | tee "$CHILD_OUT/admission" >&2
		start_child_process "$1" _queued
		release_draw_lock
		echo queued
	else
		worker_started "$2" 2>&1 | tee "$CHILD_OUT/admission" >&2
		start_child_process "$1" _child
		release_draw_lock
		echo "$CHILD_OUT"
	fi
}

queued_child_main() {
	while :; do
		# a busy lock is retried: a queued child waits for capacity, so a slow holder is no reason to give up
		acquire_draw_lock 2>> "$CHILD_OUT/admission" || { sleep 5; continue; }
		if [[ -f "$CHILD_OUT/done" || ! -f "$CHILD_OUT/queue-pid" || "$(cat "$CHILD_OUT/queue-pid")" != "$$" ]]; then
			release_draw_lock
			return
		fi
		worker_capacity "$2" "$CHILD_OWNER" "$(cat "$CHILD_OUT/lane" 2>/dev/null || true)" 2>> "$CHILD_OUT/admission" || {
			echo 1 > "$CHILD_OUT/exit-code"
			touch "$CHILD_OUT/done"
			release_draw_lock
			return 1
		}
		worker_dependency "$CHILD_OUT"
		if [[ -z "$busy" ]]; then
			worker_started "$2" 2> "$CHILD_OUT/admission"
			start_child_process "$1" _child
			rm -f "$CHILD_OUT/queue-pid"
			release_draw_lock
			return
		fi
		release_draw_lock
		# 15 s keeps several queued pollers from holding the lock for a new spawn most of the time
		sleep 15
	done
}
