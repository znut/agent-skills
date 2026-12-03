#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
source "$SCRIPT_DIR/../worker-draw/state-dir.sh"
source "$SCRIPT_DIR/reap-worktree.sh"
source "$SCRIPT_DIR/../worker-draw/worker-caps.sh"

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

APPLY=0
case "${1:-}" in
	"") ;;
	--apply) APPLY=1 ;;
	*) die "usage: $0 [--apply]" ;;
esac
[ $# -le 1 ] || die "usage: $0 [--apply]"

COMMON="$(git rev-parse --git-common-dir 2>/dev/null)" || die "not inside a git repo"
ROOT="$(cd "$(dirname "$COMMON")" && pwd)"
WORKTREES_DIR="${AGENT_WORKTREES_DIR:?cleanup-worktrees: worktrees dir unresolved}"
BASE="$(git -C "$ROOT" symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main)"

MIN_AGE_SECONDS=7200

removed_worktrees=0
deleted_branches=0
skipped=0
need_human=0

PR_STATE_TSV=""
load_pr_state() {
	if ! PR_STATE_TSV="$(bgh pr list --state all --limit 800 --json number,headRefName,state \
		--jq '.[] | [.headRefName, .state] | @tsv' 2>&1)"; then
		die "gh pr list failed (need gh + bgh) — classification without PR state is guesswork: $PR_STATE_TSV"
	fi
}

pr_state_of() {
	awk -F'\t' -v b="$1" '$1==b{print $2; exit}' <<<"$PR_STATE_TSV"
}

list_worktrees() {
	git worktree list --porcelain | awk '
		function flush() { if (path != "") printf "%s\t%s\t%s\n", path, branch, reason }
		/^worktree / { flush(); path=substr($0,10); branch="DETACHED"; reason=""; next }
		/^branch refs\/heads\// { branch=substr($0,19); next }
		/^locked/ { reason=substr($0,8); if (reason == "") reason="locked"; next }
		END { flush() }
	'
}

is_ancestor_of_main() {
	git merge-base --is-ancestor "$1" "$BASE" 2>/dev/null
}

worktree_age_seconds() {
	local wt="$1" created
	created="$(stat -f %m "$wt/.git" 2>/dev/null || stat -c %Y "$wt/.git" 2>/dev/null)" || true
	[ -n "${created:-}" ] || { echo 0; return; }
	echo $(( $(date +%s) - created ))
}

worktree_run_records() {
	local primary out
	primary="$(run_record_for "$(basename "$1")")"
	[[ ! -d "$primary" ]] || printf '%s\n' "$primary"
	for out in "$RUN_RECORD_DIR"/* "$RUN_RECORD_DIR"/.external/*; do
		[[ "$out" != "$primary" && -f "$out/cwd" && "$(<"$out/cwd")" == "$1" ]] || continue
		printf '%s\n' "$out"
	done
}

has_live_run_record() {
	local out queue_pid
	while IFS= read -r out; do
		[[ ! -f "$out/done" ]] || continue
		if [[ -f "$out/native" ]] || process_matches "$out"; then return 0; fi
		queue_pid="$(cat "$out/queue-pid" 2>/dev/null)" || continue
		if [[ "$queue_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$queue_pid" 2>/dev/null; then return 0; fi
	done < <(worktree_run_records "$1")
	return 1
}

dead_worker_groups() {
	local out pid start
	while IFS= read -r out; do
		[[ -f "$out/cwd" && "$(<"$out/cwd")" == "$1" && -f "$out/agent" && -s "$out/pid-start" && ! -f "$out/queue-pid" ]] || continue
		is_worker "$(<"$out/agent")" || continue
		[[ -f "$out/done" ]] || ! process_matches "$out" || continue
		pid="$(cat "$out/pid" 2>/dev/null)" || continue
		[[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
		start="$(ps -o lstart= -p "$pid" 2>/dev/null)" || start=""
		[[ -z "$start" || "$start" == "$(<"$out/pid-start")" ]] || continue
		printf '%s ' "$pid"
	done < <(worktree_run_records "$1")
}

classify_worktree() {
	local wt="$1" branch="$2" lock_reason="$3" class dirty=0 busy=0

	[ -z "$lock_reason" ] || { echo "SKIP-LOCKED"; return; }
	[ -z "$(git -C "$wt" status --porcelain --ignored=no 2>/dev/null)" ] || dirty=1
	if [ "$(worktree_age_seconds "$wt")" -lt "$MIN_AGE_SECONDS" ]; then
		echo "SKIP-YOUNG"
		return
	fi
	if has_live_run_record "$wt"; then
		echo "SKIP-LIVE"
		return
	fi
	reap_worktree "$wt" "$([ "$APPLY" -eq 1 ] && echo --apply)" "$(dead_worker_groups "$wt")" >&2 || busy=1
	if [ "$branch" = "DETACHED" ]; then
		if is_ancestor_of_main "$(git -C "$wt" rev-parse HEAD)"; then
			class="REMOVE-ANCESTOR"
		else
			class="REPORT-NOT-ANCESTOR"
		fi
	else
		case "$(pr_state_of "$branch")" in
			OPEN) class="SKIP-OPEN-PR" ;;
			MERGED | CLOSED) class="REMOVE-CLOSED-PR" ;;
			*) if is_ancestor_of_main "$branch"; then class="REMOVE-MERGED"; else class="REPORT-NO-PR"; fi ;;
		esac
	fi
	case "$class" in
		REMOVE-*) [ "$busy" -eq 0 ] || class="SKIP-LIVE" ;;
	esac
	case "$class" in
		REMOVE-*) [ "$dirty" -eq 0 ] || class="PATCH-$class" ;;
	esac
	if [ "$dirty" -eq 1 ] && [[ "$class" != PATCH-* ]] && [[ "$class" != SKIP-* ]]; then
		class="SKIP-DIRTY"
	fi
	echo "$class"
}

write_worktree_patch() {
	local wt="$1" branch="$2" head patch_dir patch tmp file size
	local text_files=() skipped_files=()
	head="$(git -C "$wt" rev-parse HEAD)" || return 1
	patch_dir="$AGENT_STATE_DIR/abandoned-patches"
	mkdir -p "$patch_dir" || return 1
	patch="$patch_dir/$(basename "$ROOT")-$(basename "$wt")-${head:0:8}.patch"
	tmp="$patch.tmp.$$"
	while IFS= read -r -d '' file; do
		size="$(stat -f %z "$wt/$file" 2>/dev/null)" || size="$(stat -c %s "$wt/$file" 2>/dev/null)" || return 1
		if [ "$size" -lt 1048576 ] && { [ -L "$wt/$file" ] || [ ! -s "$wt/$file" ] || LC_ALL=C grep -Iq '' "$wt/$file"; }; then
			text_files+=("$file")
		else
			skipped_files+=("$file")
		fi
	done < <(git -C "$wt" ls-files --others --exclude-standard -z)
	{
		printf '# branch: %s\n# head: %s\n' "$branch" "$head"
		for file in ${skipped_files[@]+"${skipped_files[@]}"}; do
			printf '# skipped untracked (binary or >= 1 MB): %q\n' "$file"
		done
		git -C "$wt" diff HEAD --binary || return 1
		for file in ${text_files[@]+"${text_files[@]}"}; do
			(cd "$wt" && git diff --no-index -- /dev/null "$file") || [ "$?" -eq 1 ] || return 1
		done
	} >"$tmp" || { rm -f "$tmp"; return 1; }
	mv "$tmp" "$patch" || { rm -f "$tmp"; return 1; }
	printf '%s' "$patch"
}

prune_old_patches() {
	local patch cutoff=$(( $(date +%s) - 30*24*60*60 ))
	[ -d "$AGENT_STATE_DIR/abandoned-patches" ] || return 0
	while IFS= read -r -d '' patch; do
		[ "$(stat -f %m "$patch" 2>/dev/null || stat -c %Y "$patch" 2>/dev/null || echo 0)" -ge "$cutoff" ] || rm -f "$patch"
	done < <(find "$AGENT_STATE_DIR/abandoned-patches" -type f -name '*.patch' -print0)
}

has_live_process_inside() {
	local wt="$1" procs
	if ! procs="$(reap_find "$wt")"; then
		printf 'cleanup-worktrees: refusing %s — could not prove no live process inside\n' "$wt" >&2
		return 0
	fi
	[ -n "$procs" ]
}

current_lock_reason() {
	list_worktrees | awk -F'\t' -v w="$1" '$1==w{print $3; exit}'
}

remove_worktree() {
	local wt="$1" classified_lock="$2" force_dirty="${3:-0}"

	if has_live_run_record "$wt" || has_live_process_inside "$wt"; then
		return 1
	fi
	[ "$(current_lock_reason "$wt")" = "$classified_lock" ] || return 1

	if [ "$force_dirty" -eq 1 ]; then
		git worktree remove --force "$wt" 2>/dev/null && return 0
	fi
	if git worktree remove "$wt" 2>/dev/null; then
		return 0
	fi
	if git worktree list --porcelain | grep -qxF "worktree $wt"; then
		return 1
	fi
	if [ -d "$wt" ]; then
		if has_live_process_inside "$wt"; then
			return 1
		fi
		case "$wt" in
			"$WORKTREES_DIR"/*) rm -rf "$wt" ;;
			*) die "refusing rm -rf outside worktrees dir: $wt" ;;
		esac
	fi
	return 0
}

prune_merged_branches() {
	local checked_out branch

	checked_out="$(list_worktrees | cut -f2)"

	while IFS= read -r branch; do
		[ -n "$branch" ] || continue
		[ "$branch" != "${BASE#origin/}" ] || continue
		grep -qxF "$branch" <<<"$checked_out" && continue

		if [ "$APPLY" -eq 0 ]; then
			printf '%s\t%s\tWOULD-DELETE (merged into %s)\n' "$branch" "branch-merged" "$BASE"
		else
			if git branch -D "$branch" >/dev/null 2>&1; then
				printf '%s\t%s\tDELETED (merged into %s)\n' "$branch" "branch-merged" "$BASE"
			else
				printf '%s\t%s\tSKIP (branch delete failed)\n' "$branch" "branch-merged" >&2
				continue
			fi
		fi
		deleted_branches=$((deleted_branches + 1))
	done < <(git for-each-ref --merged "$BASE" refs/heads --format='%(refname:short)')
}

RUN_LOCK_DIR="$WORKTREES_DIR/.cleanup-worktrees.lock"
acquire_run_lock() {
	mkdir -p "$(dirname "$RUN_LOCK_DIR")"
	local waited=0
	while ! mkdir "$RUN_LOCK_DIR" 2>/dev/null; do
		local holder start
		holder="$(sed -n '1p' "$RUN_LOCK_DIR/pid" 2>/dev/null || true)"
		if [ -n "$holder" ]; then
			if ! ps -p "$holder" >/dev/null 2>&1; then
				rm -rf "$RUN_LOCK_DIR"
				continue
			fi
			start="$(sed -n '2p' "$RUN_LOCK_DIR/pid" 2>/dev/null || true)"
			if [ "$start" != "$(ps -o lstart= -p "$holder" 2>/dev/null)" ]; then
				rm -rf "$RUN_LOCK_DIR"
				continue
			fi
		fi
		[ "$waited" -lt 30 ] || die "another cleanup-worktrees.sh --apply is running (lock: $RUN_LOCK_DIR) — giving up after 30s"
		sleep 1
		waited=$((waited + 1))
	done
	printf '%s\n%s\n' "$$" "$(ps -o lstart= -p $$)" > "$RUN_LOCK_DIR/pid"
	trap 'rm -rf "$RUN_LOCK_DIR"' EXIT
}

main() {
	command -v gh >/dev/null || die "gh CLI not found"
	[ "$APPLY" -eq 1 ] && acquire_run_lock
	if [ "$APPLY" -eq 1 ]; then
		git -C "$ROOT" fetch origin --prune --quiet
	else
		echo "would run: git -C $ROOT fetch origin --prune"
	fi
	load_pr_state

	local prefix="WOULD-"
	[ "$APPLY" -eq 1 ] && prefix=""

	echo -e "TARGET\tCLASS\tACTION"
	local wt branch lock_reason class
	while IFS=$'\t' read -r wt branch lock_reason; do
		case "$wt" in
			"$WORKTREES_DIR"/*) ;;
			*) continue ;;
		esac

		class="$(classify_worktree "$wt" "$branch" "$lock_reason")"
		case "$class" in
			SKIP-*)
				printf '%s\t%s\t%sSKIP (%s)\n' "$wt" "$class" "$prefix" "$class"
				skipped=$((skipped + 1))
				;;
			PATCH-REMOVE-*)
				local_patch="$AGENT_STATE_DIR/abandoned-patches/$(basename "$ROOT")-$(basename "$wt")-$(git -C "$wt" rev-parse --short=8 HEAD).patch"
				if [ "$APPLY" -eq 0 ]; then
					printf '%s\t%s\tWOULD-PATCH-REMOVE (%s)\n' "$wt" "$class" "$local_patch"
					removed_worktrees=$((removed_worktrees + 1))
				elif patch_path="$(write_worktree_patch "$wt" "$branch")"; then
					if remove_worktree "$wt" "$lock_reason" 1; then
						printf '%s\t%s\tPATCH-REMOVE (%s)\n' "$wt" "$class" "$patch_path"
						removed_worktrees=$((removed_worktrees + 1))
					else
						printf '%s\t%s\tSKIP (removal refused; patch saved at %s)\n' "$wt" "$class" "$patch_path"
						skipped=$((skipped + 1))
					fi
				else
					printf '%s\t%s\tSKIP (patch write failed)\n' "$wt" "$class"
					skipped=$((skipped + 1))
				fi
				;;
			REMOVE-*)
				if [ "$APPLY" -eq 0 ]; then
					printf '%s\t%s\tWOULD-REMOVE\n' "$wt" "$class"
					removed_worktrees=$((removed_worktrees + 1))
				elif remove_worktree "$wt" "$lock_reason"; then
					printf '%s\t%s\tREMOVED\n' "$wt" "$class"
					removed_worktrees=$((removed_worktrees + 1))
				else
					printf '%s\t%s\tSKIP (removal refused, still registered — treat as live)\n' "$wt" "$class"
					skipped=$((skipped + 1))
				fi
				;;
			REPORT-*)
				printf '%s\t%s\tREPORT (needs a human)\n' "$wt" "$class"
				need_human=$((need_human + 1))
				;;
		esac
	done < <(list_worktrees)

	prune_merged_branches
	[ "$APPLY" -eq 0 ] || prune_old_patches

	echo "# remote branches: untouched — GitHub auto-deletes on merge"
	echo "summary: ${prefix}removed $removed_worktrees worktrees, ${prefix}deleted $deleted_branches branches, skipped $skipped, $need_human need a human"
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
	main
fi
