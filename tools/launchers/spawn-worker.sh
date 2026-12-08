#!/usr/bin/env bash

set -euo pipefail

if [[ ${1:-} == --help ]]; then
	printf 'usage: %s --task <name> --class <docs|tooling|ui|backend|schema> --size <s|m|l|xl> --prompt-file <contract> [--lane <lane>] [--agent <worker-type>] [--gpt <model> | --dry-run] [--continues <branch> --reason <block|quota>]\n' "$0"
	printf '       %s --mark-unavailable <native|gpt|agy> [--until <epoch>]\n' "$0"
	printf '  --dry-run prints the model draw and worker caps.\n'
	exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
readonly SCRIPT_DIR
readonly CODEX_CHILD="$SCRIPT_DIR/codex-child.sh"
readonly AGY_CHILD="$SCRIPT_DIR/agy-child.sh"
draw_dir="$SCRIPT_DIR/../worker-draw"
die() { echo "error: $1" >&2; exit 1; }

[[ -d "$draw_dir" ]] || die "missing $draw_dir"
source "$draw_dir/state-dir.sh"
source "$draw_dir/provider-gate.sh"
source "$draw_dir/worker-caps.sh"

agent="" lane="" task="" task_class="" task_size="" prompt_file="" gpt="" mark="" mark_until="" continues="" reason="" dry_run=""
while [[ $# -gt 0 ]]; do
	case "$1" in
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

contract_has_worktree() {
	local line before="(^|[[:space:]\"'\`<(])" after="($|[[:space:]\"'\`>)]|[.,;:]($|[[:space:]]))"
	while IFS= read -r line || [[ -n "$line" ]]; do
		if [[ "$line" =~ $before"$worktree"$after ]]; then
			return 0
		fi
	done < "$prompt_file"
	return 1
}

contract_has_worktree || die "WORKTREE_PATH_REQUIRED: contract must contain $worktree"$'\n'"Work on #N, lane L. Worktree <abs path>, detached at origin/main <sha>; branch <b>. Follow AGENTS.md."

ticket="$(sed -n 's/^Work on #\([0-9][0-9]*\).*/\1/p' "$prompt_file" | head -n1)"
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

ensure_worktree() {
	local role
	mkdir -p "$out"
	require_free_record "$out" || exit 1
	cwd="$worktree"
	if [[ ! -d "$cwd" ]]; then
		cwd="$(printf '{"name":"%s"}' "$task" | bash "$SCRIPT_DIR/worktree-create.sh" 2> "$out/worktree-create.log")" \
			|| die "worktree-create.sh failed for \"$task\": $(cat "$out/worktree-create.log")"
	fi
	cwd="$(cd "$cwd" && pwd -P)"
	printf '%s\n' "$task_class" > "$out/class"
	printf '%s\n' "$task_size" > "$out/size"
	rm -f "$out/role" "$out/lane"
	role=$(dispatch_role)
	[[ -z "$role" ]] || printf '%s\n' "$role" > "$out/role"
	[[ -z "$lane" ]] || printf '%s\n' "$lane" > "$out/lane"
	rm -f "$out/continues" "$out/reason" "$out/draw-weights" "$out/draw-why" "$out/override" "$out/ticket"
	[[ -z "$ticket" ]] || printf '%s\n' "$ticket" > "$out/ticket"
	add_to_chains
	[[ -z "$override" ]] || printf '%s\n' "$override" > "$out/override"
	if [[ -n "$continues" ]]; then
		printf '%s\n' "$continues" > "$out/continues"
		printf '%s\n' "$reason" > "$out/reason"
	fi
}

# The /workers pane draws <state>/chains/<session-id>: a ticket not yet in any chain gets its own line.
add_to_chains() {
	local sid file
	sid="$(worker_owner_session)"
	[[ -n "$ticket" && -n "$sid" && "$sid" != */* && -n "${AGENT_STATE_DIR:-}" ]] || return 0
	file="$AGENT_STATE_DIR/chains/$sid"
	mkdir -p "${file%/*}"
	grep -qE "(^|[[:space:]])#?$ticket([[:space:]]|\$)" "$file" 2>/dev/null || printf '#%s\n' "$ticket" >> "$file"
}

native_line() {
	local picked="$1" fallback="${2:-}" queued="" owner
	owner="$(worker_owner_session)"
	while :; do
		acquire_draw_lock
		worker_capacity claude "$owner"
		require_free_record "$out" || exit 1
		[[ -n "$busy" ]] || break
		[[ -n "$queued" ]] || { worker_queued 2> "$out/admission"; cat "$out/admission" >&2; }
		queued=1
		release_draw_lock
		sleep 5
	done
	rm -f "$out/pid" "$out/pid-start" "$out/queue-pid" "$out/provider" "$out/agent" "$out/lane" "$out/started"
	if [[ ! "$prompt_file" -ef "$out/prompt" ]]; then
		cp "$prompt_file" "$out/prompt"
	fi
	printf '%s\n' "$owner" > "$out/owner-session"
	jq -cn --arg agent "$agent" --arg model "$picked" --arg effort "${agent#worker-}" --arg task "$task" --arg class "$task_class" \
		--arg worktree "$cwd" --arg lane "$lane" --arg size "$task_size" --arg ticket "$ticket" \
		'{agent: $agent, model: $model, effort: $effort, class: $class, size: $size, ticket: ($ticket | tonumber? // null),
			task: $task, worktree: $worktree, lane: ($lane | select(. != "") // null)}' \
		> "$out/native"
	if [[ -n "$fallback" ]]; then
		echo "$fallback, draw fell back to claude ($((claude_live + 1))/$CLAUDE_CAP)" >&2
	fi
	rm -f "$out/start-rev"
	record_worker_start "$out" "$cwd"
	admit_native "$out" claude
	release_draw_lock
	printf 'native agent=%s model=%s worktree=%s prompt=%s\n' "$agent" "$picked" "$cwd" "$out/prompt"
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
	native_line "${cell#ant:}" "$1"
}

launch_child() {
	local label="$1" child="$2" launch_model="$3" mode="${4:-}" result status=0
	local args=()
	if [[ "$mode" == draw ]] && provider_available native; then args+=(--no-queue); fi
	result="$(bash "$child" run --model "$launch_model" --agent "$agent" --effort "${agent#worker-}" \
		--cwd "$cwd" --prompt-file "$prompt_file" --out "$out" ${args[@]+"${args[@]}"})" || status=$?
	if [[ "$status" -eq 3 && "$mode" == draw ]]; then
		native_draw "$result"
		return
	fi
	[[ "$status" -eq 0 ]] || exit "$status"
	local suffix=""
	[[ "$result" != queued ]] || suffix=" queued"
	printf '%s out=%s%s\n' "$label" "$out" "$suffix"
}

out="$RUN_RECORD_DIR/$task"

if [[ -n "$gpt" ]]; then
	ensure_worktree
	launch_child gpt "$CODEX_CHILD" "$gpt"
	exit 0
fi

providers=ant
if bash "$CODEX_CHILD" available > /dev/null 2>&1; then providers+=,oai; fi
if bash "$AGY_CHILD" available > /dev/null 2>&1; then providers+=,gem; fi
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
		native_line "${cell#ant:}"
		exit 0
		;;
	oai:*)
		launch_child gpt "$CODEX_CHILD" "${cell#oai:}" draw
		;;
	gem:*)
		launch_child agy "$AGY_CHILD" "${cell#gem:}" draw
		;;
esac
