#!/usr/bin/env bash
# draw.sh --class C --size S [--exclude-branch B] [--providers ant,oai]
# The draw block of ez-opd's scripts/spawn-worker.sh (--dry-run path): provider
# availability, cells from the registry x efforts, provider weights, bandit
# draw. Prints the cell on line 1 and the why on line 2.
# Only native (ant:) and gpt (oai:) providers are drawn; the pi extension has
# no antigravity mapping.

set -euo pipefail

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
		--providers) [[ $# -ge 2 ]] || die "--providers needs a list like ant,oai"; DRAW_PROVIDERS="$2"; shift 2 ;;
		*) die "unknown arg \"$1\"" ;;
	esac
done
case "$task_class" in docs | tooling | ui | backend | schema) ;; *) die "--class must be docs, tooling, ui, backend or schema" ;; esac
case "$task_size" in s | m | l | xl) ;; *) die "--size must be s, m, l or xl" ;; esac
efforts=("${EFFORTS[@]}")

add_cells() {
	local id effort allowed found=""
	while IFS= read -r id; do
		found=1
		allowed="$(model_efforts "$1" "$id")"
		for effort in "${efforts[@]}"; do
			grep -qxF "$effort" <<< "$allowed" || continue
			cells+=("$1:$id@$effort")
		done
	done < <(draw_model_ids "$1")
	[[ -n "$found" ]] || die "models config has no $1 entry"
}

cells=()
available_providers=()
for candidate in native gpt; do
	case "$candidate" in native) listed=ant ;; gpt) listed=oai ;; esac
	provider_listed "$listed" || continue
	provider_available "$candidate" || continue
	before=${#cells[@]}
	case "$candidate" in
		native) add_cells ant ;;
		gpt) add_cells oai ;;
	esac
	if [[ "${#cells[@]}" -gt "$before" ]]; then available_providers+=("$candidate"); fi
done
[[ "${#cells[@]}" -gt 0 ]] || die "no provider available: $(provider_out_summary)"
weights="$(provider_draw_weights "${available_providers[@]}")"
draw_args=(--class "$task_class" --size "$task_size")
[[ -z "$exclude" ]] || draw_args+=(--exclude-branch "$exclude")
AGENT_PROVIDER_WEIGHTS="$weights" model_draw "${draw_args[@]}" "${cells[@]}"
