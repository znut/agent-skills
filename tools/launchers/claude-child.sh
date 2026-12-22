#!/usr/bin/env bash

set -euo pipefail

CLAUDE_CHILD_SCRIPT_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
readonly CLAUDE_CHILD_SCRIPT_DIR
# shellcheck source=../worker-draw/state-dir.sh
source "$CLAUDE_CHILD_SCRIPT_DIR/../worker-draw/state-dir.sh"
source "$CLAUDE_CHILD_SCRIPT_DIR/../worker-draw/worker-caps.sh"
source "$CLAUDE_CHILD_SCRIPT_DIR/reap-worktree.sh"
source "$CLAUDE_CHILD_SCRIPT_DIR/../review/lib/publish-verdict.sh"

readonly CLAUDE_ALLOWED_TOOLS="Bash(bun run *),Bash(bun test *),Bash(bun install *),Bash(bunx *),Bash(git *),Bash(bgh *),Bash(gh *),Bash(jq *),Bash(curl *),Bash(bash scripts/*),Bash(scripts/*),Bash(./scripts/*),Bash(review-focuses *),Bash(spawn-reviewer *),Read,Edit,Write,Glob,Grep,Agent"

allowed_tools() {
	printf '%s%s\n' "$CLAUDE_ALLOWED_TOOLS" "${AGENT_CLAUDE_ALLOWED_TOOLS_EXTRA:+,$AGENT_CLAUDE_ALLOWED_TOOLS_EXTRA}"
}

child_main() {
	local out="$CHILD_OUT" cwd="$CHILD_CWD" agent="$CHILD_AGENT" model="$CHILD_MODEL" effort="$CHILD_EFFORT"
	local prompt_file="$CHILD_PROMPT_FILE" owner="$CHILD_OWNER" child_code
	local resume_args=() claude_args=()
	[[ -n "$CHILD_RESUME" ]] && resume_args=(--resume "$CHILD_RESUME")
	local full_model
	full_model="$(source "$CLAUDE_CHILD_SCRIPT_DIR/../worker-draw/models.sh" && model_id ant "$model" 2>/dev/null)" || full_model="$model"
	claude_args=(--model "$full_model" --effort "$effort" --permission-mode acceptEdits --output-format json
		${resume_args[@]+"${resume_args[@]}"} --allowedTools "$(allowed_tools)")
	set +e
	cd "$cwd" || { echo 1 > "$out/exit-code"; touch "$out/done"; exit 1; }
	if [[ -f ".claude/agents/$agent.md" || -f "$HOME/.claude/agents/$agent.md" ]]; then
		claude_args+=(--agent "$agent")
	fi
	if is_worker "$agent"; then record_worker_start "$out" "$cwd"; fi
	date +%s > "$out/start-epoch"
	local unset_env=(-u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY
		-u ANTHROPIC_MODEL -u ANTHROPIC_DEFAULT_OPUS_MODEL -u ANTHROPIC_DEFAULT_SONNET_MODEL
		-u ANTHROPIC_DEFAULT_HAIKU_MODEL -u CLAUDE_CODE_SUBAGENT_MODEL -u CLAUDE_CODE_AUTO_COMPACT_WINDOW)
	if [[ -n "${CLAUDE_CONFIG_DIR:-}" ]] && ! env "${unset_env[@]}" claude auth status --json 2>/dev/null | jq -e '.loggedIn == true' >/dev/null; then
		echo "claude-child: CLAUDE_CONFIG_DIR has no login; using the default profile" >&2
		unset_env+=(-u CLAUDE_CONFIG_DIR)
	fi
	env "${unset_env[@]}" AGENT_OWNER_SESSION="$owner" \
		nohup claude -p "${claude_args[@]}" \
		< "$prompt_file" > "$out/result.json" 2> "$out/stderr.log"
	child_code=$?
	echo "$child_code" > "$out/exit-code"
	date +%s > "$out/end-epoch"
	publish_reviewer_exit "$agent" "$out"
	bash "$CLAUDE_CHILD_SCRIPT_DIR/model-runs.sh" child "$out"
	reap_worker_run "$agent" "$cwd" ""
	touch "$out/done"
}

run() {
	local model="" agent="" effort="" cwd="" prompt_file="" out="" resume=""
	while [[ $# -gt 0 ]]; do
		case "$1" in
			--model) model="$2"; shift 2 ;;
			--agent) agent="$2"; shift 2 ;;
			--effort) effort="$2"; shift 2 ;;
			--cwd) cwd="$2"; shift 2 ;;
			--prompt-file) prompt_file="$2"; shift 2 ;;
			--out) out="$2"; shift 2 ;;
			--resume) resume="$2"; shift 2 ;;
			*) echo "claude-child run: unknown arg $1" >&2; exit 1 ;;
		esac
	done
	local v
	for v in model agent effort cwd prompt_file out; do
		[[ -n "${!v}" ]] || { echo "claude-child run: --${v//_/-} is required" >&2; exit 1; }
	done
	[[ -d "$cwd" ]] || { echo "claude-child run: cwd $cwd is not a directory" >&2; exit 1; }
	cwd="$(cd "$cwd" && pwd -P)"
	[[ -s "$prompt_file" ]] || { echo "claude-child run: prompt file $prompt_file is empty" >&2; exit 1; }
	mkdir -p "$out"
	out="$(cd "$out" && pwd -P)"
	local owner
	owner="$(worker_owner_session)"
	if is_worker "$agent"; then
		acquire_draw_lock
		register_worker_out "$out"
		worker_capacity claude "$owner" "$(cat "$out/lane" 2>/dev/null || true)"
		child_dispatch_admission "$out"
	fi
	rm -f "$out/admission" "$out/native" "$out/done" "$out/exit-code" "$out/pid" "$out/pid-start" "$out/queue-pid"
	rm -f "$out/start-epoch" "$out/end-epoch" "$out/start-ms" "$out/start-rev" "$out/result.json" "$out/stderr.log"
	printf '%s\n' "$model" > "$out/model"
	printf '%s\n' claude > "$out/provider"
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
	jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg action "${resume:+resume}" --arg provider claude \
		--arg model "$model" --arg agent "$agent" --arg effort "$effort" --arg cwd "$cwd" \
		--arg prompt_file "$prompt_file" --arg resume "$resume" \
		'{ts: $ts, action: ($action | if . == "" then "run" else . end), provider: $provider, model: $model, agent: $agent, effort: $effort, cwd: $cwd, prompt_file: $prompt_file, resume: ($resume | select(. != "") // null)}' \
		>> "$out/dispatch.log" 2>/dev/null || true
	export CHILD_OUT="$out" CHILD_CWD="$cwd" CHILD_AGENT="$agent" CHILD_MODEL="$model" CHILD_EFFORT="$effort"
	export CHILD_PROMPT_FILE="$prompt_file" CHILD_OWNER="$owner" CHILD_RESUME="$resume"
	publish_child "${BASH_SOURCE[0]}" claude
}

wait_done() {
	local out="$1"
	while [[ ! -f "$out/done" ]]; do
		reap_dead_queued_child "$out"
		[[ -f "$out/done" ]] || sleep 20
	done
	[[ ! -f "$out/admission" ]] || cat "$out/admission" >&2
	echo "claude-child: done exit=$(cat "$out/exit-code" 2>/dev/null || echo '?') out=$out"
}

stop() {
	local out="$1"
	if stop_queued_child "$out"; then
		echo "claude-child: stopped queued run out=$out"
		return
	fi
	[[ -f "$out/pid" ]] || { echo "claude-child stop: $out/pid not found" >&2; exit 1; }
	if [[ -f "$out/done" ]]; then
		echo "claude-child: $out already done, nothing to stop"
		return 0
	fi
	local pid
	pid="$(cat "$out/pid")"
	stop_child_tree "$pid"
	bash "$CLAUDE_CHILD_SCRIPT_DIR/model-runs.sh" child "$out"
	[[ ! -f "$out/agent" || ! -f "$out/cwd" ]] || reap_worker_run "$(<"$out/agent")" "$(<"$out/cwd")" ""
	touch "$out/done"
	echo "claude-child: stopped pid=$pid (tree) out=$out"
}

result() {
	local out="$1"
	[[ -f "$out/done" ]] || { echo "claude-child result: $out not finished" >&2; exit 1; }
	local code
	code=$(cat "$out/exit-code")
	if ! jq -e . "$out/result.json" > /dev/null 2>&1; then
		echo "{\"exit\":$code,\"error\":\"non-JSON result — read $out/stderr.log\"}"
		exit 0
	fi
	jq -c --argjson exit "$code" --arg model "$(cat "$out/model")" '
		(.modelUsage // {} | [.[]]) as $mu
		| {
			exit: $exit, model: $model, session_id, is_error, subtype, api_error_status,
			num_turns, duration_ms,
			input_tokens: (.usage.input_tokens // ($mu | map(.inputTokens // 0) | add // 0)),
			cache_read: (.usage.cache_read_input_tokens // ($mu | map(.cacheReadInputTokens // 0) | add // 0)),
			output_tokens: (.usage.output_tokens // ($mu | map(.outputTokens // 0) | add // 0)),
			thinking_tokens: (.usage.output_tokens_details.thinking_tokens // 0),
			nominal_cost_usd: (.total_cost_usd // ($mu | map(.costUSD // 0) | add // 0)),
			result
		}' "$out/result.json"
}

case "${1:-}" in
	run) shift; run "$@" ;;
	_child) child_main ;;
	_queued) queued_child_main "${BASH_SOURCE[0]}" claude ;;
	wait) wait_done "$2" ;;
	result) result "$2" ;;
	stop) stop "$2" ;;
	*)
		cat >&2 <<'USAGE'
Usage:
  bash claude-child.sh run --model <name> --agent <agent> --effort <effort>
    --cwd <worktree> --prompt-file <contract.md> --out <dir> [--resume <session-id>]
  bash claude-child.sh wait <out-dir>
  bash claude-child.sh result <out-dir>
  bash claude-child.sh stop <out-dir>

run returns after starting the child. wait blocks until the child publishes done.
USAGE
		exit 1
		;;
esac
