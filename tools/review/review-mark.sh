#!/usr/bin/env bash
set -euo pipefail
script_dir=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
source "$script_dir/lib/review-base.sh"
source "$script_dir/lib/focuses.sh"
cd "$(git rev-parse --show-toplevel)"

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

if [ $# -ne 1 ]; then
	printf 'usage: [BRANCH_BASE=<ref-or-sha>] %s <branch>\n' "$0" >&2
	exit 1
fi
branch="$1"

if [ -z "$branch" ]; then
	die "branch name is empty"
fi
case "$branch" in
	*..*) die "branch name contains \"..\"" ;;
	/*|-*) die "branch name starts with \"/\" or \"-\"" ;;
	*[[:space:]]*) die "branch name contains whitespace" ;;
esac
if ! git check-ref-format --branch "$branch" >/dev/null 2>&1; then
	die "\"$branch\" is not a valid branch name (git check-ref-format)"
fi

if ! git rev-parse --verify "refs/heads/$branch" >/dev/null 2>&1; then
	die "\"$branch\" does not resolve to a local branch (refs/heads/$branch not found)"
fi
sha=$(git rev-parse --verify --end-of-options "refs/heads/${branch}^{commit}") || exit 1

pr_target=""
if [ -n "${BRANCH_BASE:-}" ]; then
	base=$(review_base "." "$sha" "$branch") || die "cannot resolve review base for \"$branch\""
	if git show-ref --verify --quiet "refs/heads/$BRANCH_BASE"; then
		pr_target="$BRANCH_BASE"
	fi
else
	pr_target=$(review_target "." "$branch") || die "cannot resolve review base for \"$branch\""
	base=$(review_base "." "$sha" "$branch" "$pr_target") || die "cannot resolve review base for \"$branch\""
fi

focus_rows=$(review_focuses "$base" "$sha") || die "review-focuses.sh failed for $base..$sha"
focuses=$(review_focus_names <<< "$focus_rows")

if git diff --quiet --end-of-options "$base...$sha" --; then
	die "the delta from $base to $sha is empty — nothing to mark"
fi

common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
verdict_dir="$common_dir/.review-verdicts"
dest="$common_dir/.review-gate"
marker="$dest/${branch//\//__}"
marker_base="${marker}.base"

has_code() {
	local classified
	classified=$(review_focuses "$1" "$2") || die "review-focuses.sh failed for $1..$2"
	grep -qx code < <(review_focus_names <<< "$classified")
}

patch_id() {
	local out
	out=$(git diff --no-ext-diff --no-renames --binary "$1" "$2" | git patch-id --verbatim) || return 1
	[ -n "$out" ] || return 1
	printf '%s\n' "${out%% *}"
}

has_code_pass_verdict() {
	local verdict_file="$verdict_dir/$1-$2-code.md"
	[ -f "$verdict_file" ] && [ "$(head -n1 "$verdict_file")" = PASS ]
}

candidate_old_bases() {
	local old_sha="$1" candidate=""
	{
		if [ -f "$marker_base" ]; then
			candidate=$(head -n1 "$marker_base" 2>/dev/null || true)
			if [ -n "$candidate" ] &&
				git rev-parse --verify --end-of-options "${candidate}^{commit}" >/dev/null 2>&1 &&
				git merge-base --is-ancestor "$candidate" "$old_sha"; then
				printf '%s\n' "$candidate"
			fi
		fi
		if [ -n "$pr_target" ] && [ "$(review_default_ref . || true)" != "refs/remotes/origin/$pr_target" ]; then
			candidate=$(git rev-parse --verify --quiet "refs/remotes/origin/${pr_target}^{commit}" 2>/dev/null || true)
			if [ -n "$candidate" ] && git merge-base --is-ancestor "$candidate" "$old_sha"; then
				printf '%s\n' "$candidate"
			fi
			while IFS= read -r candidate; do
				[ -n "$candidate" ] || continue
				if git merge-base --is-ancestor "$candidate" "$old_sha"; then
					printf '%s\n' "$candidate"
					break
				fi
			done < <(git reflog show --format=%H "refs/heads/$pr_target" 2>/dev/null || true)
		fi
		git merge-base "$old_sha" "$base" 2>/dev/null || true
	} | awk '!seen[$0]++'
}

matches_old_patch() {
	local old_sha="$1" old_base="$2" old_pid new_tip new_pid
	[ -n "$old_base" ] || return 1
	old_pid=$(patch_id "$old_base" "$old_sha") || return 1
	for new_tip in "${new_tips[@]}"; do
		new_pid=$(patch_id "$base" "$new_tip") || continue
		if [ "$new_pid" = "$old_pid" ]; then
			return 0
		fi
	done
	return 1
}

matches_any_old_base() {
	local old_sha="$1" old_base
	while IFS= read -r old_base; do
		[ -n "$old_base" ] || continue
		if has_code_pass_verdict "$old_sha" "$old_base" && matches_old_patch "$old_sha" "$old_base"; then
			return 0
		fi
	done < <(candidate_old_bases "$old_sha")
	return 1
}

preserved_code_pass() {
	local new_tips=("$sha") c p1 old_base old_sha marked_sha=""
	while IFS= read -r c; do
		[ -n "$c" ] && [ "$c" != "$sha" ] || continue
		if has_code "$c" "$sha"; then
			break
		fi
		new_tips+=("$c")
	done <<< "$ancestors"

	if [ -n "$code_pass" ]; then
		old_base=$(git merge-base "$code_pass" "$base" 2>/dev/null || true)
		if matches_old_patch "$code_pass" "$old_base"; then
			printf '%s\n' "$code_pass"
			return 0
		fi
		for c in "${new_tips[@]}"; do
			git rev-parse --verify --quiet "${c}^2" >/dev/null || continue
			p1=$(git rev-parse --verify --quiet "${c}^1" 2>/dev/null || true)
			[ -n "$p1" ] || continue
			if git merge-base --is-ancestor "$code_pass" "$p1" && ! has_code "$code_pass" "$p1"; then
				old_base=$(git merge-base "$p1" "$base" 2>/dev/null || true)
				if matches_old_patch "$p1" "$old_base"; then
					printf '%s\n' "$p1"
					return 0
				fi
			fi
		done
	fi

	if [ -f "$marker" ]; then
		marked_sha=$(head -n1 "$marker" 2>/dev/null || true)
		if [ -n "$marked_sha" ] &&
			git rev-parse --verify --end-of-options "${marked_sha}^{commit}" >/dev/null 2>&1; then
			old_base="$(head -n1 "$marker_base" 2>/dev/null || true)"
			if { [ -n "$old_base" ] && git merge-base --is-ancestor "$old_base" "$marked_sha" &&
				matches_old_patch "$marked_sha" "$old_base"; } || matches_any_old_base "$marked_sha"; then
				printf '%s\n' "$marked_sha"
				return 0
			fi
		fi
	fi

	while IFS= read -r old_sha; do
		[ -n "$old_sha" ] || continue
		[ "$old_sha" != "$marked_sha" ] || continue
		if matches_any_old_base "$old_sha"; then
			printf '%s\n' "$old_sha"
			return 0
		fi
	done < <(
		{
			git rev-parse --verify --quiet "refs/remotes/origin/${branch}^{commit}" 2>/dev/null || true
			git reflog show --format=%H "refs/heads/$branch" 2>/dev/null || true
		} | awk '!seen[$0]++'
	)
	return 1
}

ancestors=$(git rev-list --topo-order "$sha" "^$base")
code_pass=""
while IFS= read -r commit; do
	compgen -G "$verdict_dir/$commit-*-code.md" > /dev/null || continue
	commit_base="$(git merge-base "$commit" "$base")" || continue
	if has_code_pass_verdict "$commit" "$commit_base"; then
		code_pass="$commit"
		break
	fi
done <<< "$ancestors"

reviewed="${code_pass:-$base}"
carried_from=""
if [ "$code_pass" != "$sha" ] &&
	{ [ -n "$code_pass" ] || grep -qx code <<< "$focuses"; } &&
	has_code "$reviewed" "$sha" &&
	! carried_from=$(preserved_code_pass); then
	unreviewed=()
	commits=$(git rev-list --topo-order --parents "$sha" "^$reviewed" "^$base")
	while read -r commit parent _; do
		[ -n "$commit" ] || continue
		if has_code "${parent:-$base}" "$commit"; then
			unreviewed+=("${commit:0:12}")
		fi
	done <<< "$commits"
	if [ "${#unreviewed[@]}" -eq 0 ]; then
		unreviewed+=("${sha:0:12}")
	fi
	die "cannot mark \"$branch\" @ $sha: unreviewed code commits after ${code_pass:-base $base}: ${unreviewed[*]}"
fi

while IFS= read -r focus; do
	[[ -n "$focus" && "$focus" != code ]] || continue
	[[ " ${AGENT_REVIEW_ADVISORY_FOCUSES:-} " != *" $focus "* ]] || continue
	file="$verdict_dir/$sha-$base-$focus.md"
	[[ -f "$file" && "$(head -n1 "$file")" == PASS ]] ||
		die "cannot mark \"$branch\" @ $sha: missing $focus PASS for $base..$sha"
done <<< "$focuses"

mkdir -p "$dest"
printf '%s\n' "$sha" > "$marker"
printf '%s\n' "$base" > "$marker_base"
bash "$script_dir/../launchers/model-runs.sh" review "$branch" "$carried_from" "$base"

printf 'marked %s @ %s -> %s\n' "$branch" "$sha" "$marker"
