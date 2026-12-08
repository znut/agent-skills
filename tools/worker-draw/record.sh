#!/usr/bin/env bash

set -uo pipefail

if [[ ${1:-} == --help ]]; then
	cat <<'EOF'
usage: record.sh path <name>                     Print the run-record directory.
       record.sh <dir> --pid P --provider <claude|openai|codex|antigravity> --agent <worker|reviewer> [--model M] [--effort E] [--cwd D]
       record.sh finish <dir> <row-json>         Append a run once and mark it done.
       record.sh repo                            Print the GitHub repo from origin.
       record.sh append [--handoffs] <row-json>  Append a row to model-runs.jsonl (--handoffs:
                                                 model-runs-handoffs.jsonl) and worker-draw.db.
Both finish and append add the repo when the row has none and origin is on GitHub.
EOF
	exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
# shellcheck source=state-dir.sh
source "$SCRIPT_DIR/state-dir.sh" || exit 1
# shellcheck source=worker-caps.sh
source "$SCRIPT_DIR/worker-caps.sh"

die() { echo "error: $1" >&2; exit 1; }

repo_name() {
	local remote
	remote="$(git remote get-url origin 2>/dev/null || true)"
	if [[ "$remote" =~ ^(git@github\.com:|(https|ssh)://([^/@]+@)?github\.com/)[^/]+/([[:alnum:]_.-]+)/?$ ]]; then
		printf '%s\n' "${BASH_REMATCH[4]%.git}"
	fi
}

with_repo() {
	local repo
	repo="$(repo_name)"
	jq -c --arg repo "$repo" 'if has("repo") or $repo == "" then . else .repo = $repo end' <<< "$1"
}

append() {
	[[ -n "$1" ]] || return 0
	local log=model-runs.jsonl
	[[ "${2:-}" != --handoffs ]] || log=model-runs-handoffs.jsonl
	mkdir -p "$AGENT_STATE_DIR" || return 0
	printf '%s\n' "$1" | bun "$SCRIPT_DIR/run-db.mjs" append ${2:+"$2"} && return 0
	echo "model-runs: run-db.mjs failed; appending to $log only" >&2
	printf '%s\n' "$1" >> "$AGENT_STATE_DIR/$log"
}

finish() {
	local out="$1" row="$2" code
	[[ -d "$out" ]] || die "no run record at $out"
	jq -e 'type == "object"' <<< "$row" > /dev/null 2>&1 || die "row must be a JSON object"
	if [[ ! -f "$out/row-appended" ]]; then
		append "$(with_repo "$row")"
		touch "$out/row-appended"
	fi
	code="$(jq -r '.exit // empty' <<< "$row")"
	[[ -z "$code" ]] || printf '%s\n' "$code" > "$out/exit-code"
	date +%s > "$out/end-epoch"
	touch "$out/done"
}

start() {
	local out="$1" pid="" provider="" agent="" model="" effort="" cwd=""
	shift
	while [[ $# -gt 0 ]]; do
		[[ $# -ge 2 ]] || die "$1 needs a value"
		case "$1" in
			--pid) pid="$2" ;;
			--provider) provider="$2" ;;
			--agent) agent="$2" ;;
			--model) model="$2" ;;
			--effort) effort="$2" ;;
			--cwd) cwd="$2" ;;
			*) die "unknown arg \"$1\"" ;;
		esac
		shift 2
	done
	[[ "$pid" =~ ^[0-9]+$ ]] || die "--pid must be a process id"
	case "$provider" in claude | openai | codex | antigravity) ;; *) die "--provider must be claude, openai, codex or antigravity" ;; esac
	[[ "$agent" == worker || "$agent" == reviewer ]] || die "--agent must be worker or reviewer"
	mkdir -p "$out"
	out="$(cd "$out" && pwd -P)"
	register_worker_out "$out"
	rm -f "$out/admission" "$out/native" "$out/done" "$out/exit-code" "$out/row-appended" "$out/queue-pid" "$out/end-epoch"
	[[ -z "$model" ]] || printf '%s\n' "$model" > "$out/model"
	[[ -z "$effort" ]] || printf '%s\n' "$effort" > "$out/effort"
	[[ -z "$cwd" ]] || printf '%s\n' "$cwd" > "$out/cwd"
	printf '%s\n' "$provider" > "$out/provider"
	printf '%s\n' "$agent" > "$out/agent"
	date +%s > "$out/start-epoch"
	ps -o lstart= -p "$pid" > "$out/pid-start" || true
	printf '%s\n' "$pid" > "$out/pid"
}

case "${1:-}" in
	repo) repo_name ;;
	path) [[ -n "${2:-}" ]] || die "usage: record.sh path <name>"; printf '%s/%s\n' "$RUN_RECORD_DIR" "$2" ;;
	finish) [[ $# -eq 3 ]] || die "usage: record.sh finish <run-record-dir> <row-json>"; finish "$2" "$3" ;;
	append)
		shift
		log_flag=""
		[[ "${1:-}" != --handoffs ]] || { log_flag=--handoffs; shift; }
		[[ $# -eq 1 ]] || die "usage: record.sh append [--handoffs] <row-json>"
		jq -e 'type == "object"' <<< "$1" > /dev/null 2>&1 || die "row must be a JSON object"
		append "$(with_repo "$1")" "$log_flag"
		;;
	"" | -*) die "usage: record.sh <run-record-dir> --pid P --provider X --agent worker|reviewer | finish <dir> <row-json> | path <name>" ;;
	*) start "$@" ;;
esac
