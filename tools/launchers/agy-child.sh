#!/usr/bin/env bash

set -euo pipefail

AGY_CHILD_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
readonly AGY_CHILD_DIR
# shellcheck source=codex-child.sh
source "$AGY_CHILD_DIR/codex-child.sh"
source "$AGY_CHILD_DIR/../worker-draw/provider-gate.sh"

readonly AGY_PROVIDER=antigravity

agy_cli_ready() {
	command -v agy > /dev/null 2>&1 || { echo "agy-child: agy CLI not found on PATH" >&2; return 1; }
	bun "$AGY_CHILD_DIR/../worker-draw/provider-quota.mjs" agy > /dev/null 2>&1 || { echo "agy-child: agy CLI is signed out or its usage read failed" >&2; return 1; }
	agy_bare_config
}

full_model_for() {
	model_id gem "$1" 2> /dev/null \
		|| { echo "agy-child: --model must be one of: $(model_names gem | paste -sd, -) (got \"$1\")" >&2; return 2; }
}

agy_bare_config() {
	[[ "$(env -u GEMINI_API_KEY -u GOOGLE_API_KEY agy mcp list < /dev/null 2>&1)" == *"No MCP servers configured"* ]] || { echo "agy-child: an MCP server is configured; remove it for agy runs" >&2; return 1; }
	[[ "$(env -u GEMINI_API_KEY -u GOOGLE_API_KEY agy plugin list < /dev/null 2>&1)" == *"No plugins installed"* ]] || { echo "agy-child: a plugin is installed; remove it for agy runs" >&2; return 1; }
}

is_linked_worktree() {
	local git_dir common
	git_dir="$(git -C "$1" rev-parse --path-format=absolute --git-dir 2> /dev/null)" || return 1
	common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2> /dev/null)" || return 1
	[[ "$git_dir" != "$common" ]]
}

readonly AGY_UNSUPPORTED='thinking level is unsupported|THINKING_LEVEL_|unsupported (model|effort)'

agy_error_text() {
	jq -r '.error // empty | if type == "string" then . else tojson end' "$1/result.jsonl" 2> /dev/null || true
}

agy_outcome() {
	local out="$1" code="$2" text
	text="$(jq -r '.status // empty' "$out/result.jsonl" 2> /dev/null || true) $(agy_error_text "$out") $(cat "$out/stderr.log" 2> /dev/null || true)"
	if [[ "$code" == 0 ]] && jq -e '.status == "SUCCESS" and ((.response // "") | length > 0)' "$out/result.jsonl" > /dev/null 2>&1; then
		echo ok
	elif [[ "$code" == 3 || "$text" == *RESOURCE_EXHAUSTED* ]] || grep -qiE 'quota|usage limit|rate limit|exhausted' <<< "$text"; then
		echo quota
	elif grep -qiE "$AGY_UNSUPPORTED" <<< "$text"; then
		echo unsupported
	else
		echo error
	fi
}

record_quota_stop() {
	local out="$1" full_model="${2:-}" stamp parsed epoch="" now group="" duration seconds part unit
	now="$(date +%s)"
	while IFS= read -r duration; do
		seconds=0
		for unit in h m s; do
			if [[ "$duration" =~ ([0-9]+)$unit ]]; then
				part=$((10#${BASH_REMATCH[1]}))
				case "$unit" in h) part=$((part * 3600)) ;; m) part=$((part * 60)) ;; esac
				seconds=$((seconds + part))
			fi
		done
		parsed=$((now + seconds))
		[[ "$parsed" -le "${epoch:-0}" ]] || epoch="$parsed"
	done < <(grep -ohE 'Resets in ([0-9]+h([0-9]+m)?([0-9]+s)?|[0-9]+m([0-9]+s)?|[0-9]+s)' "$out/result.jsonl" "$out/stderr.log" 2> /dev/null)
	if [[ -z "$epoch" ]]; then
		while IFS= read -r stamp; do
			parsed="$(date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$stamp" +%s 2> /dev/null || date -u -d "$stamp" +%s 2> /dev/null)" || continue
			[[ "$parsed" -le "${epoch:-$now}" ]] || epoch="$parsed"
		done < <(grep -ohE '20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:]+Z' "$out/result.jsonl" "$out/stderr.log" 2> /dev/null)
	fi
	printf 'quota %s\n' "${epoch:-no reset time in the message}" > "$out/fault"
	[[ -z "$full_model" ]] || group="$(model_quota_group gem "$full_model" 2> /dev/null || true)"
	provider_mark_unavailable agy "${epoch:-}" "$group" "$now" || true
}

child_main() {
	local out="$CHILD_OUT" cwd="$CHILD_CWD" agent="$CHILD_AGENT" effort="$CHILD_EFFORT" full_model="$CHILD_FULL_MODEL"
	local owner="$CHILD_OWNER" full_prompt_file="$CHILD_FULL_PROMPT_FILE" child_code outcome error_text stderr_error
	local resume_args=()
	[[ -z "$CHILD_RESUME" ]] || resume_args=(--conversation "$CHILD_RESUME")
	set +e
	cd "$cwd" || { echo 1 > "$out/exit-code"; touch "$out/done"; exit 1; }
	if ! agy_cli_ready 2> "$out/stderr.log"; then
		echo "cli" > "$out/fault"
		echo 1 > "$out/exit-code"
		touch "$out/done"
		exit 1
	fi
	local group back
	group="$(model_quota_group gem "$full_model" || true)"
	back="$(provider_group_back_at agy "$group")"
	if [[ -n "$back" ]]; then
		printf 'quota %s\n' "$back" > "$out/fault"
		echo 3 > "$out/exit-code"
		touch "$out/done"
		exit 3
	fi
	if is_worker "$agent"; then record_worker_start "$out" "$cwd"; fi
	date +%s > "$out/start-epoch"
	AGENT_OWNER_SESSION="$owner" env -u GEMINI_API_KEY -u GOOGLE_API_KEY nohup agy \
		--model "$full_model-$effort" --output-format json --dangerously-skip-permissions \
		${resume_args[@]+"${resume_args[@]}"} -p "$(cat "$full_prompt_file")" \
		< /dev/null > "$out/result.jsonl" 2> "$out/stderr.log"
	child_code=$?
	outcome="$(agy_outcome "$out" "$child_code")"
	case "$outcome" in
		ok)
			jq -r '.response' "$out/result.jsonl" > "$out/last-message"
			child_code=0
			;;
		quota) record_quota_stop "$out" "$full_model"; [[ "$child_code" != 0 ]] || child_code=3 ;;
		unsupported)
			cell_skip_today "$full_model" "$effort"
			error_text="$(agy_error_text "$out")"
			if ! grep -qiE "$AGY_UNSUPPORTED" <<< "$error_text" && stderr_error="$(grep -im1 -E "$AGY_UNSUPPORTED" "$out/stderr.log")"; then
				error_text="$stderr_error"
			fi
			printf 'unsupported-effort %s\n' "$error_text" > "$out/fault"
			[[ "$child_code" != 0 ]] || child_code=1
			;;
		*) [[ "$child_code" != 0 ]] || child_code=1 ;;
	esac
	echo "$child_code" > "$out/exit-code"
	date +%s > "$out/end-epoch"
	publish_reviewer_exit "$agent" "$out"
	if [[ ! -f "$out/fault" ]] || { [[ "$outcome" == quota ]] && is_worker "$agent"; }; then
		bash "$AGY_CHILD_DIR/model-runs.sh" child "$out"
	fi
	reap_worker_run "$agent" "$cwd" ""
	touch "$out/done"
}

run() {
	local model="" agent="" effort="" cwd="" prompt_file="" out="" resume="" no_queue=""
	while [[ $# -gt 0 ]]; do
		case "$1" in
			--model) model="$2"; shift 2 ;;
			--agent) agent="$2"; shift 2 ;;
			--effort) effort="$2"; shift 2 ;;
			--cwd) cwd="$2"; shift 2 ;;
			--prompt-file) prompt_file="$2"; shift 2 ;;
			--out) out="$2"; shift 2 ;;
			--resume) resume="$2"; shift 2 ;;
			--no-queue) no_queue=1; shift ;;
			*) echo "agy-child run: unknown arg $1" >&2; exit 1 ;;
		esac
	done
	local v
	for v in model agent effort cwd prompt_file out; do
		[[ -n "${!v}" ]] || { echo "agy-child run: --${v//_/-} is required" >&2; exit 1; }
	done
	local full_model
	full_model="$(full_model_for "$model")" || exit 2
	if ! model_efforts gem "$full_model" | grep -qxF "$effort"; then
		echo "agy-child run: --effort for $model must be one of: $(model_efforts gem "$full_model" | paste -sd, -) (got \"$effort\")" >&2
		exit 2
	fi
	[[ -d "$cwd" ]] || { echo "agy-child run: cwd $cwd is not a directory" >&2; exit 1; }
	cwd="$(cd "$cwd" && pwd -P)"
	is_linked_worktree "$cwd" || { echo "agy-child run: cwd $cwd is not a linked worktree; the no-approval run is refused there" >&2; exit 2; }
	if is_worker "$agent" && [[ "$full_model" == claude-* && ( -z "${AGENT_AUTHOR_GUARD_FILE:-}" || ! -f "$cwd/$AGENT_AUTHOR_GUARD_FILE" ) ]]; then
		echo "agy-child run: a Claude model needs AGENT_AUTHOR_GUARD_FILE to name a file in this worktree" >&2
		exit 2
	fi
	[[ -s "$prompt_file" ]] || { echo "agy-child run: prompt file $prompt_file is empty" >&2; exit 1; }
	mkdir -p "$out"
	out="$(cd "$out" && pwd -P)"
	local owner
	owner="$(worker_owner_session)"
	if is_worker "$agent"; then
		acquire_draw_lock
		register_worker_out "$out"
		worker_capacity "$AGY_PROVIDER" "$owner" "$(cat "$out/lane" 2>/dev/null || true)"
		child_dispatch_admission "$out"
		if [[ "$busy" == "$AGY_PROVIDER "* && -n "$no_queue" ]]; then
			echo "$busy"
			return 3
		fi
	fi
	rm -f "$out/admission" "$out/native" "$out/done" "$out/exit-code" "$out/pid" "$out/pid-start" "$out/queue-pid" "$out/fault" "$out/last-message" "$out/result.jsonl"
	rm -f "$out/start-epoch" "$out/end-epoch" "$out/start-rev" "$out/stderr.log"
	printf '%s\n' "$model" > "$out/model"
	printf '%s\n' "$full_model" > "$out/full-model"
	printf '%s\n' "$AGY_PROVIDER" > "$out/provider"
	printf '%s\n' "$agent" > "$out/agent"
	printf '%s\n' "$effort" > "$out/effort"
	if [[ -n "$resume" && -s "$out/prompt-file" ]]; then
		printf '%s\n' "$prompt_file" > "$out/resume-prompt-file"
	else
		printf '%s\n' "$prompt_file" > "$out/prompt-file"
		[[ "$prompt_file" -ef "$out/prompt" ]] || cp "$prompt_file" "$out/prompt"
	fi
	printf '%s\n' "$cwd" > "$out/cwd"
	printf '%s\n' "$owner" > "$out/owner-session"
	jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg action "${resume:+resume}" --arg provider "$AGY_PROVIDER" \
		--arg model "$full_model" --arg agent "$agent" --arg effort "$effort" --arg cwd "$cwd" \
		--arg prompt_file "$prompt_file" --arg resume "$resume" \
		'{ts: $ts, action: ($action | if . == "" then "run" else . end), provider: $provider, model: $model, agent: $agent, effort: $effort, cwd: $cwd, prompt_file: $prompt_file, resume: ($resume | select(. != "") // null)}' \
		>> "$out/dispatch.log" 2>/dev/null || true
	local agent_def="$cwd/.claude/agents/$agent.md" agent_body="" full_prompt_file="$out/full-prompt.md"
	[[ -f "$agent_def" ]] && agent_body="$(awk 'BEGIN{n=0} /^---$/{n++; next} n>=2{print}' "$agent_def")"
	{
		[[ -z "$agent_body" ]] || printf '%s\n\n' "$agent_body"
		cat "$prompt_file"
	} > "$full_prompt_file"
	export CHILD_OUT="$out" CHILD_CWD="$cwd" CHILD_AGENT="$agent" CHILD_EFFORT="$effort" CHILD_FULL_MODEL="$full_model"
	export CHILD_OWNER="$owner" CHILD_FULL_PROMPT_FILE="$full_prompt_file" CHILD_RESUME="$resume"
	publish_child "${BASH_SOURCE[0]}" "$AGY_PROVIDER"
}

wait_done() {
	local out="${1:-}" max_wait started="$SECONDS"
	if ! max_wait=$(parse_child_wait_limit "$@") || [[ -z "$out" ]]; then
		echo 'usage: agy-child.sh wait <dir> [--max-wait seconds]' >&2
		return 2
	fi
	while [[ ! -f "$out/done" ]]; do
		if [[ -f "$out/queue-pid" ]]; then
			reap_dead_queued_child "$out"
		elif ! process_matches "$out" && [[ ! -f "$out/done" ]]; then
			echo 137 > "$out/exit-code"
			touch "$out/done"
		fi
		[[ -f "$out/done" ]] || wait_for_next_poll_or_exit "$max_wait" "$started" "timeout: agy-child $out after $max_wait seconds"
	done
	[[ ! -f "$out/admission" ]] || cat "$out/admission" >&2
	echo "agy-child: done exit=$(cat "$out/exit-code" 2> /dev/null || echo '?') out=$out"
}

stop() {
	local out="$1" pid
	if stop_queued_child "$out"; then
		echo "agy-child: stopped queued run out=$out"
		return
	fi
	[[ -f "$out/pid" ]] || { echo "agy-child stop: $out/pid not found" >&2; exit 1; }
	if [[ -f "$out/done" ]]; then
		echo "agy-child: $out already done, nothing to stop"
		return 0
	fi
	pid="$(cat "$out/pid")"
	stop_child_tree "$pid"
	echo 143 > "$out/exit-code"
	date +%s > "$out/end-epoch"
	[[ -f "$out/fault" ]] || bash "$AGY_CHILD_DIR/model-runs.sh" child "$out"
	[[ ! -f "$out/agent" || ! -f "$out/cwd" ]] || reap_worker_run "$(cat "$out/agent")" "$(cat "$out/cwd")" ""
	touch "$out/done"
	echo "agy-child: stopped pid=$pid (tree) out=$out"
}

result() {
	local out="$1" code envelope
	[[ -f "$out/done" ]] || { echo "agy-child result: $out not finished" >&2; exit 1; }
	code=$(cat "$out/exit-code" 2> /dev/null || echo 1)
	envelope="$(jq -ce 'select(type == "object")' "$out/result.jsonl" 2> /dev/null)" || envelope=null
	local duration_ms=null
	[[ ! -f "$out/start-epoch" || ! -f "$out/end-epoch" ]] || duration_ms=$(( ($(cat "$out/end-epoch") - $(cat "$out/start-epoch")) * 1000 ))
	jq -c --argjson exit "$code" --arg model "$(cat "$out/full-model")" --argjson duration_ms "$duration_ms" \
		--arg fault "$(cat "$out/fault" 2> /dev/null || true)" --arg stderr "$out/stderr.log" '
		(if . == null then {error: "non-JSON output — read \($stderr)"} else {} end) +
		{exit: $exit, model: $model, session_id: (.conversation_id // null),
			is_error: (($exit != 0) or (.status != "SUCCESS")), subtype: ($fault | select(. != "") // null),
			api_error_status: (if .status == "SUCCESS" then null else .status end),
			num_turns: .num_turns, duration_ms: $duration_ms,
			input_tokens: .usage.input_tokens, cache_read: .usage.cache_read_tokens, output_tokens: .usage.output_tokens,
			thinking_tokens: .usage.thinking_tokens, nominal_cost_usd: null,
			result: ((.response | select(. != "")) // null)}' <<< "$envelope"
}

probe() {
	local model="" full_model scratch reply
	[[ "${1:-}" != "--model" ]] || model="${2:-}"
	full_model="$(full_model_for "$model")" || exit 2
	agy_cli_ready || exit 1
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/agy-probe.XXXXXX")"
	reply="$(cd "$scratch" && env -u GEMINI_API_KEY -u GOOGLE_API_KEY agy --model "$full_model-low" --output-format json \
		-p "Reply with exactly the word ok" < /dev/null 2> /dev/null | jq -r 'select(.status == "SUCCESS") | .response' 2> /dev/null || true)"
	rmdir "$scratch" 2> /dev/null || true
	if [[ "$(tr -d '[:space:]' <<< "$reply")" == "ok" ]]; then
		echo "agy-child probe: ok ($model)"
		return 0
	fi
	echo "agy-child probe: unexpected reply from $model" >&2
	return 1
}

case "${1:-}" in
	run) shift; run "$@" ;;
	_child) child_main ;;
	_queued) queued_child_main "${BASH_SOURCE[0]}" "$AGY_PROVIDER" ;;
	wait) shift; wait_done "$@" ;;
	result) result "$2" ;;
	stop) stop "$2" ;;
	probe) shift; probe "$@" ;;
	available) agy_cli_ready > /dev/null 2>&1 ;;
	count-live) acquire_draw_lock; count_workers; echo "$antigravity_live" ;;
	*)
		echo "Usage: agy-child.sh <run|wait|result|stop|probe|available|count-live> [arguments]"
		echo "  run --model <name> --agent <agent> --effort <effort> --cwd <worktree> --prompt-file <contract> --out <dir> [--resume <session-id>] [--no-queue]"
		exit 2 ;;
esac
