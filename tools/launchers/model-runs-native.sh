# shellcheck disable=SC2016 # jq program, not shell
readonly NATIVE_FINAL='
	[.[] | select(.type == "assistant") | {id: .message.id, content: (.message.content | if type == "string" then [{type: "text", text: .}] else . end)}] as $lines
	| [$lines[].content[]? | select(.type == "tool_use" and .name == "SubagentHandback") | .input.message | strings | select(. != "")] as $handbacks
	| [$lines[] | {id, text: ([.content[]? | select(.type == "text") | .text | strings] | join("\n"))} | select(.text != "")]
	| reduce .[] as $m ([]; if length > 0 and $m.id != null and .[-1].id == $m.id then .[-1].text += "\n" + $m.text else . + [$m] end)
	| {final: (($handbacks | last) // last.text // ""), handback: ($handbacks | length > 0)}'

native_paused() {
	[[ "$2" != true ]] && ! grep -q '^status:' <<< "$1"
}

native_status() {
	native_paused "$2" "$3" || return_status "$1" "$2"
}

reap_native_tree() {
	local reaper="$here/reap-worktree.sh"
	[[ -f "$reaper" ]] || return 0
	REAP_KEEP_PROXY=1 perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c 'source "$1" && reap_worktree "$2" --apply' _ "$reaper" "$1" < /dev/null > /dev/null 2>&1 &
}

native_record_owned() {
	[[ -n "$2" && -f "$1/native" && ! "$1/pid" -nt "$1/native" && -f "$1/owner-session" && "$(<"$1/owner-session")" == "$2" ]]
}

native_record_matches() {
	# $(…) drops trailing newlines on both sides: the record's prompt file ends in one, the Agent prompt does not.
	[[ -s "$1/prompt" ]] && jq -e --arg agent "$2" '(.type // .agent) == $agent' "$1/native" >/dev/null 2>&1 && [[ "$(cat)" == "$(cat "$1/prompt")" ]]
}

native_record_mentions() {
	local record="$1" agent="$2" text="$3" wt="" branch=""
	jq -e --arg agent "$agent" '(.type // .agent) == $agent' "$record/native" >/dev/null 2>&1 || return 1
	wt="$(jq -r '.worktree // empty' "$record/native" 2>/dev/null || true)"
	[[ -n "$wt" ]] || wt="$(read_file "$record/cwd")"
	branch="$(read_file "$record/dispatch-branch")"
	if [[ -n "$wt" && ( "$text" == *"$wt"* || "$text" == *"${wt/#$HOME/\~}"* ) ]]; then
		return 0
	fi
	[[ -n "$branch" && "$text" == *"$branch"* ]]
}

# A general-purpose agent that only mentions a worktree is the worker while no other agent has the run.
native_unclaimed() {
	[[ "$2" == worker-* || ! -s "$1/agent-id" || "$(<"$1/agent-id")" == "${3:-}" ]]
}

native_prompt() {
	local input="$1" agent session record files="" prompt_text="" mention_match=""
	agent="$(jq -r '.tool_input.subagent_type // empty' <<< "$input")" || return 2
	[[ "$agent" == worker-* || "$agent" == general-purpose ]] || return 0
	session="$(jq -r '.session_id // empty' <<< "$input")" || return 2
	prompt_text="$(jq -r '.tool_input.prompt | strings' <<< "$input" 2>/dev/null || true)"

	if [[ -n "$session" ]]; then
		for record in "$RUN_RECORD_DIR"/*; do
			[[ ! -f "$record/done" ]] && native_record_owned "$record" "$session" || continue
			files+=$'\n'"  $record/prompt"
			if printf '%s' "$prompt_text" | native_record_matches "$record" "$agent"; then
				touch "$record/started"
				return 0
			fi
			if [[ -z "$mention_match" && -n "$prompt_text" ]] && native_unclaimed "$record" "$agent" && native_record_mentions "$record" "$agent" "$prompt_text"; then
				mention_match="$record"
			fi
		done
	fi

	if [[ -n "$mention_match" ]]; then
		touch "$mention_match/started"
		return 0
	fi

	[[ "$agent" == worker-* ]] || return 0
	if [[ -n "$files" ]]; then
		printf 'Use the exact text of the launcher prompt file for %s. Open native runs owned by this session:%s\n' "$agent" "$files" >&2
	else
		printf 'Run spawn-worker for %s and use the exact text of its prompt file (%s/<task>/prompt).\n' "$agent" "$RUN_RECORD_DIR" >&2
	fi
	return 2
}

native_worktree() {
	local label='(^|[[:space:]])Worktree:?[[:blank:]]+' quoted='`([^`]+)`'
	local detached='(~?/[^[:cntrl:]]+),[[:blank:]]+detached at ' bare='(~?/[^[:space:]`,;]+)' path
	if [[ "$1" =~ $label$quoted || "$1" =~ $label$detached || "$1" =~ $label$bare ]]; then
		path="${BASH_REMATCH[2]}"
		path="${path/#\~\//$HOME/}"
		[[ "$path" == /* ]] || return 0
		[[ -d "$path" ]] || path="${path%.}"
		printf '%s\n' "$path"
	fi
}

native_hook() {
	local event="$1" input="$2" agent_type="" agent_id="" session transcript hook_cwd
	local first prompt_json prompt candidate candidate_started task="" record="" meta='{}' started="" timestamp worktree=""
	IFS=$'\t' read -r agent_type agent_id < <(jq -r '[.agent_type // "-", .agent_id // "-"] | @tsv' <<< "$input")
	[[ "$agent_type" != - && "$agent_id" =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ ]] || return 0
	if [[ "$event" == subagent-start ]]; then
		[[ "$agent_type" == worker-* || "$agent_type" == general-purpose ]] || return 0
		transcript="$(jq -r '.transcript_path // empty' <<< "$input")"
		[[ "$transcript" == *.jsonl ]] || return 0
		transcript="${transcript%.jsonl}/subagents/agent-$agent_id.jsonl"
	else
		transcript="$(jq -r '.agent_transcript_path // empty' <<< "$input")"
	fi
	[[ -f "$transcript" ]] || return 0
	session="${AGENT_OWNER_SESSION:-$(jq -r '.session_id // empty' <<< "$input")}"
	first="$(jq -cn 'first(inputs | select(.type == "user" and .isMeta != true))' "$transcript" 2>/dev/null)"
	prompt_json="$(jq -c '.message.content | if type == "string" then . else map(.text? // empty) | join("\n") end' <<< "$first" 2>/dev/null)"
	prompt="$(jq -r . <<< "$prompt_json")"
	if [[ ( "$agent_type" == worker-* || "$agent_type" == general-purpose ) && -n "$session" ]]; then
		local match_mode
		for match_mode in exact mention; do
			for candidate in "$RUN_RECORD_DIR"/*; do
				[[ ! -f "$candidate/done" || "$(read_file "$candidate/agent-id")" == "$agent_id" ]] || continue
				native_record_owned "$candidate" "$session" || continue
				if [[ "$match_mode" == exact ]]; then
					jq -ej . <<< "$prompt_json" | native_record_matches "$candidate" "$agent_type" || continue
				else
					native_unclaimed "$candidate" "$agent_type" "$agent_id" && native_record_mentions "$candidate" "$agent_type" "$prompt" || continue
				fi
				candidate_started="$(read_file "$candidate/start-ms")"
				timestamp="$(jq -r 'try (.timestamp | capture("^(?<second>[^.Z]+)(?:\\.(?<ms>[0-9]+))?Z$")
					| ((.second + "Z" | fromdateiso8601) * 1000) + (((.ms // "") + "000")[:3] | tonumber)) // 0' <<< "$first")"
				[[ ! "$candidate_started" =~ ^[0-9]+$ ]] || (( timestamp >= candidate_started )) || continue
				record="$candidate"
				printf '%s\n' "$agent_id" > "$record/agent-id"
				started="$candidate_started"
				task="${record##*/}"
				meta="$(read_file "$record/native")"
				worktree="$(jq -r '.worktree // empty' <<< "$meta")"
				[[ -n "$worktree" ]] || worktree="$(native_worktree "$prompt")"
				break 2
			done
		done
	fi
	if [[ "$agent_type" == general-purpose ]]; then
		[[ -n "$record" ]] || return 0
		agent_type="$(jq -r '.agent' <<< "$meta")"
	fi
	if [[ "$event" == subagent-start ]]; then
		[[ -n "$record" ]] || return 0
		touch "$record/started"
		return
	fi
	hook_cwd="$(jq -r '.cwd // empty' <<< "$input")"
	(
		trap '' HUP
		native_locked "$input"
	) < /dev/null > /dev/null 2>&1 &
	disown
}

native_row() {
	local input="$1" effort cursor seen=0 total prev_started prev_rev start_rev="" end_rev=""
	cursor="$AGENT_STATE_DIR/model-runs.cursor/$agent_id"
	[[ ! -f "$cursor" ]] || read -r seen prev_started prev_rev < "$cursor"
	# The transcript can grow after this count. Read with sed: `tail | head` breaks its pipe then, which loses the row.
	total="$(wc -l < "$transcript" | tr -d ' ')"
	[[ "$seen" =~ ^[0-9]+$ && "$seen" -le "$total" ]] || seen=0
	[[ "$total" -gt "$seen" ]] || return 0
	[[ -z "$hook_cwd" ]] || cd "$hook_cwd" 2>/dev/null || true
	if [[ -n "$record" ]]; then
		if [[ -d "$worktree" ]]; then
			cd "$worktree" || return 0
			end_rev="$(git -C "$worktree" rev-parse --verify HEAD 2>/dev/null || true)"
		fi
		if [[ -n "$started" && "$started" == "${prev_started:-}" && -n "${prev_rev:-}" ]]; then
			start_rev="$prev_rev"
		else
			start_rev="$(start_revision "$record" "$end_rev")"
		fi
	fi
	effort="$(jq -r '.effort // empty' <<< "$meta")"
	[[ -n "$effort" ]] || effort="$(git show "origin/main:.claude/agents/$agent_type.md" 2>/dev/null | sed -n 's/^effort: *//p' | head -1)"
	local branch="" sha
	[[ ! -d "$worktree" ]] || branch="$(branch_at "$worktree")"
	if [[ -z "$record" ]] && sha="$(grep -oE '\b[0-9a-f]{40}\b' <<< "$prompt" | head -n1)" && [[ -n "$sha" ]]; then
		branch="$(branch_at "${hook_cwd:-.}" "$sha")"
	fi
	local result final handback status
	result="$(sed -n "$((seen + 1)),${total}p" "$transcript" | jq -sc "$NATIVE_FINAL" 2>/dev/null)"
	final="$(jq -r '.final // ""' <<< "$result")"
	handback="$(jq -r '.handback // false' <<< "$result")"
	status="$(native_status "$agent_type" "$final" "$handback")"
	native_paused "$final" "$handback" || ended=true
	local question="" row
	[[ "$status" != blocked ]] || ! open_question "$final" || question=true
	row="$(sed -n "$((seen + 1)),${total}p" "$transcript" \
		| jq -cn --argjson in "$input" --argjson meta "$meta" \
			--argjson weights "$(jq -c . "${record:+$record/draw-weights}" 2>/dev/null || echo null)" \
			--arg why "$(read_file "${record:+$record/draw-why}")" --arg override "$(read_file "${record:+$record/override}")" \
			--arg agent "$agent_type" --arg task "$task" --arg branch "$branch" --arg effort "$effort" --arg class "$(jq -r '.class // empty' <<< "$meta")" \
			--arg status "$status" --arg start_rev "$start_rev" --arg end_rev "$end_rev" --arg question "$question" "
		def ant_tokens: $ANT_TOKENS;"'
		[inputs] as $lines
		| ($lines | map(select(.type == "assistant" and .message.id != null and .message.usage != null
			and .message.model != "<synthetic>"))) as $asst
		| ($asst | group_by(.message.id) | map(.[-1].message)) as $msgs
		| ($lines | map(select(.type == "user" or .type == "assistant") | .timestamp // empty | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) as $ts
		| ($msgs | map(.usage | ant_tokens)) as $u
		| ([$asst[] | .message | {id, content}]
			| group_by(.id) | map([.[].content[]?] | unique_by(tojson)) | add // []
			| map(if .type == "text" then (.text | strings | length) elif .type == "tool_use" then (.input | tojson | length) else 0 end)
			| add // 0) as $visible_chars
		| {provider: "ant", model: ($msgs | last | .model // null), agent: $agent,
			effort: ($effort | select(. != "") // null), task_class: ($class | select(. != "") // null), task: ($task | select(. != "") // null),
			task_size: $meta.size, ticket: $meta.ticket, status: ($status | select(. != "") // null),
			branch: ($branch | select(. != "") // null), lane: $meta.lane, draw_weights: $weights,
			draw_why: ($why | select(. != "") // null), override: ($override | select(. != "") // null),
			wall_s: (if ($ts | length) > 0 then ($ts | max) - ($ts | min) else null end),
			turns: ($msgs | length), exit: null, run_id: $in.agent_id, tokens_out_exact: false,
				start_rev: ($start_rev | select(. != "") // null), end_rev: ($end_rev | select(. != "") // null), question: ($question == "true")}
		+ ($u | reduce .[] as $m ({}; reduce ($m | keys[]) as $k (.; .[$k] += $m[$k])))
		| .tokens_out = ([.tokens_out, ($visible_chars / 4 | floor)] | max)')" || return 0
	finish_run "$(read_file "${record:+$record/continues}")" "$(read_file "${record:+$record/reason}")" <<< "$row" &&
		mkdir -p "$(dirname "$cursor")" && printf '%s %s %s\n' "$total" "$started" "$end_rev" > "$cursor"
}

native_locked() {
	local lock waited=0 holder start ended="" record_state
	# The run belongs to the repo it was dispatched in, not the session's.
	record_state="$(read_file "${record:+$record/dispatch-state}")"
	[[ -z "$record_state" ]] || export AGENT_STATE_DIR="$record_state"
	lock="$AGENT_STATE_DIR/model-runs.cursor/$agent_id.lock"
	mkdir -p "$(dirname "$lock")"
	until mkdir "$lock" 2>/dev/null; do
		holder="$(sed -n '1p' "$lock/pid" 2>/dev/null || true)"
		if [[ -n "$holder" ]]; then
			start="$(sed -n '2p' "$lock/pid" 2>/dev/null || true)"
			if ! ps -p "$holder" > /dev/null 2>&1 || [[ "$start" != "$(ps -o lstart= -p "$holder" 2>/dev/null)" ]]; then
				rm -rf "$lock"
				continue
			fi
		fi
		[[ "$waited" -lt 30 ]] || return 0
		sleep 1
		waited=$((waited + 1))
	done
	sh -c 'echo "$PPID"; ps -o lstart= -p "$PPID"' > "$lock/pid"
	native_row "$1"
	if [[ -n "$ended" && -n "$record" && ! -f "$record/done" && "$(read_file "$record/start-ms")" == "$started" ]] && touch "$record/done"; then
		[[ -z "$worktree" ]] || reap_native_tree "$worktree"
	fi
	rm -rf "$lock"
}

# Codex hooks. The record gets the files codex-child writes, so the run is logged the same way.
codex_hook() {
	local event="$1" input="$2" agent_id session transcript name candidate record="" worktree
	IFS=$'\t' read -r agent_id session transcript < <(jq -r '[.agent_id // "-", .session_id // "-", .agent_transcript_path // .transcript_path // "-"] | @tsv' <<< "$input")
	[[ "$agent_id" =~ ^[A-Za-z0-9_-]+$ && -f "$transcript" ]] || return 0
	name="$(jq -rn 'first(inputs | select(.type == "session_meta")) | .payload.agent_path // "" | split("/") | last // ""' "$transcript" 2>/dev/null)"
	[[ -n "$name" ]] || return 0
	for candidate in "$RUN_RECORD_DIR"/*; do
		[[ "$(basename "$candidate" | tr - _)" == "$name" ]] && native_record_owned "$candidate" "$session" || continue
		[[ "$(jq -r '.provider // empty' "$candidate/native")" == codex ]] || continue
		[[ ! -f "$candidate/done" || "$(read_file "$candidate/agent-id")" == "$agent_id" ]] || continue
		record="$candidate"
		break
	done
	[[ -n "$record" ]] || return 0
	printf '%s\n' "$agent_id" > "$record/agent-id"
	touch "$record/started"
	[[ "$event" == codex-stop ]] || return 0
	(
		trap '' HUP
		export AGENT_STATE_DIR
		AGENT_STATE_DIR="$(read_file "$record/dispatch-state")"
		echo codex > "$record/provider"
		jq -r '.agent' "$record/native" > "$record/agent"
		jq -r '.effort' "$record/native" > "$record/effort"
		jq -r '.model' <<< "$input" | tee "$record/model" > "$record/full-model"
		jq -r '.last_assistant_message // ""' <<< "$input" > "$record/last-message"
		jq -c --arg id "$agent_id" -n '[inputs | select(.type == "event_msg" and .payload.type == "token_count") | .payload.info.total_token_usage // empty] | last
			| {type: "thread.started", thread_id: $id}, {type: "turn.completed", usage: .}' "$transcript" > "$record/result.jsonl"
		date +%s > "$record/end-epoch"
		echo 0 > "$record/exit-code"
		child_row "$record"
		worktree="$(read_file "$record/cwd")"
		touch "$record/done"
		[[ -z "$worktree" ]] || reap_native_tree "$worktree"
	) < /dev/null > /dev/null 2>&1 &
	disown
}
