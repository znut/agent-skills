#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --help ]]; then
	printf 'usage: %s --class <docs|tooling|ui|backend|schema> --size <s|m|l|xl> [--exclude-branch <branch>] [--providers <ant,oai,gem>]\n' "$0"
	printf '  With no provider list, all providers are eligible. Prints the cell, then the reason.\n'
	exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
# shellcheck source=state-dir.sh
source "$SCRIPT_DIR/state-dir.sh"
# shellcheck source=models.sh
source "$SCRIPT_DIR/models.sh"
# shellcheck source=provider-gate.sh
source "$SCRIPT_DIR/provider-gate.sh"

die() { echo "error: $1" >&2; exit 1; }

readonly EFFORTS=(low medium high xhigh)

task_class="" task_size="" exclude=""
unset DRAW_PROVIDERS
while [[ $# -gt 0 ]]; do
	case "$1" in
		--class) [[ $# -ge 2 ]] || die "--class needs a value"; task_class="$2"; shift 2 ;;
		--size) [[ $# -ge 2 ]] || die "--size needs s, m, l or xl"; task_size="$2"; shift 2 ;;
		--exclude-branch) [[ $# -ge 2 ]] || die "--exclude-branch needs a branch"; exclude="$2"; shift 2 ;;
		--providers) [[ $# -ge 2 ]] || die "--providers needs a list like ant,oai,gem"; DRAW_PROVIDERS="$2"; shift 2 ;;
		*) die "unknown arg \"$1\"" ;;
	esac
done
case "$task_class" in docs | tooling | ui | backend | schema) ;; *) die "--class must be docs, tooling, ui, backend or schema" ;; esac
case "$task_size" in s | m | l | xl) ;; *) die "--size must be s, m, l or xl" ;; esac
efforts=("${EFFORTS[@]}")

agy_eligible_groups=()
add_cells() {
	local id effort group allowed found="" added_model
	while IFS= read -r id; do
		found=1
		group=""
		if [[ "$1" == gem ]]; then
			group="$(model_quota_group gem "$id" 2> /dev/null || true)"
			[[ -z "$group" ]] || ! provider_group_out agy "$group" || continue
		fi
		allowed="$(model_efforts "$1" "$id")"
		added_model=""
		for effort in "${efforts[@]}"; do
			grep -qxF "$effort" <<< "$allowed" || continue
			[[ "$1" != gem ]] || ! cell_skipped "$id" "$effort" || continue
			cells+=("$1:$id@$effort")
			added_model=1
		done
		if [[ "$1" == gem && -n "$added_model" && -n "$group" ]]; then
			agy_eligible_groups+=("$group")
		fi
	done < <(draw_model_ids "$1")
	[[ -n "$found" ]] || die "models config has no $1 entry"
}

cells=()
available_providers=()
for candidate in native gpt agy; do
	case "$candidate" in native) listed=ant ;; gpt) listed=oai ;; agy) listed=gem ;; esac
	provider_listed "$listed" || continue
	! provider_draw_disabled "$listed" || continue
	provider_available "$candidate" || continue
	before=${#cells[@]}
	case "$candidate" in
		native) add_cells ant ;;
		gpt) add_cells oai ;;
		agy) add_cells gem ;;
	esac
	if [[ "${#cells[@]}" -gt "$before" ]]; then
		if [[ "$candidate" == agy && "${#agy_eligible_groups[@]}" -gt 0 ]]; then
			available_providers+=("agy:$(printf '%s\n' "${agy_eligible_groups[@]}" | sort -u | paste -sd, -)")
		else
			available_providers+=("$candidate")
		fi
	fi
done
[[ "${#cells[@]}" -gt 0 ]] || die "no provider available: $(provider_out_summary)"
weights="$(provider_draw_weights "${available_providers[@]}")"
if [[ "${WORKER_DRAW_SYNC_GH:-1}" != 0 ]] && command -v gh >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
	bun "$SCRIPT_DIR/sync-github.mjs" --min-interval 300 --days 7 </dev/null >/dev/null 2>&1 &
fi
draw_args=(--class "$task_class" --size "$task_size")
[[ -z "$exclude" ]] || draw_args+=(--exclude-branch "$exclude")
AGENT_PROVIDER_WEIGHTS="$weights" model_draw "${draw_args[@]}" "${cells[@]}"
