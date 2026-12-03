#!/usr/bin/env bash

review_default_ref() {
	local cwd="$1" ref
	if ref=$(git -C "$cwd" symbolic-ref -q refs/remotes/origin/HEAD); then
		printf '%s\n' "$ref"
		return
	fi
	for ref in refs/remotes/origin/main refs/remotes/origin/master refs/heads/main refs/heads/master; do
		if git -C "$cwd" show-ref --verify --quiet "$ref"; then
			printf '%s\n' "$ref"
			return
		fi
	done
	return 1
}

review_target() {
	local cwd="$1" branch="$2" result default target remote
	default=$(review_default_ref "$cwd") || return 1
	target=${default#refs/heads/}
	target=${target#refs/remotes/origin/}
	remote=$(git -C "$cwd" remote get-url origin 2>/dev/null || true)
	case "$remote" in
		https://github.com/* | git@github.com:* | ssh://git@github.com/*) ;;
		*) printf '%s\n' "$target"; return ;;
	esac
	if [[ -n "$branch" ]]; then
		if result=$(cd "$cwd" && gh pr view "$branch" --json baseRefName,state 2>&1); then
			if [[ "$(jq -r '.state' <<< "$result")" == OPEN ]]; then
				target=$(jq -er '.baseRefName' <<< "$result") || return 1
			fi
		elif [[ "$result" != "no pull requests found for branch "* ]]; then
			printf 'error: cannot resolve PR base: %s\n' "$result" >&2
			return 1
		fi
	fi
	printf '%s\n' "$target"
}

review_base() {
	local cwd="$1" sha="$2" branch="$3" target="${4:-}" origin_mb="" local_mb="" default
	if [[ -n "${BRANCH_BASE:-}" ]]; then
		git -C "$cwd" rev-parse --verify --end-of-options "${BRANCH_BASE}^{commit}"
		return
	fi
	if [[ -z "$target" ]]; then
		target=$(review_target "$cwd" "$branch") || return 1
	fi
	if git -C "$cwd" show-ref --verify --quiet "refs/remotes/origin/$target"; then
		origin_mb=$(git -C "$cwd" merge-base "refs/remotes/origin/$target" "$sha")
	fi
	default=$(review_default_ref "$cwd") || return 1
	if [[ "$default" != "refs/remotes/origin/$target" ]] && git -C "$cwd" show-ref --verify --quiet "refs/heads/$target"; then
		local_mb=$(git -C "$cwd" merge-base "refs/heads/$target" "$sha")
	fi
	if [[ -n "$origin_mb" && -n "$local_mb" ]]; then
		if git -C "$cwd" merge-base --is-ancestor "$origin_mb" "$local_mb"; then
			printf '%s\n' "$local_mb"
		else
			printf '%s\n' "$origin_mb"
		fi
		return
	fi
	[[ -n "${origin_mb:-$local_mb}" ]] && printf '%s\n' "${origin_mb:-$local_mb}"
}
