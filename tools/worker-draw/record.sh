#!/usr/bin/env bash
# record.sh path <name>                       print the run-record dir for <name>
# record.sh <run-record-dir> --pid P --provider claude|openai|codex|antigravity --agent worker|reviewer [--model M] [--effort E] [--cwd D]
#     write a run record in the format ez-opd's codex child writes, so
#     worker-caps.sh counts it and releases it once the pid is dead
# record.sh finish <run-record-dir> <row-json>
#     append the row to model-runs.jsonl (locked) and mark the record done
# record.sh repo
#     print the GitHub repository name of the current directory's origin
# record.sh append <row-json>
#     append one row to model-runs.jsonl (locked), e.g. a kind:review row
# `append` below is copied from ez-opd's scripts/lib/model-runs.sh.

set -uo pipefail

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
	local lock="$AGENT_STATE_DIR/model-runs.lock" waited=0 holder start
	mkdir -p "$AGENT_STATE_DIR" || return 0
	until mkdir "$lock" 2>/dev/null; do
		holder="$(sed -n '1p' "$lock/pid" 2>/dev/null || true)"
		start="$(sed -n '2p' "$lock/pid" 2>/dev/null || true)"
		if [[ -n "$holder" ]] && { ! ps -p "$holder" >/dev/null 2>&1 || [[ -n "$start" && "$start" != "$(ps -o lstart= -p "$holder" 2>/dev/null)" ]]; }; then rm -rf "$lock"; continue; fi
		if [[ "$waited" -ge 30 ]]; then
			echo "model-runs: append lock timed out; appending without lock" >&2
			printf '%s\n' "$1" >> "$AGENT_STATE_DIR/${2:-model-runs.jsonl}"
			return 0
		fi
		sleep 1; waited=$((waited + 1))
	done
	sh -c 'printf "%s\n%s\n" "$PPID" "$(ps -o lstart= -p "$PPID")"' > "$lock/pid"
	printf '%s\n' "$1" >> "$AGENT_STATE_DIR/${2:-model-runs.jsonl}"
	rm -rf "$lock"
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
	append) [[ $# -eq 2 ]] || die "usage: record.sh append <row-json>"; jq -e 'type == "object"' <<< "$2" > /dev/null 2>&1 || die "row must be a JSON object"; append "$(with_repo "$2")" ;;
	"" | -*) die "usage: record.sh <run-record-dir> --pid P --provider X --agent worker|reviewer | finish <dir> <row-json> | path <name>" ;;
	*) start "$@" ;;
esac
