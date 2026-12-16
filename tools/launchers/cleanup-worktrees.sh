#!/usr/bin/env bash
set -euo pipefail

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

usage() {
	printf 'usage: %s [--apply | --help]\n' "$0"
	cat <<'EOF'
Run from the target checkout or one of its worktrees.
With no arguments, preview cleanup using the current remote-tracking refs.
  --apply  Refresh remote-tracking refs and carry out cleanup.
  --help   Print usage.

  AGENT_WORKTREES_DIR sets the worktrees directory.
  AGENT_WORKTREES_EXTRA_DIRS sets optional colon-separated extra worktree roots to sweep.
  AGENT_WORKTREE_UNSAVED_MAX_AGE_SECONDS sets expiry for unsaved/dirty worktrees (default 604800 = 7d).
  Apply mode locks .cleanup-worktrees.lock in that directory.
  AGENT_STATE_DIR sets the state directory. Patches go in abandoned-patches/.
  AGENT_TOOLS_HOME selects the directory holding agent.env for shared settings.
  AGENT_RUNTIME_DIR locates run-records/ for live checks.
  REAP_KEEP_PROXY=1 preserves the portless proxy during worktree process checks.
EOF
}

[ "$#" -le 1 ] || { usage >&2; exit 1; }
APPLY=0
case "${1:-}" in
	"") ;;
	--apply) APPLY=1 ;;
	--help) usage; exit 0 ;;
	*) usage >&2; exit 1 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
source "$SCRIPT_DIR/../worker-draw/state-dir.sh"
source "$SCRIPT_DIR/reap-worktree.sh"
source "$SCRIPT_DIR/../worker-draw/worker-caps.sh"

COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || die "not inside a git repo"
ROOT="$(dirname "$COMMON")"
WORKTREES_PATH="${AGENT_WORKTREES_DIR:?cleanup-worktrees: worktrees dir unresolved}"
WORKTREES_DIR="$(realpath "$WORKTREES_PATH" 2>/dev/null)" || {
	parent="$(cd "$(dirname "$WORKTREES_PATH")" && pwd -P)" || die "cannot resolve worktrees directory"
	WORKTREES_DIR="${parent%/}/$(basename "$WORKTREES_PATH")"
}
[[ "$WORKTREES_DIR" != / && ! -L "$WORKTREES_DIR" ]] || die "invalid worktrees directory"
export AGENT_WORKTREES_DIR="$WORKTREES_DIR"

EXTRA_WORKTREE_DIRS=()
if [ -n "${AGENT_WORKTREES_EXTRA_DIRS:-}" ]; then
	IFS=':' read -r -a _raw_extra <<<"$AGENT_WORKTREES_EXTRA_DIRS"
	for _dir in "${_raw_extra[@]}"; do
		[ -n "$_dir" ] || continue
		_resolved="$(realpath "$_dir" 2>/dev/null || true)"
		if [ -n "$_resolved" ] && [ "$_resolved" != / ] && [ -d "$_resolved" ]; then
			EXTRA_WORKTREE_DIRS+=("$_resolved")
		fi
	done
	unset _raw_extra _dir _resolved
fi

MIN_AGE_SECONDS=7200
UNSAVED_MAX_AGE_SECONDS="${AGENT_WORKTREE_UNSAVED_MAX_AGE_SECONDS:-604800}"

is_managed_worktree() {
	local wt="$1" extra
	case "$wt" in
		"$WORKTREES_DIR"/*) return 0 ;;
	esac
	for extra in "${EXTRA_WORKTREE_DIRS[@]}"; do
		case "$wt" in
			"$extra"/*) return 0 ;;
		esac
	done
	return 1
}

is_extra_worktree() {
	local wt="$1" extra
	for extra in "${EXTRA_WORKTREE_DIRS[@]}"; do
		case "$wt" in
			"$extra"/*) return 0 ;;
		esac
	done
	return 1
}

removed_worktrees=0
deleted_branches=0
skipped=0
need_human=0
stopped_orphans=0

list_worktrees() {
	git worktree list --porcelain | awk '
		function flush() { if (path != "") printf "%s\t%s\t%s\n", path, branch, reason }
		/^worktree / { flush(); path=substr($0,10); branch="DETACHED"; reason=""; next }
		/^branch refs\/heads\// { branch=substr($0,19); next }
		/^locked/ { reason=substr($0,8); if (reason == "") reason="locked"; next }
		END { flush() }
	'
}

load_git_refs() {
	local remotes remote has_origin=0 default_ref="" refs ref sha seen=' '
	REMOTE_REFS=()
	remotes="$(git -C "$ROOT" remote)" || die "cannot list remotes"
	while IFS= read -r remote; do
		[ -n "$remote" ] || continue
		REMOTE_REFS+=("refs/remotes/$remote/")
		[ "$remote" != origin ] || has_origin=1
		if [ "$APPLY" -eq 1 ]; then
			git -C "$ROOT" fetch --prune --quiet "$remote" || die "cannot refresh remote $remote"
		else
			printf 'would fetch and prune %s in %s\n' "$remote" "$ROOT"
		fi
	done <<<"$remotes"

	LOCAL_MAIN=refs/heads/main
	if [ "$has_origin" -eq 1 ]; then
		default_ref="$(git -C "$ROOT" symbolic-ref -q refs/remotes/origin/HEAD)" || {
			[ "$?" -eq 1 ] || die "cannot resolve origin default branch"
			default_ref=refs/remotes/origin/main
		}
		LOCAL_MAIN="refs/heads/${default_ref#refs/remotes/origin/}"
	fi
	refs="$(git -C "$ROOT" for-each-ref --format='%(refname) %(objectname)' "$LOCAL_MAIN" ${default_ref:+"$default_ref"})" ||
		die "cannot list main refs"
	MAIN_REFS=()
	BASE=""
	while read -r ref sha; do
		[ -n "$ref" ] || continue
		case "$ref" in
			"$default_ref" | "$LOCAL_MAIN")
				if [[ "$seen" != *" $sha "* ]]; then
					MAIN_REFS+=("$sha")
					seen="$seen$sha "
				fi
				;;
		esac
		[ "$ref" != "$default_ref" ] || BASE="$ref"
	done <<<"$refs"
	[ "${#MAIN_REFS[@]}" -gt 0 ] || die "no main ref found"
}

squash_in_main() (
	local main="$1" base="$2" head="$3" objects baseline_tree head_tree scratch squash cherry
	baseline_tree="$(git -C "$ROOT" rev-parse --verify "$base^{tree}")" || return 2
	head_tree="$(git -C "$ROOT" rev-parse --verify "$head^{tree}")" || return 2
	[ "$baseline_tree" != "$head_tree" ] || return 1

	objects="$(git -C "$ROOT" rev-parse --path-format=absolute --git-path objects)" || return 2
	scratch="$(mktemp -d)" || return 2
	trap 'rm -rf "$scratch"' EXIT
	export GIT_OBJECT_DIRECTORY="$scratch"
	export GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
	export GIT_AUTHOR_NAME=cleanup-worktrees GIT_COMMITTER_NAME=cleanup-worktrees
	export GIT_AUTHOR_EMAIL=cleanup-worktrees@invalid GIT_COMMITTER_EMAIL=cleanup-worktrees@invalid
	squash="$(git -C "$ROOT" commit-tree "$head_tree" -p "$base" --no-gpg-sign -m squash)" || return 2
	cherry="$(git -C "$ROOT" cherry "$main" "$squash")" || return 2
	[ "$cherry" = "- $squash" ]
)

patch_in_main() {
	local main="$1" head="$2" merges cherry base
	merges="$(git -C "$ROOT" rev-list --merges -1 "$main..$head")" || return 2
	[ -z "$merges" ] || return 1
	cherry="$(git -C "$ROOT" cherry "$main" "$head")" || return 2
	if [[ -n "$cherry" && "$cherry" != '+ '* && "$cherry" != *$'\n+ '* ]]; then
		return 0
	fi
	base="$(git -C "$ROOT" merge-base "$main" "$head")" || {
		[ "$?" -eq 1 ] && return 1
		return 2
	}
	squash_in_main "$main" "$base" "$head"
}

safe_rule() {
	local head="$1" main remotes
	for main in "${MAIN_REFS[@]}"; do
		git -C "$ROOT" merge-base --is-ancestor "$head" "$main" && { echo ANCESTOR; return 0; }
		[ "$?" -eq 1 ] || return 2
	done
	if [ "${#REMOTE_REFS[@]}" -gt 0 ]; then
		remotes="$(git -C "$ROOT" for-each-ref --contains "$head" \
			--format='%(if)%(symref)%(then)%(else)%(refname)%(end)' "${REMOTE_REFS[@]}")" || return 2
		if [[ "$remotes" == *refs/remotes/* ]]; then
			echo ON-REMOTE
			return 0
		fi
	fi
	for main in "${MAIN_REFS[@]}"; do
		patch_in_main "$main" "$head" && { echo PATCH-IN-MAIN; return 0; }
		[ "$?" -eq 1 ] || return 2
	done
	return 1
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
	local wt="$1" lock_reason="$2" age status head rule

	[ -z "$lock_reason" ] || { echo "SKIP-LOCKED"; return; }
	[ -d "$wt" ] || { echo "SKIP-MISSING"; return; }
	age="$(worktree_age_seconds "$wt")"
	if [ "$age" -lt "$MIN_AGE_SECONDS" ]; then
		echo "SKIP-YOUNG"
		return
	fi
	if has_live_run_record "$wt"; then
		echo "SKIP-LIVE"
		return
	fi
	if ! status="$(git -C "$wt" status --porcelain --untracked-files=normal --ignore-submodules=none)" ||
		! head="$(git -C "$wt" rev-parse --verify 'HEAD^{commit}')"; then
		echo SKIP-CHECK-FAILED
		return
	fi
	if rule="$(safe_rule "$head")"; then
		if ! reap_worktree "$wt" "$([ "$APPLY" -eq 1 ] && echo --apply)" "$(dead_worker_groups "$wt")" >&2; then
			echo SKIP-LIVE
		elif [ -n "$status" ]; then
			printf 'PATCH-REMOVE-%s\t%s\n' "$rule" "$head"
		else
			printf 'REMOVE-%s\t%s\n' "$rule" "$head"
		fi
	else
		if [ "$?" -ne 1 ]; then
			echo SKIP-CHECK-FAILED
		elif [ "$age" -ge "$UNSAVED_MAX_AGE_SECONDS" ]; then
			if ! reap_worktree "$wt" "$([ "$APPLY" -eq 1 ] && echo --apply)" "$(dead_worker_groups "$wt")" >&2; then
				echo SKIP-LIVE
			else
				printf 'PATCH-REMOVE-EXPIRED\t%s\n' "$head"
			fi
		elif [ -n "$status" ]; then
			echo SKIP-DIRTY
		else
			echo REPORT-UNSAVED
		fi
	fi
}

write_expired_patch() {
	local wt="$1" branch="$2" head="$3" patch_dir patch tmp base wt_tag
	patch_dir="$AGENT_STATE_DIR/abandoned-patches"
	mkdir -p "$patch_dir" || return 1
	wt_tag="$(basename "$wt")"
	if is_extra_worktree "$wt"; then
		wt_tag="$(basename "$(dirname "$wt")")-$wt_tag"
	fi
	patch="$patch_dir/$(basename "$ROOT")-${wt_tag}-${head:0:8}.expired.patch"
	tmp="$(mktemp "$patch_dir/.patch.XXXXXX")" || return 1
	base="$(git -C "$ROOT" merge-base "${MAIN_REFS[0]}" "$head" 2>/dev/null || true)"
	if ! (
		cd "$wt" || exit 1
		printf '# expired-worktree: %s\n# branch: %s\n# head: %s\n# base: %s\n' "$wt" "$branch" "$head" "${base:-none}" || exit 1
		if [ -n "$base" ] && [ "$base" != "$head" ]; then
			printf '\n# === commits (%s..%s) ===\n' "$base" "$head" || exit 1
			git diff --binary --no-ext-diff --no-textconv "$base" "$head" -- || exit 1
		fi
		printf '\n# === working tree vs HEAD ===\n' || exit 1
		git diff --binary --no-ext-diff --no-textconv "$head" -- || exit 1
	) >"$tmp"; then
		rm -f "$tmp"
		return 1
	fi
	mv "$tmp" "$patch" || { rm -f "$tmp"; return 1; }
	printf '%s' "$patch"
}

write_worktree_patch() {
	local wt="$1" branch="$2" head="$3" patch_dir patch tmp index file size
	patch_dir="$AGENT_STATE_DIR/abandoned-patches"
	mkdir -p "$patch_dir" || return 1
	patch="$patch_dir/$(basename "$ROOT")-$(basename "$wt")-${head:0:8}.patch"
	tmp="$(mktemp "$patch_dir/.patch.XXXXXX")" || return 1
	if ! (
		cd "$wt" || exit 1
		index="$(git ls-files --stage)" || exit 1
		if [[ "$index" == 160000\ * || "$index" == *$'\n'160000\ * ]]; then
			echo "cleanup-worktrees: cannot archive a dirty worktree with submodules: $wt" >&2
			exit 1
		fi
		git diff --cached --name-only -z "$head" -- | while IFS= read -r -d '' file; do
			git --literal-pathspecs diff --quiet -- "$file" || {
				printf 'cleanup-worktrees: cannot archive staged and unstaged versions of %q\n' "$file" >&2
				exit 1
			}
		done || exit 1
		printf '# branch: %s\n# head: %s\n' "$branch" "$head" || exit 1
		git diff --binary --no-ext-diff --no-textconv "$head" -- || exit 1
		git ls-files --others --exclude-standard -z | while IFS= read -r -d '' file; do
			if [ ! -f "$file" ] && [ ! -L "$file" ]; then
				printf 'cleanup-worktrees: cannot archive untracked path %q\n' "$file" >&2
				exit 1
			fi
			size="$(stat -f %z "$file" 2>/dev/null)" || size="$(stat -c %s "$file" 2>/dev/null)" || exit 1
			if [ "$size" -ge 1048576 ]; then
				printf 'cleanup-worktrees: cannot archive untracked file %q (>= 1 MB)\n' "$file" >&2
				exit 1
			fi
			git diff --no-index --binary --no-ext-diff --no-textconv -- /dev/null "$file" || [ "$?" -eq 1 ] || exit 1
		done
	) >"$tmp"; then
		rm -f "$tmp"
		return 1
	fi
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
	local wt="$1" head="$2" force_dirty="${3:-0}" lock current_head

	if has_live_run_record "$wt" || has_live_process_inside "$wt"; then
		return 1
	fi
	lock="$(current_lock_reason "$wt")" && [ -z "$lock" ] || return 1
	current_head="$(git -C "$wt" rev-parse --verify 'HEAD^{commit}')" && [ "$current_head" = "$head" ] || return 1

	if [ "$force_dirty" -eq 1 ]; then
		git worktree remove --force "$wt"
	else
		git worktree remove "$wt"
	fi
	if is_extra_worktree "$wt"; then
		rmdir "$(dirname "$wt")" 2>/dev/null || true
	fi
}

prune_merged_branches() {
	local checked_out branch merged
	[ -n "$BASE" ] || return 0

	checked_out="$(list_worktrees | cut -f2)" || return 1
	merged="$(git for-each-ref --merged "$BASE" refs/heads --format='%(refname:lstrip=2)')" || return 1

	while IFS= read -r branch; do
		[ -n "$branch" ] || continue
		[[ "$branch" != main && "refs/heads/$branch" != "$LOCAL_MAIN" ]] || continue
		grep -qxF "$branch" <<<"$checked_out" && continue

		if [ "$APPLY" -eq 0 ]; then
			printf '%s\t%s\tWOULD-DELETE (merged into %s)\n' "$branch" "branch-merged" "${BASE#refs/remotes/}"
		else
			if git branch -D -- "$branch" >/dev/null 2>&1; then
				printf '%s\t%s\tDELETED (merged into %s)\n' "$branch" "branch-merged" "${BASE#refs/remotes/}"
			else
				printf '%s\t%s\tSKIP (branch delete failed)\n' "$branch" "branch-merged" >&2
				continue
			fi
		fi
		deleted_branches=$((deleted_branches + 1))
	done <<<"$merged"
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

orphan_cwd() {
	local cwd="$1" relative top
	case "$cwd" in
		"$WORKTREES_DIR"/*) relative="${cwd#"$WORKTREES_DIR"/}" ;;
		"${WORKTREES_PATH%/}"/*) relative="${cwd#"${WORKTREES_PATH%/}"/}" ;;
		*) return 1 ;;
	esac
	top="$WORKTREES_DIR/${relative%%/*}"
	[[ ! -e "$top" && ! -L "$top" ]] || return 1
	top="${top% (deleted)}"
	[[ ! -e "$top" && ! -L "$top" ]]
}

sweep_orphan_processes() {
	local table family scan_at pid cwd start started stamp="" alive i
	local pids=() cwds=()
	scan_at="$(date +%s)"
	table="$(reap_cwd_table)" && family="$(reap_family)" || {
		echo 'cleanup-worktrees: orphan process sweep skipped (process scan failed)' >&2
		return 0
	}
	family=" $(tr '\n' ' ' <<<"$family")"
	while IFS=$'\t' read -r pid cwd; do
		[[ "$pid" =~ ^[1-9][0-9]*$ && "$family" != *" $pid "* ]] || continue
		cwd="$(printf '%b.' "$cwd")"
		cwd="${cwd%.}"
		orphan_cwd "$cwd" || continue
		if [ "$APPLY" -eq 0 ]; then
			printf 'orphan-pid\t%s\tWOULD-STOP (worktree gone, cwd %q)\n' "$pid" "$cwd"
			stopped_orphans=$((stopped_orphans + 1))
			continue
		fi
		start="$(ps -o lstart= -p "$pid" 2>/dev/null)" || continue
		started="$(reap_epoch "$start")" || continue
		[ "$started" -lt "$scan_at" ] || continue
		[ -n "$(reap_alive <<<"$pid|$start")" ] && kill -TERM "$pid" 2>/dev/null || continue
		stamp="$stamp$pid|$start"$'\n'
		pids+=("$pid")
		cwds+=("$cwd")
	done < <(awk '
		/^p[0-9]+$/ { pid = substr($0, 2) }
		/^n\// && pid && !seen[pid]++ { print pid "\t" substr($0, 2) }
	' <<<"$table")
	[ -n "$stamp" ] || return 0

	for _ in 1 2 3 4 5 6; do
		[ -n "$(reap_alive <<<"$stamp")" ] || break
		sleep 0.5
	done
	for pid in $(reap_alive <<<"$stamp"); do kill -KILL "$pid" 2>/dev/null || continue; done
	for _ in 1 2 3 4; do
		alive="$(reap_alive <<<"$stamp")"
		[ -n "$alive" ] || break
		sleep 0.5
	done
	alive=" $(tr '\n' ' ' <<<"$alive")"
	for i in "${!pids[@]}"; do
		pid="${pids[i]}"
		if [[ "$alive" == *" $pid "* ]]; then
			printf 'orphan-pid\t%s\tSTOP-FAILED (worktree gone, cwd %q)\n' "$pid" "${cwds[i]}"
		else
			printf 'orphan-pid\t%s\tSTOPPED (worktree gone, cwd %q)\n' "$pid" "${cwds[i]}"
			stopped_orphans=$((stopped_orphans + 1))
		fi
	done
}

main() {
	[ "$APPLY" -eq 1 ] && acquire_run_lock

	local prefix="WOULD-" worktrees wt branch lock_reason classification class head local_patch patch_path
	[ "$APPLY" -eq 1 ] && prefix=""

	printf 'TARGET\tCLASS\tACTION\n'
	sweep_orphan_processes
	load_git_refs
	worktrees="$(list_worktrees)" || die "cannot list worktrees"
	while IFS=$'\t' read -r wt branch lock_reason; do
		is_managed_worktree "$wt" || continue

		classification="$(classify_worktree "$wt" "$lock_reason")"
		IFS=$'\t' read -r class head <<<"$classification"
		case "$class" in
			SKIP-*)
				printf '%s\t%s\t%sSKIP (%s)\n' "$wt" "$class" "$prefix" "$class"
				skipped=$((skipped + 1))
				;;
			PATCH-REMOVE-EXPIRED)
				local_patch="$AGENT_STATE_DIR/abandoned-patches/$(basename "$ROOT")-$(basename "$wt")-${head:0:8}.expired.patch"
				if [ "$APPLY" -eq 0 ]; then
					printf '%s\t%s\tWOULD-PATCH-REMOVE (%s)\n' "$wt" "$class" "$local_patch"
					removed_worktrees=$((removed_worktrees + 1))
				elif patch_path="$(write_expired_patch "$wt" "$branch" "$head")"; then
					if remove_worktree "$wt" "$head" 1; then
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
			PATCH-REMOVE-*)
				local_patch="$AGENT_STATE_DIR/abandoned-patches/$(basename "$ROOT")-$(basename "$wt")-${head:0:8}.patch"
				if [ "$APPLY" -eq 0 ]; then
					printf '%s\t%s\tWOULD-PATCH-REMOVE (%s)\n' "$wt" "$class" "$local_patch"
					removed_worktrees=$((removed_worktrees + 1))
				elif patch_path="$(write_worktree_patch "$wt" "$branch" "$head")" ||
					{ [ "$(worktree_age_seconds "$wt")" -ge "$UNSAVED_MAX_AGE_SECONDS" ] && patch_path="$(write_expired_patch "$wt" "$branch" "$head")"; }; then
					if remove_worktree "$wt" "$head" 1; then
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
				elif remove_worktree "$wt" "$head"; then
					printf '%s\t%s\tREMOVED\n' "$wt" "$class"
					removed_worktrees=$((removed_worktrees + 1))
				else
					printf '%s\t%s\tSKIP (removal refused)\n' "$wt" "$class"
					skipped=$((skipped + 1))
				fi
				;;
			REPORT-*)
				printf '%s\t%s\tREPORT (needs a human)\n' "$wt" "$class"
				need_human=$((need_human + 1))
				;;
		esac
	done <<<"$worktrees"

	prune_merged_branches || echo 'cleanup-worktrees: local branch prune skipped (Git check failed)' >&2
	if [ "$APPLY" -eq 1 ]; then
		git -C "$ROOT" worktree prune || true
		prune_old_patches
	fi

	echo "summary: ${prefix}removed $removed_worktrees worktrees, ${prefix}deleted $deleted_branches branches, ${prefix}stopped $stopped_orphans orphan processes, skipped $skipped, $need_human need a human"
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
	main
fi
