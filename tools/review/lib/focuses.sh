valid_review_focus() {
	[[ "$1" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]]
}

review_focuses() {
	local base="$1" head="$2" rows row focus pathspec
	if [[ -f scripts/review-focuses.sh ]]; then
		rows=$(bash scripts/review-focuses.sh "$base" "$head") || return 1
	else
		rows=code
	fi
	while IFS= read -r row; do
		[[ -n "$row" ]] || continue
		focus=${row%%$'\t'*}
		pathspec=.
		if [[ "$row" == *$'\t'* ]]; then
			pathspec=${row#*$'\t'}
		fi
		if ! valid_review_focus "$focus" || [[ -z "$pathspec" || "$pathspec" == *$'\t'* ]]; then
			printf 'error: invalid review focus row: %s\n' "$row" >&2
			return 1
		fi
		printf '%s\t%s\n' "$focus" "$pathspec"
	done <<< "$rows"
}

review_focus_names() {
	awk -F '\t' 'NF && !seen[$1]++ { print $1 }'
}

review_focus_diff() {
	local base="$1" head="$2" wanted="$3" rows="$4" focus pathspec
	local pathspecs=()
	while IFS=$'\t' read -r focus pathspec; do
		[[ "$focus" != "$wanted" ]] || pathspecs+=("$pathspec")
	done <<< "$rows"
	[[ "${#pathspecs[@]}" -gt 0 ]] || return 1
	git diff --no-ext-diff --no-textconv --no-renames --end-of-options "$base...$head" -- "${pathspecs[@]}"
}
