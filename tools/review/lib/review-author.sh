review_author_provider() {
	case "$1" in
		gpt | openai | codex) echo codex ;;
		agy | antigravity) echo antigravity ;;
		claude) echo claude ;;
		*) return 1 ;;
	esac
}

review_record_identity() {
	local dir="$1" provider model=""
	if [[ -f "$dir/native" ]]; then
		provider=claude
		if [[ "$(cat "$dir/native")" != native ]]; then
			provider="$(jq -r '.provider // "claude"' "$dir/native")" || return 1
			model="$(jq -r '.model // empty' "$dir/native")" || return 1
		fi
	elif [[ -f "$dir/provider" ]]; then
		provider="$(cat "$dir/provider")"
	else
		return 1
	fi
	if [[ -f "$dir/full-model" ]]; then model="$(cat "$dir/full-model")"
	elif [[ -f "$dir/model" ]]; then model="$(cat "$dir/model")"
	fi
	provider="$(review_author_provider "$provider")" || return 1
	printf '%s %s\n' "$provider" "$model"
}

review_author() {
	local task run_dir record_provider="" record_model="" identity explicit_author
	explicit_author="${AGENT_AUTHOR:-}"
	author="$explicit_author"
	author_model="${AGENT_AUTHOR_MODEL:-}"
	if [[ -d "$1" ]] && declare -F run_record_for >/dev/null; then
		task="$(basename "$(cd "$1" && pwd -P)")"
		run_dir="$(run_record_for "$task")"
		if identity="$(review_record_identity "$run_dir")"; then
			read -r record_provider record_model <<< "$identity"
		fi
	fi
	author="$(review_author_provider "${author:-${record_provider:-$2}}")" || die 'author must be claude, codex, antigravity, gpt, openai or agy'
	if [[ -z "$author_model" ]] && [[ -z "$explicit_author" || "$author" == "$record_provider" ]]; then
		author_model="$record_model"
	fi
	if [[ "$author" == antigravity ]]; then
		author_model="$(jq -er --arg model "$author_model" '.gem[] | select(.id == $model or .name == $model) | .id' "$MODELS_JSON")" ||
			die 'Antigravity author needs a known AGENT_AUTHOR_MODEL'
	fi
}

review_model_id() {
	[[ -n "${1:-}" ]] || return 0
	jq -r --arg m "$1" 'first(.[][] | select(.name == $m or .id == $m) | .id) // $m' "$MODELS_JSON"
}

review_is_independent() {
	local reviewer author_id
	reviewer="$(review_model_id "${2:-}")" || return 1
	author_id="$(review_model_id "$author_model")" || return 1
	if [[ -z "$reviewer" || -z "$author_id" ]]; then
		[[ "$1" != "$author" ]]
	else
		[[ "$reviewer" != "$author_id" ]]
	fi
}
