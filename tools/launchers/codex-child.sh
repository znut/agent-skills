#!/usr/bin/env bash

set -euo pipefail

CODEX_CHILD_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
readonly CODEX_CHILD_DIR
DRAW_DIR="$CODEX_CHILD_DIR/../worker-draw"

# shellcheck source=../worker-draw/state-dir.sh
source "$DRAW_DIR/state-dir.sh"
source "$DRAW_DIR/models.sh"
source "$DRAW_DIR/worker-caps.sh"
source "$CODEX_CHILD_DIR/reap-worktree.sh"
source "$CODEX_CHILD_DIR/../review/lib/publish-verdict.sh"
source "$CODEX_CHILD_DIR/watch-wait.sh"

codex_cli_ready() {
	command -v codex > /dev/null 2>&1 || { echo "codex-child: codex CLI not found on PATH" >&2; return 1; }
	codex login status > /dev/null 2>&1 || { echo "codex-child: codex CLI is not logged in" >&2; return 1; }
}

full_model_for() {
	model_id oai "$1" 2>/dev/null \
		|| { echo "codex-child: --model must be one of: $(model_names oai | paste -sd, -) (got \"$1\")" >&2; return 2; }
}

no_mcp_args() {
	local names name
	names="$(codex --disable plugins mcp list --json < /dev/null | jq -r '.[].name')" || return 1
	printf '%s\n' --disable plugins --disable apps
	while read -r name; do
		[[ -z "$name" ]] && continue
		[[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "codex-child: cannot disable MCP server \"$name\"" >&2; return 1; }
		printf '%s\n' -c "mcp_servers.$name.enabled=false"
	done <<< "$names"
}

child_main() {
	local out="$CHILD_OUT" cwd="$CHILD_CWD" agent="$CHILD_AGENT" effort="$CHILD_EFFORT" full_model="$CHILD_FULL_MODEL"
	local owner="$CHILD_OWNER" full_prompt_file="$CHILD_FULL_PROMPT_FILE" child_code
	local resume_args=() isolation_args=() mcp_off
	[[ -n "$CHILD_RESUME" ]] && resume_args=(resume "$CHILD_RESUME")
	set +e
	cd "$cwd" || { echo 1 > "$out/exit-code"; touch "$out/done"; exit 1; }
	if ! codex_cli_ready 2> "$out/stderr.log"; then
		echo 1 > "$out/exit-code"
		touch "$out/done"
		exit 1
	fi
	if ! mcp_off="$(no_mcp_args 2>> "$out/stderr.log")"; then
		echo 1 > "$out/exit-code"
		touch "$out/done"
		exit 1
	fi
	mapfile -t isolation_args <<< "$mcp_off"
	isolation_args+=(--dangerously-bypass-approvals-and-sandbox)
	if is_worker "$agent"; then record_worker_start "$out" "$cwd"; fi
	date +%s > "$out/start-epoch"
	if [[ "${#resume_args[@]}" -eq 0 ]]; then
		AGENT_OWNER_SESSION="$owner" nohup codex exec \
			-m "$full_model" -C "$cwd" --skip-git-repo-check "${isolation_args[@]}" \
			-c "model_reasoning_effort=$effort" --json -o "$out/last-message" - \
			< "$full_prompt_file" > "$out/result.jsonl" 2> "$out/stderr.log"
	else
		AGENT_OWNER_SESSION="$owner" nohup codex exec "${resume_args[@]}" \
			-m "$full_model" --skip-git-repo-check "${isolation_args[@]}" \
			-c "model_reasoning_effort=$effort" --json -o "$out/last-message" - \
			< "$full_prompt_file" > "$out/result.jsonl" 2> "$out/stderr.log"
	fi
	child_code=$?
	echo "$child_code" > "$out/exit-code"
	date +%s > "$out/end-epoch"
	publish_reviewer_exit "$agent" "$out"
	bash "$CODEX_CHILD_DIR/model-runs.sh" child "$out"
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
			*) echo "codex-child run: unknown arg $1" >&2; exit 1 ;;
		esac
	done
	local v
	for v in model agent effort cwd prompt_file out; do
		[[ -n "${!v}" ]] || { echo "codex-child run: --${v//_/-} is required" >&2; exit 1; }
	done
	local full_model
	full_model="$(full_model_for "$model")" || exit 2
	case "$effort" in
		low | medium | high | xhigh) ;;
		*) echo "codex-child run: --effort must be low, medium, high or xhigh (got \"$effort\")" >&2; exit 2 ;;
	esac
	[[ -d "$cwd" ]] || { echo "codex-child run: cwd $cwd is not a directory" >&2; exit 1; }
	cwd="$(cd "$cwd" && pwd -P)"
	[[ -s "$prompt_file" ]] || { echo "codex-child run: prompt file $prompt_file is empty" >&2; exit 1; }
	if [[ -n "$resume" ]]; then
		codex exec resume --help > /dev/null 2>&1 \
			|| { echo "codex-child run: this codex CLI has no 'exec resume' subcommand — --resume is a usage error" >&2; exit 2; }
	fi
	mkdir -p "$out"
	out="$(cd "$out" && pwd -P)"
	local owner
	owner="$(worker_owner_session)"
	if is_worker "$agent"; then
		acquire_draw_lock
		register_worker_out "$out"
		worker_capacity codex "$owner" "$(cat "$out/lane" 2>/dev/null || true)"
		child_dispatch_admission "$out"
		if [[ "$busy" == codex* && -n "$no_queue" ]]; then
			echo "$busy"
			return 3
		fi
	fi
	rm -f "$out/admission" "$out/native" "$out/done" "$out/exit-code" "$out/pid" "$out/pid-start" "$out/queue-pid"
	rm -f "$out/start-epoch" "$out/end-epoch" "$out/start-rev"
	printf '%s\n' "$model" > "$out/model"
	printf '%s\n' "$full_model" > "$out/full-model"
	printf 'openai\n' > "$out/provider"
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
	jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg action "${resume:+resume}" --arg provider openai \
		--arg model "$full_model" --arg agent "$agent" --arg effort "$effort" --arg cwd "$cwd" \
		--arg prompt_file "$prompt_file" --arg resume "$resume" \
		'{ts: $ts, action: ($action | if . == "" then "run" else . end), provider: $provider, model: $model, agent: $agent, effort: $effort, cwd: $cwd, prompt_file: $prompt_file, resume: ($resume | select(. != "") // null)}' \
		>> "$out/dispatch.log" 2>/dev/null || true
	local agent_def="$cwd/.claude/agents/$agent.md" agent_body="" full_prompt_file="$out/full-prompt.md"
	[[ -f "$agent_def" ]] && agent_body="$(awk 'BEGIN{n=0} /^---$/{n++; next} n>=2{print}' "$agent_def")"
	if [[ -n "$agent_body" ]]; then
		{ printf '%s\n\n' "$agent_body"; cat "$prompt_file"; } > "$full_prompt_file"
	else
		cat "$prompt_file" > "$full_prompt_file"
	fi
	export CHILD_OUT="$out" CHILD_CWD="$cwd" CHILD_AGENT="$agent" CHILD_EFFORT="$effort" CHILD_FULL_MODEL="$full_model"
	export CHILD_OWNER="$owner" CHILD_FULL_PROMPT_FILE="$full_prompt_file" CHILD_RESUME="$resume"
	publish_child "${BASH_SOURCE[0]}" codex
}

wait_done() {
	local out="${1:-}" max_wait started="$SECONDS"
	if ! max_wait=$(parse_child_wait_limit "$@") || [[ -z "$out" ]]; then
		echo 'usage: codex-child.sh wait <dir> [--max-wait seconds]' >&2
		return 2
	fi
	while [[ ! -f "$out/done" ]]; do
		reap_dead_queued_child "$out"
		[[ -f "$out/done" ]] || wait_for_next_poll_or_exit "$max_wait" "$started" "timeout: codex-child $out after $max_wait seconds"
	done
	[[ ! -f "$out/admission" ]] || cat "$out/admission" >&2
	echo "codex-child: done exit=$(cat "$out/exit-code" 2>/dev/null || echo '?') out=$out"
}

stop() {
	local out="$1"
	if stop_queued_child "$out"; then
		echo "codex-child: stopped queued run out=$out"
		return
	fi
	[[ -f "$out/pid" ]] || { echo "codex-child stop: $out/pid not found" >&2; exit 1; }
	if [[ -f "$out/done" ]]; then
		echo "codex-child: $out already done, nothing to stop"
		return 0
	fi
	local pid
	pid="$(cat "$out/pid")"
	stop_child_tree "$pid"
	bash "$CODEX_CHILD_DIR/model-runs.sh" child "$out"
	if [[ -f "$out/agent" && -f "$out/cwd" ]]; then
		reap_worker_run "$(cat "$out/agent")" "$(cat "$out/cwd")" ""
	fi
	touch "$out/done"
	echo "codex-child: stopped pid=$pid (tree) out=$out"
}

result() {
	local out="$1"
	[[ -f "$out/done" ]] || { echo "codex-child result: $out not finished" >&2; exit 1; }
	local code
	code=$(cat "$out/exit-code" 2>/dev/null || echo 1)
	if ! jq -e -s '.' "$out/result.jsonl" > /dev/null 2>&1; then
		echo "{\"exit\":$code,\"error\":\"non-JSON event stream — read $out/stderr.log\"}"
		exit 0
	fi
	local duration_ms=null
	if [[ -f "$out/start-epoch" && -f "$out/end-epoch" ]]; then
		duration_ms=$(( ($(cat "$out/end-epoch") - $(cat "$out/start-epoch")) * 1000 ))
	fi
	local last_message_file="$out/last-message"
	[[ -f "$last_message_file" ]] || last_message_file=/dev/null
	jq -c -s --argjson exit "$code" --arg model "$(cat "$out/full-model")" --argjson duration_ms "$duration_ms" \
		--rawfile last_message "$last_message_file" '
		(map(select(.type == "turn.completed") | .usage // {})) as $usages
		| (map(select(.type == "turn.failed" or .type == "thread.error")) | length > 0) as $failed
		| {
			exit: $exit, model: $model,
			session_id: (map(select(.type == "thread.started")) | .[0].thread_id // null),
			is_error: (($exit != 0) or $failed),
			subtype: null,
			api_error_status: (map(select(.type == "turn.failed")) | .[0].error.code // null),
			num_turns: (map(select(.type == "turn.completed")) | length),
			duration_ms: $duration_ms,
			input_tokens: ($usages | map(.input_tokens // 0) | add // null),
			cache_read: ($usages | map(.cached_input_tokens // 0) | add // null),
			output_tokens: ($usages | map(.output_tokens // 0) | add // null),
			thinking_tokens: ($usages | map(.reasoning_output_tokens // 0) | add // null),
			nominal_cost_usd: null,
			result: ($last_message | if length > 0 then . else null end)
		}' "$out/result.jsonl"
}

probe() {
	local model=""
	[[ "${1:-}" == "--model" ]] && model="${2:-}"
	local full_model
	full_model="$(full_model_for "$model")" || exit 2
	codex_cli_ready || exit 1
	local tmp
	tmp="$(mktemp "${TMPDIR:-/tmp}/codex-probe.XXXXXX")"
	if codex exec -m "$full_model" --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json \
		-o "$tmp" "Reply with exactly the word ok" < /dev/null > "$tmp.jsonl" 2> "$tmp.stderr"; then
		if [[ "$(tr -d '[:space:]' < "$tmp")" == "ok" ]]; then
			echo "codex-child probe: ok ($model)"
			rm -f "$tmp" "$tmp.jsonl" "$tmp.stderr"
			return 0
		fi
	fi
	echo "codex-child probe: unexpected reply from $model" >&2
	cat "$tmp.stderr" >&2 2>/dev/null
	rm -f "$tmp" "$tmp.jsonl" "$tmp.stderr"
	return 1
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
case "${1:-}" in
	run) shift; run "$@" ;;
	_child) child_main ;;
	_queued) queued_child_main "${BASH_SOURCE[0]}" codex ;;
	wait) shift; wait_done "$@" ;;
	result) result "$2" ;;
	stop) stop "$2" ;;
	probe) shift; probe "$@" ;;
	available) codex_cli_ready > /dev/null 2>&1 ;;
	count-live) acquire_draw_lock; count_workers; echo "$codex_live" ;;
	*)
		echo "Usage: codex-child.sh <run|wait|result|stop|probe|available|count-live> [arguments]"
		echo "  run --model <name> --agent <agent> --effort <effort> --cwd <worktree> --prompt-file <contract> --out <dir> [--resume <session-id>] [--no-queue]"
		exit 2 ;;
esac
