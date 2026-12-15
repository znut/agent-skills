
_provider_draw_config() {
	local real="${AGENT_TOOLS_HOME:-$HOME/.config/agent-tools}/config/worker-draw/provider-draw.json"
	if [[ -f "$real" ]]; then printf '%s\n' "$real"; else printf '%s\n' "$(dirname "${BASH_SOURCE[0]}")/provider-draw.example.json"; fi
}

provider_draw_disabled() {
	jq -e --arg k "$1" '(.[$k].max // 1) <= 0' "$(_provider_draw_config)" > /dev/null 2>&1
}

provider_quota_snapshot() {
	local loaded value
	case "$1" in
		native) loaded=PROVIDER_QUOTA_NATIVE_LOADED; value=PROVIDER_QUOTA_NATIVE ;;
		gpt) loaded=PROVIDER_QUOTA_GPT_LOADED; value=PROVIDER_QUOTA_GPT ;;
		agy) loaded=PROVIDER_QUOTA_AGY_LOADED; value=PROVIDER_QUOTA_AGY ;;
		*) return 1 ;;
	esac
	if [[ -z "${!loaded:-}" ]]; then
		printf -v "$value" '%s' "$(bun "$(dirname "${BASH_SOURCE[0]}")/provider-quota.mjs" "$1" 2>/dev/null || true)"
		printf -v "$loaded" '%s' 1
	fi
	quota="${!value:-}"
	[[ -n "$quota" ]]
}

provider_quota_recovers_stamp() {
	local quota
	provider_quota_snapshot "$1" || return 1
	jq -e --arg group "$2" --argjson written "$3" '
		def headroom:
			(.five == null or (.five.used | type == "number" and . < 90)) and
			(.week.used | type == "number" and . < 100);
		(.at | type == "number" and floor > $written) and
		(if .groups then
			if $group != "" then .groups[$group] | headroom
			else (.groups | length > 0 and all(.[]; headroom)) end
		else headroom end)' <<<"$quota" > /dev/null 2>&1
}

provider_quota_block_until() {
	local quota now group="${2:-}"
	[[ "$1" != gpt ]] || return 1
	provider_quota_snapshot "$1" || return 1
	now="$(date +%s)"
	jq -er --argjson now "$now" --arg group "$group" '
		def group_block:
			([.five | select(.used >= 90 and .reset > $now) | .reset] +
			 [.week | select(.used >= 100 and .reset > $now) | .reset]) | max;
		if $group != "" then
			(if .groups then .groups[$group] else . end) | if . then group_block // empty else empty end
		elif .groups then
			[.groups[] | group_block] as $blocks |
			if ($blocks | length) > 0 and ($blocks | all(. != null)) then ($blocks | min) else empty end
		else
			group_block // empty
		end' <<<"$quota" 2>/dev/null
}

provider_registry_key() {
	case "$1" in
		native) echo ant ;;
		gpt) echo oai ;;
		agy) echo gem ;;
	esac
}

provider_draw_weights() {
	local arg provider quota now raw shares="{}" agy_groups="{}" groups
	now="$(date +%s)"
	for arg in "$@"; do
		provider="${arg%%:*}"
		provider_quota_snapshot "$provider" || quota='{}'
		groups=""
		[[ "$arg" != *:* ]] || groups="${arg#*:}"
		raw="$(jq -c --arg groups "$groups" --arg provider "$provider" --argjson now "$now" '
			def weight:
				if .week == null or ($provider == "gpt" and .week.used == 100) then 1
				else (100 - .week.used) / ([((.week.reset // ($now + 604800)) - $now) / 3600, 1] | max) end;
			if $groups == "" then weight else
				.groups as $snapshot | $groups | split(",") | unique |
				map({key: ., value: ($snapshot[.] | weight)}) | from_entries end' <<<"$quota")"
		if [[ -n "$groups" ]]; then
			agy_groups="$raw"
			raw="$(jq 'add' <<<"$raw")"
		fi
		shares="$(jq -c --arg k "$(provider_registry_key "$provider")" --argjson raw "$raw" '. + {($k): $raw}' <<<"$shares")"
	done
	local bounded
	bounded="$(jq -c --slurpfile settings "$(_provider_draw_config)" '
		($settings[0]) as $limits |
		def max_of($k): ($limits[$k].max // 1);
		def spread($total):
			add as $sum | length as $n |
			if $n == 0 then {}
			else map_values($total * (if $sum == 0 then 1 / $n else . / $sum end)) end;
		def apply_bounds($total; $bound):
			with_entries(
				($limits[.key][$bound] // (if $bound == "max" then 1 else 0 end)) as $limit |
				select(if $bound == "max" then .value > $limit else .value < $limit end) |
				.value = $limit
			) as $fixed |
			if $fixed == {} then .
			else
				([0, $total - ($fixed | add)] | max) as $left |
				delpaths($fixed | keys | map([.])) | spread($left) | apply_bounds($left; $bound) | . + $fixed
			end;
		with_entries(select(max_of(.key) <= 0) | .value = 0) as $disabled |
		with_entries(select(max_of(.key) > 0)) |
		(if length == 0 then {}
		 elif length == 1 then map_values(1)
		 else
			spread(1) | apply_bounds(1; "max") | apply_bounds(1; "min") |
			if ((add - 1) | fabs) > 1e-12 then spread(1) else . end
		 end) + $disabled' <<<"$shares")"
	jq -c --argjson agy_groups "$agy_groups" '
		if (.gem != null) and ($agy_groups | length > 0) then
			.gem as $gem_share |
			($agy_groups | add) as $sum |
			($agy_groups | length) as $n |
			del(.gem) + ($agy_groups | with_entries(.key = "gem:\(.key)" | .value = $gem_share * (if $sum == 0 then 1 / $n else .value / $sum end)))
		else .
		end' <<<"$bounded"
}
