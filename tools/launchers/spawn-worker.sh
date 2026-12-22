#!/usr/bin/env bash

set -euo pipefail

if [[ ${1:-} == --help ]]; then
	printf 'usage: %s --task <name> --class <docs|tooling|ui|backend|schema> --size <s|m|l|xl> --prompt-file <contract> [--lane <lane>] [--after <task>] [--agent <worker-type>] [--gpt <model> | --dry-run] [--continues <branch> --reason <block|quota>]\n' "$0"
	printf '       %s --mark-unavailable <native|gpt|agy> [--until <epoch>]\n' "$0"
	printf '  --after waits for that task’s PR to merge or close (from gh-status snapshots).\n'
	printf '  --dry-run prints the model draw and worker caps.\n'
	exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
readonly SCRIPT_DIR
readonly CODEX_CHILD="$SCRIPT_DIR/codex-child.sh"
readonly AGY_CHILD="$SCRIPT_DIR/agy-child.sh"
readonly CLAUDE_CHILD="$SCRIPT_DIR/claude-child.sh"
draw_dir="$SCRIPT_DIR/../worker-draw"
die() { echo "error: $1" >&2; exit 1; }

[[ -d "$draw_dir" ]] || die "missing $draw_dir"
source "$draw_dir/state-dir.sh"
source "$draw_dir/provider-gate.sh"
source "$draw_dir/worker-caps.sh"

agent="" lane="" task="" task_class="" task_size="" prompt_file="" gpt="" mark="" mark_until="" continues="" reason="" dry_run="" after=""
while [[ $# -gt 0 ]]; do
	case "$1" in
		--after) [[ $# -ge 2 && "$2" =~ ^[a-z0-9-]+$ ]] || die "--after needs a task name"; after="$2"; shift 2 ;;
		--agent) agent="$2"; shift 2 ;;
		--lane) lane="$2"; shift 2 ;;
		--task) [[ $# -ge 2 ]] || die "--task needs a name"; task="$2"; shift 2 ;;
		--class) [[ $# -ge 2 ]] || die "--class needs a value"; task_class="$2"; shift 2 ;;
		--size) [[ $# -ge 2 ]] || die "--size needs s, m, l or xl"; task_size="$2"; shift 2 ;;
		--dry-run) dry_run=1; shift ;;
		--prompt-file) prompt_file="$2"; shift 2 ;;
		--gpt) gpt="$2"; shift 2 ;;
		--continues) [[ $# -ge 2 ]] || die "--continues needs a branch"; continues="$2"; shift 2 ;;
		--reason) [[ $# -ge 2 ]] || die "--reason needs block or quota"; reason="$2"; shift 2 ;;
		--mark-unavailable) [[ $# -ge 2 ]] || die "--mark-unavailable needs a provider"; mark="$2"; shift 2 ;;
		--until) [[ $# -ge 2 ]] || die "--until needs an epoch"; mark_until="$2"; shift 2 ;;
		*) die "unknown arg \"$1\"" ;;
	esac
done


if [[ -n "$mark" ]]; then
	provider_valid "$mark" || die "--mark-unavailable takes native, gpt or agy"
	provider_mark_unavailable "$mark" ${mark_until:+"$mark_until"} || die "--until must be an epoch in seconds"
	back_at="$(provider_back_at "$mark")"
	if [[ -n "$back_at" ]]; then echo "$mark unavailable until $(provider_time "$back_at")"; else echo "$mark stamp cleared"; fi
	exit 0
fi

case "$agent" in
	"" | worker-low | worker-medium | worker-high | worker-xhigh) ;;
	*) die "--agent must be worker-low|worker-medium|worker-high|worker-xhigh" ;;
esac
[[ -z "$lane" || "$lane" =~ ^[a-z0-9-]+$ ]] || die "--lane must match [a-z0-9-]+"
[[ -n "$task" ]] || die "--task is required"
[[ "$task" =~ ^[a-z0-9-]+$ ]] || die "--task must match [a-z0-9-]+"
case "$task_class" in docs | tooling | ui | backend | schema) ;; *) die "--class must be docs, tooling, ui, backend or schema" ;; esac
case "$task_size" in s | m | l | xl) ;; *) die "--size must be s, m, l or xl" ;; esac
[[ -n "$prompt_file" ]] || die "--prompt-file is required"
[[ -s "$prompt_file" ]] || die "--prompt-file \"$prompt_file\" not found or empty"
prompt_file="$(cd "$(dirname "$prompt_file")" && pwd -P)/$(basename "$prompt_file")"
[[ -n "$AGENT_WORKTREES_DIR" ]] || die "worktrees dir unresolved (run inside a git checkout)"
[[ "$AGENT_WORKTREES_DIR" == /* ]] || die "AGENT_WORKTREES_DIR must be absolute"
worktree="${AGENT_WORKTREES_DIR%/}/$task"
[[ "$after" != "$task" ]] || die "--after cannot name this task"

contract_has_worktree() {
	local line before="(^|[[:space:]\"'\`<(])" after="($|[[:space:]\"'\`>)]|[.,;:]($|[[:space:]]))"
	while IFS= read -r line || [[ -n "$line" ]]; do
		if [[ "$line" =~ $before"$worktree"$after ]]; then
			return 0
		fi
	done < "$prompt_file"
	return 1
}

contract_has_worktree || die "WORKTREE_PATH_REQUIRED: contract must contain $worktree"$'\n'"Work on <#N | spec link or path>, lane L. Worktree <abs path>, detached at <origin/default> <sha>; branch <b>. Follow AGENTS.md."

ticket="$(sed -nE 's/^Work on #?([^[:space:],;]+).*/\1/p' "$prompt_file" | head -n1)"
contract_branch() {
	sed -nE 's/.*; branch ([A-Za-z0-9._/-]+)([[:space:],;.)].*|$)/\1/p' "$1" | sed -n '1{s/[.,;:)]*$//;p;}'
}
branch="$(contract_branch "$prompt_file")"
branch="${branch:-$continues}"
[[ -n "$branch" ]] || die "CONTRACT_BRANCH_REQUIRED: could not parse '; branch <name>' from $prompt_file (include '; branch <name>' or pass --continues <branch>)"
if [[ -n "$gpt" ]]; then
	model_id oai "$gpt" > /dev/null 2>&1 || die "--gpt must be one of: $(model_names oai | paste -sd, -)"
	[[ -n "$agent" ]] || die "--gpt needs --agent for its effort"
fi

[[ -z "$dry_run" || -z "$gpt" ]] || die "--dry-run prints a draw (no --gpt)"
override=""
[[ -z "$agent" ]] || override+="agent=$agent "
[[ -z "$gpt" ]] || override+="gpt=$gpt "
override="${override% }"

[[ -z "$continues" && -z "$reason" ]] || [[ -n "$continues" && -n "$reason" ]] || die "--continues and --reason go together"
case "$reason" in
	"" | block | quota) ;;
	*) die "--reason must be block or quota" ;;
esac
[[ -z "$continues" || "$continues" =~ ^[A-Za-z0-9._/-]+$ ]] || die "--continues must be a branch name"

# The PM's own state, when boot-report ran for this session in another repo.
dispatch_role_state() {
	local file
	for file in "/tmp/cc-session-states/${CLAUDE_CODE_SESSION_ID:-}" "/tmp/codex-session-states/${CODEX_THREAD_ID:-}" "/tmp/pi-session-states/${PI_SESSION_ID:-}"; do
		case "$file" in */|*..*) continue ;; esac
		[[ -s "$file" ]] && { cat "$file"; return; }
	done
	printf '%s' "$AGENT_STATE_DIR"
}

dispatch_role() {
	local harness session role
	for harness in cc codex pi; do
		case "$harness" in
			cc) session=${CLAUDE_CODE_SESSION_ID:-} ;;
			codex) session=${CODEX_THREAD_ID:-} ;;
			pi) session=${PI_SESSION_ID:-} ;;
		esac
		case "$session" in ""|*/*|*..*) continue ;; esac
		role=$(cat "/tmp/$harness-session-roles/$session" 2>/dev/null) || continue
		if [[ "$role" =~ ^pm-[a-z0-9]+-[a-z0-9]+$ ]]; then
			printf '%s\n' "$role"
			return
		fi
	done
}

record_dependencies() {
	local record other_ticket other_branch other_time record_prompt record_cwd found=""
	dependencies=""
	for record in "$RUN_RECORD_DIR"/*; do
		[[ -d "$record" && "$record" != "$out" ]] || continue
		other_ticket="$(cat "$record/ticket" 2>/dev/null || true)"
		if [[ "${record##*/}" != "$after" ]]; then
			[[ -n "$ticket" && "$ticket" == "$other_ticket" && ! -f "$record/done" ]] || continue
			native_live "$record" || process_matches "$record" || continue
		fi
		if [[ -s "$record/dispatch-ms" ]]; then
			[[ "$(cat "$record/dispatch-state")" == "$AGENT_STATE_DIR" ]] || continue
			other_branch="$(cat "$record/dispatch-branch")"
			other_time="$(cat "$record/dispatch-ms")"
		else
			# Older spawn-worker records have the contract and start time.
			record_cwd="$(cat "$record/cwd" 2>/dev/null || true)"
			if [[ -z "$record_cwd" && -f "$record/native" ]]; then
				record_cwd="$(jq -r '.worktree // empty' "$record/native" 2>/dev/null || true)"
			fi
			[[ "$record_cwd" == "${AGENT_WORKTREES_DIR%/}/${record##*/}" ]] || continue
			record_prompt="$record/prompt"
			[[ -f "$record_prompt" ]] || record_prompt="$(cat "$record/prompt-file" 2>/dev/null || true)"
			other_branch=""
			[[ ! -f "$record_prompt" ]] || other_branch="$(contract_branch "$record_prompt")"
			other_time="$(cat "$record/start-ms" 2>/dev/null || true)"
			if [[ -z "$other_time" ]]; then
				other_time="$(cat "$record/start-epoch" 2>/dev/null || true)"
				[[ -z "$other_time" ]] && other_time=0 || other_time="${other_time}000"
			fi
		fi
		[[ "$other_branch" =~ ^[A-Za-z0-9._/-]+$ ]] || die "task '${record##*/}' has no branch in its contract"
		[[ "$other_time" =~ ^[0-9]+$ ]] || die "task '${record##*/}' has an invalid dispatch time"
		dependencies+="${record##*/} $other_branch $other_time"$'\n'
		[[ "${record##*/}" != "$after" ]] || found=1
	done
	[[ -z "$after" || -n "$found" ]] || die "--after task '$after' has no dispatch record in this project"
}

fail_dispatch() {
	acquire_draw_lock
	if [[ -f "$out/queue-pid" && "$(cat "$out/queue-pid")" == "$$" && ! -f "$out/done" ]]; then
		printf '%s\n' "$1" > "$out/exit-code"
		touch "$out/done"
	fi
	release_draw_lock
}

flip_ready_pr_to_draft() {
	[[ "$reason" == block && -n "$continues" && -d "${AGENT_GH_STATUS_DIR:-}/status" ]] || return 0
	local pr
	pr="$(jq -rs --arg branch "$continues" '[.[] | select(.state == "OPEN" and .branch == $branch and (.isDraft | not)) | .number][0] // empty' \
		"$AGENT_GH_STATUS_DIR"/status/pr-*.json 2>/dev/null || true)"
	[[ -n "$pr" ]] || return 0
	if gh pr ready "$pr" --undo >/dev/null 2>&1; then
		echo "flipped PR #$pr back to Draft (--reason block)" >&2
	else
		echo "warning: could not flip PR #$pr back to Draft" >&2
	fi
}

ensure_worktree() {
	local role
	flip_ready_pr_to_draft
	acquire_draw_lock
	require_free_record "$out"
	record_dependencies
	mkdir -p "$out"
	printf '%s\n' "$task_class" > "$out/class"
	printf '%s\n' "$task_size" > "$out/size"
	rm -f "$out/role" "$out/lane"
	role=$(dispatch_role)
	[[ -z "$role" ]] || printf '%s\n' "$role" > "$out/role"
	[[ -z "$lane" ]] || printf '%s\n' "$lane" > "$out/lane"
	rm -f "$out/continues" "$out/reason" "$out/draw-weights" "$out/draw-why" "$out/override" "$out/ticket"
	[[ -z "$ticket" ]] || printf '%s\n' "$ticket" > "$out/ticket"

	[[ -z "$override" ]] || printf '%s\n' "$override" > "$out/override"
	if [[ -n "$continues" ]]; then
		printf '%s\n' "$continues" > "$out/continues"
		printf '%s\n' "$reason" > "$out/reason"
	fi
	rm -f "$out"/{native,native-queued,started,agent-id,pid,pid-start,queue-pid,start-epoch,start-ms,end-epoch,exit-code,provider,model}
	printf '%s' "$dependencies" > "$out/dependencies"
	printf '%s\n' "$AGENT_STATE_DIR" > "$out/dispatch-state"
	printf '%s\n' "$(dispatch_role_state)" > "$out/role-state"
	printf '%s\n' "$branch" > "$out/dispatch-branch"
	perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000' > "$out/dispatch-ms"
	worker_owner_session > "$out/owner-session"
	printf '%s\n' "$worktree" > "$out/cwd"
	printf '%s\n' "$$" > "$out/pid"
	ps -o lstart= -p "$$" > "$out/pid-start"
	printf '%s\n' "$$" > "$out/queue-pid"
	rm -f "$out/done"
	jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg action dispatch --arg task "$task" \
		--arg ticket "$ticket" --arg branch "$branch" --arg lane "$lane" --arg role "$role" \
		--arg class "$task_class" --arg size "$task_size" --arg continues "$continues" \
		--arg reason "$reason" --arg after "$after" --arg worktree "$worktree" \
		--arg prompt_file "$prompt_file" --arg deps "$dependencies" --arg cell "${cell:-$gpt}" \
		--arg agent "$agent" --arg override "$override" \
		'{ts: $ts, action: $action, task: $task, ticket: ($ticket | select(. != "") // null), branch: $branch, lane: ($lane | select(. != "") // null), role: ($role | select(. != "") // null), class: $class, size: $size, continues: ($continues | select(. != "") // null), reason: ($reason | select(. != "") // null), after: ($after | select(. != "") // null), worktree: $worktree, prompt_file: $prompt_file, dependencies: ($deps | split("\n") | map(select(. != ""))), cell: ($cell | select(. != "") // null), agent: ($agent | select(. != "") // null), override: ($override | select(. != "") // null)}' \
		>> "$out/dispatch.log" 2>/dev/null || true
	release_draw_lock
	cwd="$worktree"
	if [[ ! -d "$cwd" ]]; then
		cwd="$(printf '{"name":"%s"}' "$task" | bash "$SCRIPT_DIR/worktree-create.sh" 2> "$out/worktree-create.log")" \
			|| {
				fail_dispatch 1
				die "worktree-create.sh failed for \"$task\": $(cat "$out/worktree-create.log")"
			}
	fi
	cwd="$(cd "$cwd" && pwd -P)"
	printf '%s\n' "$cwd" > "$out/cwd"
}

# A worker from the session's own provider runs as its subagent; any other runs through a child script.
# Prints the subagent type, or fails when this session cannot start and log one.
native_type() {
	local codex_home="${CODEX_HOME:-$HOME/.codex}" transcript
	case "$1" in
		claude)
			[[ -n "${CLAUDE_CODE_SESSION_ID:-}" ]] || return 1
			if [[ -f "$cwd/.claude/agents/$agent.md" || -f "$HOME/.claude/agents/$agent.md" ]]; then
				echo "$agent"
				return
			fi
			jq -e 'any(.hooks.SubagentStop[]? | select((.matcher // "") | split("|") | index("general-purpose")) | .hooks[].command; test("model-runs"))' \
				"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" > /dev/null 2>&1 || return 1
			echo general-purpose
			;;
		codex)
			[[ -z "${CLAUDE_CODE_SESSION_ID:-}" && -n "${CODEX_THREAD_ID:-}" ]] || return 1
			grep -qF "[hooks.state.\"$codex_home/hooks.json:subagent_stop:" "$codex_home/config.toml" 2>/dev/null || return 1
			# A sandboxed session needs an approval for each commit, and its subagents inherit that.
			transcript="$(find "$codex_home/sessions" -name "rollout-*-$CODEX_THREAD_ID.jsonl" 2>/dev/null | head -n1)"
			[[ -n "$transcript" ]] && grep '"type":"turn_context"' "$transcript" | tail -n1 |
				jq -e '.payload.sandbox_policy.type == "danger-full-access"' > /dev/null 2>&1 || return 1
			codex_session_pid > /dev/null || return 1
			echo default
			;;
	esac
}

codex_session_pid() {
	local pid="$$"
	while [[ "$pid" =~ ^[0-9]+$ ]] && (( pid > 1 )); do
		[[ "$(basename -- "$(ps -o comm= -p "$pid")")" != codex ]] || { echo "$pid"; return; }
		pid="$(ps -o ppid= -p "$pid" | tr -d ' ')"
	done
	return 1
}

start_native() {
	local provider="$1" type="$2" picked="$3" fallback="${4:-}" queued="" owner pid task_name=""
	owner="$(worker_owner_session)"
	while :; do
		acquire_draw_lock
		if [[ -f "$out/done" || "$(cat "$out/queue-pid")" != "$$" ]]; then
			die "dispatch '$task' was cancelled"
		fi
		worker_capacity "$provider" "$owner" "$lane"
		if [[ -n "$busy" && "$provider" == codex && -z "$gpt" ]] && provider_available native; then
			release_draw_lock
			native_draw "$busy"
			return
		fi
		worker_dependency "$out"
		[[ -n "$busy" ]] || break
		[[ -n "$queued" ]] || { worker_queued 2> "$out/admission"; cat "$out/admission" >&2; }
		queued=1
		release_draw_lock
		sleep 5
	done
	rm -f "$out/pid" "$out/pid-start" "$out/queue-pid" "$out/provider" "$out/agent" "$out/started" "$out/owner-pid"
	[[ -z "$queued" ]] || touch "$out/native-queued"
	if [[ ! "$prompt_file" -ef "$out/prompt" ]]; then
		cp "$prompt_file" "$out/prompt"
	fi
	printf '%s\n' "$owner" > "$out/owner-session"
	if [[ "$provider" == codex ]]; then
		pid="$(codex_session_pid)"
		printf '%s\n%s\n' "$pid" "$(ps -o lstart= -p "$pid")" > "$out/owner-pid"
		# Codex encrypts the message it gives a subagent, so its hooks find the run by this name.
		task_name=" task_name=${task//-/_}"
	fi
	jq -cn --arg provider "$provider" --arg type "$type" --arg agent "$agent" --arg model "$picked" --arg effort "${agent#worker-}" --arg task "$task" --arg class "$task_class" \
		--arg worktree "$cwd" --arg lane "$lane" --arg size "$task_size" --arg ticket "$ticket" \
		'{provider: $provider, type: $type, agent: $agent, model: $model, effort: $effort, class: $class, size: $size, ticket: ($ticket | tonumber? // null),
			task: $task, worktree: $worktree, lane: ($lane | select(. != "") // null)}' \
		> "$out/native"
	if [[ -n "$fallback" ]]; then
		echo "$fallback, draw fell back to claude ($((claude_live + 1))/$CLAUDE_CAP)" >&2
	fi
	rm -f "$out/start-rev"
	record_worker_start "$out" "$cwd"
	admit_native "$out" "$provider"
	release_draw_lock
	printf 'native agent=%s model=%s effort=%s%s worktree=%s prompt=%s\n' "$type" "$picked" "${agent#worker-}" "$task_name" "$cwd" "$out/prompt"
}

start_claude() {
	local type family
	if type="$(native_type claude)"; then
		# The Agent tool takes a model family, not a version.
		family="$(model_id ant "$1" | sed -nE 's/^claude-([a-z]+)-.*/\1/p')"
		start_native claude "$type" "${family:-$1}" "${2:-}"
		return
	fi
	[[ -z "${2:-}" ]] || echo "$2, draw fell back to claude" >&2
	launch_child claude "$CLAUDE_CHILD" "$1"
}

start_codex() {
	local type
	if type="$(native_type codex)"; then
		start_native codex "$type" "$(model_id oai "$1")"
		return
	fi
	launch_child gpt "$CODEX_CHILD" "$@"
}

compatible_review=""
if [[ -n "${AGENT_AUTHOR_GUARD_FILE:-}" ]]; then
	if [[ -d "$worktree" ]]; then
		compatible_review="$(test -f "$worktree/$AGENT_AUTHOR_GUARD_FILE" && echo yes || true)"
	else
		base="$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)"
		compatible_review="$(git cat-file -e "$base:$AGENT_AUTHOR_GUARD_FILE" 2>/dev/null && echo yes || true)"
	fi
fi
draw_worker() {
	local drawn args=(--class "$task_class" --size "$task_size" --providers "$1")
	[[ "$reason" != block ]] || args+=(--exclude-branch "$continues")
	drawn="$(bash -eu -s -- "$draw_dir/draw.sh" "$MODELS_JSON" "${agent#worker-}" "$compatible_review" "${args[@]}" <<'DRAW'
draw_script="$1"
MODELS_JSON="$2"
effort="$3"
compatible_review="$4"
shift 4
if [[ -n "$effort" || -z "$compatible_review" ]]; then
	registry="$(mktemp)"
	trap 'rm -f "$registry"' EXIT
	jq --arg effort "$effort" --arg compatible "$compatible_review" '
		map_values(map(
			if $effort != "" then
				.efforts = [(.efforts // ["low", "medium", "high", "xhigh"])[] | select(. == $effort)]
			else . end))
		| .gem |= map(if $compatible == "" and .quota_group == "claude" then .efforts = [] else . end)
	' "$MODELS_JSON" > "$registry"
	MODELS_JSON="$registry"
fi
export MODELS_JSON
source "$draw_script" "$@"
printf '%s\n' "$weights"
DRAW
)" || return 1
	{
		IFS= read -r cell
		IFS= read -r draw_why
		IFS= read -r draw_weights
	} <<< "$drawn"
}

record_draw() {
	printf '%s\n' "$draw_why" | tee "$out/draw-why" >&2
	printf '%s\n' "$draw_weights" > "$out/draw-weights"
	agent="worker-${cell#*@}"
	cell="${cell%@*}"
	cell="${cell%%:*}:$(model_name "${cell%%:*}" "${cell#*:}")"
}

native_draw() {
	draw_worker ant
	record_draw
	start_claude "${cell#ant:}" "$1"
}

launch_child() {
	local label="$1" child="$2" launch_model="$3" mode="${4:-}" result status=0
	local args=()
	if [[ "$mode" == draw ]] && provider_available native; then args+=(--no-queue); fi
	result="$(WORKER_DISPATCH_PID=$$ bash "$child" run --model "$launch_model" --agent "$agent" --effort "${agent#worker-}" \
		--cwd "$cwd" --prompt-file "$prompt_file" --out "$out" ${args[@]+"${args[@]}"})" || status=$?
	if [[ "$status" -eq 3 && "$mode" == draw ]]; then
		native_draw "$result"
		return
	fi
	if [[ "$status" -ne 0 ]]; then
		fail_dispatch "$status"
		exit "$status"
	fi
	local suffix=""
	[[ "$result" != queued ]] || suffix=" queued"
	printf '%s out=%s%s\n' "$label" "$out" "$suffix"
}

out="$RUN_RECORD_DIR/$task"

if [[ -n "$gpt" ]]; then
	ensure_worktree
	start_codex "$gpt"
	exit 0
fi

providers=""
CLAUDE_CAP=1 CODEX_CAP=1 ANTIGRAVITY_CAP=1
load_worker_caps 2>/dev/null || true
if (( CLAUDE_CAP > 0 )) && ! provider_draw_disabled ant; then providers=ant; fi
if (( CODEX_CAP > 0 )) && ! provider_draw_disabled oai && bash "$CODEX_CHILD" available > /dev/null 2>&1; then providers+="${providers:+,}oai"; fi
if (( ANTIGRAVITY_CAP > 0 )) && ! provider_draw_disabled gem && bash "$AGY_CHILD" available > /dev/null 2>&1; then providers+="${providers:+,}gem"; fi
[[ -n "$providers" ]] || die "no provider enabled in worker-caps.json / provider-draw.json"
draw_worker "$providers"
if [[ -n "$dry_run" ]]; then
	load_worker_caps || exit 1
	acquire_draw_lock
	count_workers
	release_draw_lock
	printf 'caps claude %d/%d, codex %d/%d, antigravity %d/%d, total %d/%d busy (machine-wide)\n' \
		"$claude_live" "$CLAUDE_CAP" "$codex_live" "$CODEX_CAP" "$antigravity_live" "$ANTIGRAVITY_CAP" "$total_live" "$TOTAL_CAP" >&2
	echo "weights $draw_weights" >&2
	printf '%s\n' "$cell" "$draw_why"
	exit 0
fi
ensure_worktree
record_draw

case "$cell" in
	ant:*)
		start_claude "${cell#ant:}"
		exit 0
		;;
	oai:*)
		start_codex "${cell#oai:}" draw
		;;
	gem:*)
		launch_child agy "$AGY_CHILD" "${cell#gem:}" draw
		;;
esac
