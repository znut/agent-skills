#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
source "$SCRIPT_DIR/lib/focuses.sh"

usage() { echo "usage: $0 <reviewed-sha> <base-sha> [--launched] [--timeout <seconds>] <focus>..." >&2; exit 1; }
[ $# -ge 3 ] || usage
sha="$1"
base="$2"
shift 2
sha="$(git rev-parse --verify --end-of-options "${sha}^{commit}")" || exit 1

base="$(git rev-parse --verify --end-of-options "${base}^{commit}")" || exit 1
key="$sha-$base"

timeout=600
launched=0
focuses=()
while [ $# -gt 0 ]; do
	if [ "$1" = "--timeout" ]; then
		[ $# -ge 2 ] || usage
		[[ "$2" =~ ^[0-9]+$ ]] || { echo "error: --timeout requires a non-negative integer" >&2; exit 1; }
		timeout=$((10#$2))
		shift 2
	elif [ "$1" = "--launched" ]; then
		launched=1
		shift
	else
		valid_review_focus "$1" || { echo "error: invalid review focus: $1" >&2; exit 1; }
		focuses+=("$1")
		shift
	fi
done
[ "${#focuses[@]}" -ge 1 ] || usage

common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
verdict_dir="$common_dir/.review-verdicts"
panel_dir="$common_dir/.review-panel/$key"
mkdir -p "$verdict_dir"

verdict_ready() {
	[ -f "$verdict_dir/${key}-$1.md" ] || return 1
	[ ! -f "$panel_dir/$1/pid" ] || [ -f "$panel_dir/$1/done" ]
}

elapsed=0
while :; do
	missing=()
	for focus in "${focuses[@]}"; do
		verdict_ready "$focus" || missing+=("$focus")
	done
	if [ "${#missing[@]}" -eq 0 ]; then
		for focus in "${focuses[@]}"; do echo "$verdict_dir/${key}-${focus}.md"; done
		exit 0
	fi
	if [ "$launched" = 1 ]; then
		for focus in "${missing[@]}"; do
			if [ -f "$panel_dir/$focus/done" ] && ! verdict_ready "$focus"; then
				echo "error: the $focus reviewer ended without a usable verdict; run the same command again to retry ($panel_dir/$focus)" >&2
				exit 1
			fi
		done
	fi
	if [ "$elapsed" -ge "$timeout" ]; then
		echo "error: timed out after ${timeout}s waiting for verdict(s): ${missing[*]}" >&2
		exit 1
	fi
	step=10
	remaining=$((timeout - elapsed))
	[ "$remaining" -lt "$step" ] && step="$remaining"
	sleep "$step"
	elapsed=$((elapsed + step))
done
