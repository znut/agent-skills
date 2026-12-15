
_models_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODELS_JSON="${MODELS_JSON:-${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/config/worker-draw/models.json}"
[[ -f "$MODELS_JSON" ]] || MODELS_JSON="$_models_dir/models.example.json"

model_names() {
	jq -r --arg p "$1" '.[$p][] | .name' "$MODELS_JSON"
}

model_ids() {
	jq -r --arg p "$1" '.[$p][] | .id' "$MODELS_JSON"
}

draw_model_names() {
	jq -r --arg p "$1" '.[$p][] | select(.draw != false) | .name' "$MODELS_JSON"
}

draw_model_ids() {
	jq -r --arg p "$1" '.[$p][] | select(.draw != false) | .id' "$MODELS_JSON"
}

validate_review_registry() {
	jq -r '
		["ant", "oai", "gem"][] as $p
		| (.[$p] // error("models.json missing provider " + $p))[]
		| if (.review | type) != "boolean" then
			error("models.json " + $p + " entry \"" + (.name // .id // "unknown") + "\" missing boolean review")
		  else empty end
	' "$MODELS_JSON"
}

review_model_entries() {
	jq -r --arg p "$1" '
		(.[$p] // error("models.json missing provider " + $p))[]
		| if (.review | type) != "boolean" then
			error("models.json " + $p + " entry \"" + (.name // .id // "unknown") + "\" missing boolean review")
		  else . end
		| select(.review == true)
		| [.name, .id, (.quota_group // "")]
		| @tsv
	' "$MODELS_JSON"
}

model_name() {
	jq -er --arg p "$1" --arg i "$2" '.[$p][] | select(.id == $i) | .name' "$MODELS_JSON"
}

model_id() {
	jq -er --arg p "$1" --arg n "$2" '.[$p][] | select(.name == $n) | .id' "$MODELS_JSON"
}

model_quota_group() {
	jq -er --arg p "$1" --arg i "$2" '.[$p][] | select(.id == $i) | .quota_group // empty' "$MODELS_JSON"
}

model_efforts() {
	jq -r --arg p "$1" --arg i "$2" '.[$p][] | select(.id == $i) | (.efforts // ["low", "medium", "high", "xhigh"])[]' "$MODELS_JSON"
}

provider_quota_groups() {
	jq -r --arg p "$1" '[.[$p][] | select(.draw != false) | .quota_group // empty] | unique[]' "$MODELS_JSON"
}

model_draw() {
	local bandit=bandit.mjs
	[[ "${WORKER_DRAW_V2:-1}" != 0 && "${WORKER_DRAW_V1:-0}" != 1 ]] || bandit=bandit-v1.mjs
	bun "$(dirname "${BASH_SOURCE[0]}")/$bandit" draw "$@" < /dev/null
}
