#!/usr/bin/env bash

set -uo pipefail

here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
draw_dir="$here/../worker-draw"
source "$draw_dir/state-dir.sh" || exit 0

# shellcheck disable=SC2016 # jq program, not shell
readonly FINISH_RUN='
	def part($n; $price): if ($n // 0) == 0 then 0 elif $price == null then null else $n * $price end;
	. as $r
	| (($reg[$r.provider] // []) | map(select(.id == $r.model)) | .[0].usd_per_mtok // null) as $p
	| (now * 1000 | floor) as $ms
	| {
		ts: (($ms / 1000 | floor | todate | rtrimstr("Z")) + "." + ("00" + ($ms % 1000 | tostring))[-3:] + "Z"),
		kind: (if .status == "provider_fault" then "provider_fault" else "run" end), task, branch, lane, task_class, task_size,
		ticket,
		role: (if .agent == "reviewer" then "reviewer" else "worker" end), agent, provider, model, effort, start_rev, end_rev, question,
		tokens_in, tokens_cached, tokens_cache_write, tokens_cache_write_1h, tokens_out,
		cost_usd: (if has("cost_usd") then .cost_usd
			elif $p == null or .tokens_in == null or .tokens_out == null then null
			else [part(.tokens_in - (.tokens_cached // 0) - (.tokens_cache_write // 0) - (.tokens_cache_write_1h // 0); $p.in),
				part(.tokens_cached; $p.cached_in), part(.tokens_cache_write; $p.cache_write),
				part(.tokens_cache_write_1h; $p.cache_write_1h), part(.tokens_out; $p.out)]
				| if any(. == null) then null else add / 1e6 * 10000 | round / 10000 end end),
		wall_s, turns, exit, status, run_id, draw_weights, draw_why, override
	} + if has("tokens_out_exact") then {tokens_out_exact} else {} end'

# shellcheck disable=SC2016 # jq program, not shell
readonly ANT_TOKENS='
	{tokens_in: ((.input_tokens // 0) + (.cache_creation_input_tokens // 0) + (.cache_read_input_tokens // 0)),
		tokens_cached: (.cache_read_input_tokens // 0),
		tokens_cache_write: (.cache_creation.ephemeral_5m_input_tokens // .cache_creation_input_tokens // 0),
		tokens_cache_write_1h: (.cache_creation.ephemeral_1h_input_tokens // 0),
		tokens_out: (.output_tokens // 0)}'

readonly IN_REPO='def in_repo($r): $r == "" or (.repo // $r) == $r;'

current_repo() { bash "$draw_dir/record.sh" repo; }

append() {
	[[ -n "$1" ]] || return 0
	bash "$draw_dir/record.sh" append "$1"
}

read_registry() {
	source "$draw_dir/models.sh" && cat "$MODELS_JSON"
}

append_handoff() {
	[[ -n "$1" ]] || return 0
	local lock="$AGENT_STATE_DIR/model-runs.lock" waited=0 holder start
	mkdir -p "$AGENT_STATE_DIR" || return 0
	until mkdir "$lock" 2>/dev/null; do
		holder="$(sed -n '1p' "$lock/pid" 2>/dev/null || true)"
		start="$(sed -n '2p' "$lock/pid" 2>/dev/null || true)"
		if [[ -n "$holder" ]] && { ! ps -p "$holder" >/dev/null 2>&1 || [[ -n "$start" && "$start" != "$(ps -o lstart= -p "$holder" 2>/dev/null)" ]]; }; then rm -rf "$lock"; continue; fi
		if [[ "$waited" -ge 30 ]]; then
			echo "model-runs: append lock timed out; appending without lock" >&2
			printf '%s\n' "$1" >> "$AGENT_STATE_DIR/model-runs-handoffs.jsonl"
			return 0
		fi
		sleep 1; waited=$((waited + 1))
	done
	sh -c 'printf "%s\n%s\n" "$PPID" "$(ps -o lstart= -p "$PPID")"' > "$lock/pid"
	printf '%s\n' "$1" >> "$AGENT_STATE_DIR/model-runs-handoffs.jsonl"
	rm -rf "$lock"
}

start_revision() {
	local head remote_rev local_rev
	read -r head remote_rev local_rev <<< "$(read_file "$1/start-rev")"
	if [[ -n "$2" && ( "$remote_rev" == "$2" || "$local_rev" == "$2" ) ]]; then head="$2"; fi
	printf '%s\n' "$head"
}

open_question() {
	awk '/^open_questions:/ {
		rest = $0; sub(/^open_questions:[[:space:]]*/, "", rest); sub(/(^|[[:space:]]+)#.*/, "", rest); sub(/[[:space:]]+$/, "", rest)
		if (rest == "") want = 1; else if (tolower(rest) !~ /^(\[[[:space:]]*\]|none|n\/a|null|~)$/) found = 1; next }
		want && /^[[:space:]]*(#.*)?$/ { next }
		want { if ($0 ~ /^[[:space:]]*-[[:space:]]+/) found = 1; want = 0 }
		END { exit !found }' <<< "$1"
}

branch_at() {
	local b
	[[ -n "${2:-}" ]] || b="$(git -C "$1" branch --show-current 2>/dev/null || true)"
	local base
	base="$(git -C "$1" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)"
	[[ -n "${b:-}" || "$(git -C "$1" rev-list --count "$base..${2:-HEAD}" 2>/dev/null)" != 0 ]] || { echo; return; }
	[[ -n "${b:-}" ]] || b="$(git -C "$1" for-each-ref --points-at "${2:-HEAD}" --format='%(refname:short)' refs/heads 2>/dev/null \
		| grep -vxE "${base#origin/}" | head -n1 || true)"
	[[ -n "$b" ]] || b="$(git -C "$1" for-each-ref --points-at "${2:-HEAD}" --format='%(refname:lstrip=3)' refs/remotes/origin 2>/dev/null \
		| grep -vxE "HEAD|${base#origin/}" | head -n1 || true)"
	printf '%s\n' "$b"
}

return_status() {
	[[ "$1" == worker-* ]] || return 0
	case "$(awk '/^status:/ { sub(/^status:[[:blank:]]*/, ""); status = $1 } END { print status }' <<< "$2")" in
		pass) echo finished ;;
		blocked)
			if grep -Eiq '^reason:.*(timed out .*waiting for verdict|review still running, call again)' <<< "$2"; then
				echo provider_fault
			else
				echo blocked
			fi ;;
		awaiting_external | review_pending) ;;
		*) echo stopped ;;
	esac
}

record_ticket() { read_file "$(run_record_for "${1:-.none}")/ticket"; }

finish_run() {
	local registry row first
	registry="$(read_registry)" || registry='{}'
	row="$(jq -c --arg c "${1:-}" 'if $c != "" then .branch = $c else . end' | jq -c --argjson reg "$registry" "$FINISH_RUN")" || return 0
	[[ -z "${1:-}" || -z "${2:-}" ]] || row="$(jq -c --arg c "$1" --arg r "$2" '. + {continues: $c, reason: $r}' <<< "$row")"
	if [[ "$(jq -r .kind <<< "$row")" == provider_fault ]]; then append "$row"; return; fi
	if [[ -n "${1:-}" && -n "${2:-}" && "$(jq -r .role <<< "$row")" == worker ]]; then
		first="$(jq -c --arg b "$1" --arg repo "$(current_repo)" "$IN_REPO"'select(.kind == "run" and .role == "worker" and .branch == $b and in_repo($repo)) | [.provider, .model, .effort]' \
			"$AGENT_STATE_DIR/model-runs.jsonl" 2>/dev/null | head -n1)"
		if [[ -n "$first" ]] && ! jq -e --argjson first "$first" '[.provider, .model, .effort] == $first' <<< "$row" > /dev/null; then
			append_handoff "$row"
			return 0
		fi
	fi
	append "$row"
}

read_file() { cat "$1" 2>/dev/null || true; }

codex_usage() {
	local out="$1" cum prev thread saved
	thread="$(jq -rs 'map(select(.type == "thread.started"))[0].thread_id // empty' "$out/result.jsonl" 2>/dev/null)"
	saved="$AGENT_STATE_DIR/model-runs.cursor/codex-$thread.json"
	[[ "$thread" =~ ^[A-Za-z0-9-]+$ ]] || saved=/dev/null
	cum="$(jq -cs '[.[] | select(.type == "turn.completed") | .usage] | last // empty
		| {input: (.input_tokens // 0), cached_input: (.cached_input_tokens // 0), output: (.output_tokens // 0)}' \
		"$out/result.jsonl" 2>/dev/null)"
	prev="$(jq -c . "$saved" 2>/dev/null)"
	# shellcheck disable=SC2016 # jq program, not shell
	jq -cs --arg id "$(read_file "$out/full-model")" --argjson cum "${cum:-null}" --argjson prev "${prev:-null}" '
		{provider: "oai", model: $id, cost_usd: null,
			run_id: (map(select(.type == "thread.started"))[0].thread_id // null),
			turns: (map(select(.type == "turn.completed")) | length)}
		+ if $cum == null then {}
		else ($prev // {input: 0, cached_input: 0, output: 0}) as $p
			| {tokens_in: ($cum.input - $p.input), tokens_cached: ($cum.cached_input - $p.cached_input),
				tokens_out: ($cum.output - $p.output)} end' "$out/result.jsonl" 2>/dev/null
	[[ -z "$cum" || "$saved" == /dev/null ]] || { mkdir -p "$(dirname "$saved")" && printf '%s\n' "$cum" > "$saved"; }
}

child_row() {
	local out="$1" provider short cwd branch="" start end usage='{}'
	provider="$(read_file "$out/provider")"
	short="$(read_file "$out/model")"
	cwd="$(read_file "$out/cwd")"
	[[ -n "$cwd" ]] && branch="$(branch_at "$cwd")"
	start="$(read_file "$out/start-epoch")"
	end="$(read_file "$out/end-epoch")"
	case "$provider" in
		openai | codex) usage="$(codex_usage "$out")" || usage='{"provider":"oai"}' ;;
		antigravity)
			local full_model
			full_model="$(read_file "$out/full-model")"
			usage="$(jq -ce --arg id "$full_model" '
				select(type == "object") |
				{provider: "gem", model: $id, run_id: .conversation_id, turns: .num_turns,
					duration_s: (.duration_seconds | if type == "number" then round else null end),
					tokens_in: .usage.input_tokens, tokens_cached: ([.usage.cache_read_tokens, .usage.input_tokens] | min),
					tokens_out: .usage.output_tokens}' "$out/result.jsonl" 2>/dev/null)" \
				|| usage="$(jq -cn --arg id "$full_model" '{provider: "gem", model: $id}')"
			;;
		claude)
			local registry
			registry="$(read_registry)" || registry='{}'
			usage="$(jq -c --arg short "$short" --argjson reg "$registry" "
				def ant_tokens: $ANT_TOKENS;"'
				(.modelUsage // {} | [.[]]) as $mu
				| (.usage // {input_tokens: ($mu | map(.inputTokens // 0) | add),
					cache_read_input_tokens: ($mu | map(.cacheReadInputTokens // 0) | add),
					cache_creation_input_tokens: ($mu | map(.cacheCreationInputTokens // 0) | add),
					output_tokens: ($mu | map(.outputTokens // 0) | add)} | ant_tokens) as $t
				| {provider: "ant",
					model: ($reg.ant // [] | map(select(.name == $short)) | .[0].id // $short),
					run_id: .session_id, turns: .num_turns, duration_s: ((.duration_ms // null) | if . then ./1000 | round else null end)}
				+ $t' "$out/result.json" 2>/dev/null)" \
				|| usage='{"provider":"ant"}'
			;;
		*) return 0 ;;
	esac
	local agent final status task
	agent="$(read_file "$out/agent")"
	task="$(basename "${cwd:-}")"
	if [[ "$provider" == claude ]]; then final="$(jq -r '.result // empty' "$out/result.json" 2>/dev/null)"; else final="$(read_file "$out/last-message")"; fi
	status="$(return_status "$agent" "$final")"
	if [[ "$provider" == antigravity && "$(read_file "$out/fault")" == quota\ * ]]; then status=provider_fault; fi
	local start_rev="" end_rev="" question=""
	if [[ "$agent" == worker-* && -n "$cwd" ]]; then
		end_rev="$(git -C "$cwd" rev-parse --verify HEAD 2>/dev/null || true)"
		start_rev="$(start_revision "$out" "$end_rev")"
	fi
	[[ "$status" != blocked ]] || ! open_question "$final" || question=true
	jq -c --arg start_rev "$start_rev" --arg end_rev "$end_rev" --arg question "$question" \
		--arg agent "$agent" --arg effort "$(read_file "$out/effort")" --arg class "$(read_file "$out/class")" \
		--arg size "$(read_file "$(run_record_for "${task:-.none}")/size")" --arg ticket "$(record_ticket "$task")" --arg status "$status" \
		--argjson weights "$(jq -c . "$out/draw-weights" 2>/dev/null || echo null)" \
		--arg why "$(read_file "$out/draw-why")" --arg override "$(read_file "$out/override")" \
		--arg task "$task" --arg branch "$branch" --arg lane "$(read_file "$out/lane")" \
		--arg exit "$(read_file "$out/exit-code")" --arg start "$start" --arg end "$end" '
		. + {agent: $agent, effort: ($effort | select(. != "") // null), task_class: ($class | select(. != "") // null), task: ($task | select(. != "") // null),
			task_size: ($size | select(. != "") // null), ticket: ($ticket | tonumber? // null), status: ($status | select(. != "") // null),
			branch: ($branch | select(. != "") // null), lane: ($lane | select(. != "") // null), draw_weights: $weights,
			draw_why: ($why | select(. != "") // null), override: ($override | select(. != "") // null),
			exit: ($exit | tonumber? // null), question: ($question == "true"),
			start_rev: ($start_rev | select(. != "") // null), end_rev: ($end_rev | select(. != "") // null),
			wall_s: (if $start != "" and $end != "" then ($end | tonumber) - ($start | tonumber) else .duration_s end)}
		| del(.duration_s)' <<< "$usage" | finish_run "$(read_file "$out/continues")" "$(read_file "$out/reason")"
}

branch_ticket() {
	jq -r --arg b "$1" --arg repo "$(current_repo)" "$IN_REPO"'select(.branch == $b and .ticket != null and in_repo($repo)) | .ticket' "$AGENT_STATE_DIR/model-runs.jsonl" 2>/dev/null | tail -n1
}

manager_row() {
	append "$(jq -cn --arg kind "$1" --arg branch "$2" --arg reason "${3:-}" --arg ticket "$(branch_ticket "$2")" '
		{ts: (now | todate), kind: $kind, branch: $branch, ticket: ($ticket | tonumber? // null)}
		+ if $reason != "" then {reason: $reason} else {} end')"
}

review_row() {
	local branch="$1" carried_from="$2" base="$3" sha common verdicts history c f rounds=0 blocks=0 hit blocked task task_class="" diff
	local reviewed=()
	sha="$(git rev-parse --verify "refs/heads/$branch" 2>/dev/null)" || return 0
	common="$(git rev-parse --path-format=absolute --git-common-dir)" || return 0
	verdicts="$common/.review-verdicts"
	history="$common/.review-gate/${branch//\//__}.reviewed"
	while IFS= read -r c; do
		hit=0 blocked=0
		for f in "$verdicts/$c"-*.md; do
			[[ -f "$f" ]] || continue
			hit=1
			[[ "$(head -n1 "$f")" != BLOCK ]] || blocked=1
		done
		rounds=$((rounds + hit))
		blocks=$((blocks + blocked))
		[[ "$hit" != 1 ]] || reviewed+=("$c")
	done < <(
		{
			git rev-list "$sha" ${carried_from:+"$carried_from"} "^$base"
			if [[ -f "$history" ]]; then cat "$history"; fi
		} | awk 'NF && !seen[$0]++'
	)
	if [[ "$rounds" -gt 0 ]]; then
		printf '%s\n' "${reviewed[@]}" > "$history"
	fi
	diff="$(git diff --shortstat "$base" "$sha" 2>/dev/null \
		| jq -Rc '{files: (capture("(?<n>[0-9]+) file").n // "0" | tonumber), insertions: (capture("(?<n>[0-9]+) insertion").n // "0" | tonumber),
			deletions: (capture("(?<n>[0-9]+) deletion").n // "0" | tonumber)}')"
	task="$(basename "$(git rev-parse --show-toplevel)")"
	task_class="$(read_file "$(run_record_for "$task")/class")"
	append "$(jq -cn --arg branch "$branch" --arg task "$task" --arg sha "$sha" --arg class "$task_class" \
		--arg size "$(read_file "$(run_record_for "$task")/size")" --arg ticket "$(record_ticket "$task")" \
		--argjson rounds "$rounds" --argjson blocks "$blocks" --argjson diff "${diff:-null}" '
		{ts: (now | todate), kind: "review", task: $task, branch: $branch,
			task_class: ($class | select(. != "") // null), task_size: ($size | select(. != "") // null),
			ticket: ($ticket | tonumber? // null),
			sha: $sha, rounds: $rounds, blocks: $blocks, diff: $diff}')"
}

exclude_native() {
	local log revisions
	jq -en --arg before "${1:-}" '$before | fromdateiso8601' > /dev/null 2>&1 \
		|| { echo "Usage: model-runs.sh exclude-native <before, e.g. 2026-12-05T06:36:27Z>" >&2; return 2; }
	for log in model-runs model-runs-handoffs; do
		[[ -f "$AGENT_STATE_DIR/$log.jsonl" ]] || continue
		revisions="$(jq -nc --arg before "$1" '
			[inputs] as $all
			| [$all[] | select(.kind == "run_revision" and .unscored == true) | [.run_id, .ts]] as $done
			| $all[]
			| select((.kind == "run" or .kind == "provider_fault") and .provider == "ant" and .tokens_out_exact == false and (.agent | strings | startswith("worker-"))
				and (.ts | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) < ($before | fromdateiso8601)
				and ([.run_id, .ts] | IN($done[]) | not))
			| {kind: "run_revision", repo, task, ts, run_id, unscored: true}' "$AGENT_STATE_DIR/$log.jsonl")" || return 1
		printf '%s: %s rows left out\n' "$log" "$(grep -c . <<< "$revisions")"
		[[ -n "$revisions" ]] || continue
		if [[ "$log" == model-runs ]]; then append "$revisions"; else append_handoff "$revisions"; fi
	done
}

case "${1:-}" in
	native-prompt)
		source "$here/model-runs-native.sh"
		native_prompt "$(cat)"
		exit $?
		;;
	subagent-start | subagent-stop)
		source "$here/model-runs-native.sh"
		native_hook "$1" "$(cat)"
		;;
	session-end)
		source "$here/model-runs-native.sh"
		native_session_end "$(cat)"
		;;
	exclude-native)
		exclude_native "${2:-}"
		exit $?
		;;
	child) [[ -d "${2:-}" ]] && child_row "$2" ;;
	review) [[ -n "${2:-}" && -n "${4:-}" ]] && review_row "$2" "$3" "$4" ;;
	tl-return)
		if [[ -n "${2:-}" && "${3:-}" == --reason && "${4:-}" =~ ^(bounce|stop|question)$ ]]; then manager_row tl_return "$2" "$4"
		else echo "Usage: model-runs.sh tl-return <branch> --reason bounce|stop|question" >&2; fi
		;;
	po_rework) if [[ -n "${2:-}" ]]; then manager_row po_rework "$2"; else echo "Usage: model-runs.sh po_rework <branch>" >&2; fi ;;
	*) echo "Usage: model-runs.sh <child|review|tl-return|po_rework|native-prompt|subagent-start|subagent-stop|session-end|exclude-native> [arguments]" ;;
esac
exit 0
