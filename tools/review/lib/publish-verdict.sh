
validate_consumer_section() {
	grep -qx 'Consumers:' "$1" \
		|| { echo 'publish-verdict: reviewer final message must include a Consumers: section' >&2; return 1; }
}

publish_completed_review() (
	local out="$1" sha="$2" base="$3" focus="$4" provider model message verdict provenance
	[[ -s "$out/provider" && -s "$out/exit-code" ]] || return 1
	provider="$(cat "$out/provider")"
	case "$provider" in
		claude)
			[[ "$(cat "$out/exit-code")" == 0 ]] || return 1
			model="$(cat "$out/model")" || return 1
			message="$(jq -er '.result | strings' "$out/result.json")" || return 1
			provenance="claude/$model via claude-child"
			;;
		codex | openai)
			if [[ "$(cat "$out/exit-code")" != 0 ]]; then
				jq -se 'any(.[]; .type == "turn.completed") and
					all(.[]; .type != "turn.failed" and .type != "thread.error")' "$out/result.jsonl" > /dev/null || return 1
			fi
			model="$(cat "$out/full-model")" || return 1
			message="$(cat "$out/last-message")" || return 1
			provenance="openai/$model via codex-child"
			;;
		antigravity)
			[[ "$(cat "$out/exit-code")" == 0 ]] || return 1
			model="$(cat "$out/full-model")" || return 1
			message="$(cat "$out/last-message")" || return 1
			provenance="google/$model via agy-child"
			;;
		*) return 1 ;;
	esac
	case "${message%%$'\n'*}" in PASS | BLOCK) ;; *) return 1 ;; esac
	verdict="$(mktemp "$out/verdict.XXXXXX")" || return 1
	trap 'rm -f "$verdict"' EXIT
	{
		printf '%s\n' "${message%%$'\n'*}" "$provenance"
		printf '%s\n' "${message#*$'\n'}"
	} > "$verdict"
	bash "$(dirname "${BASH_SOURCE[0]}")/../write-verdict.sh" "$sha" "$base" "$focus" "$verdict" > /dev/null
)

publish_reviewer_exit() {
	[[ "$1" == reviewer && -n "${AGENT_REVIEW_SHA:-}" && -n "${AGENT_REVIEW_BASE:-}" && -n "${AGENT_REVIEW_FOCUS:-}" ]] || return 0
	publish_completed_review "$2" "$AGENT_REVIEW_SHA" "$AGENT_REVIEW_BASE" "$AGENT_REVIEW_FOCUS" || return 0
}
