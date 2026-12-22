#!/usr/bin/env bash
set -euo pipefail

here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
source "$here/../worker-draw/state-dir.sh"

if [ "$#" -eq 0 ]; then
	mode=hook
	input=$(cat)
	requested=$(bun --config=/dev/null --no-env-file -e '
	let d="";
	process.stdin.on("data",c=>d+=c).on("end",()=>{
		let j;
		try { j = JSON.parse(d) } catch(e) { process.stderr.write("worktree-create: bad hook input JSON: "+e+"\n"); process.exit(1) }
		j = (j && typeof j === "object") ? j : {};
		const p = j.worktree_path || j.worktreePath || j.path || j.worktree_name || j.worktreeName || j.name || "";
		process.stdout.write(String(p));
	})' <<<"$input")

	if [ -n "$requested" ]; then
		name=$(basename "$requested")
	else
		name="agent-$(date +%s)-$$"
		log_dir="$AGENT_RUNTIME_DIR"
		mkdir -p "$log_dir"
		printf '%s\n' "$input" > "$log_dir/worktree-create-last-input.json"
		echo "worktree-create: no path/name field in hook input — using generated name $name (payload logged to $log_dir/worktree-create-last-input.json)" >&2
	fi
elif [ "$#" -eq 4 ] && [ "$1" = --name ] && [ "$3" = --harness ] && [ "$4" = codex ]; then
	mode=codex
	name="$2"
	case "$name" in ""|.|..|-*|*/*|*[!A-Za-z0-9._-]*) echo "worktree-create: invalid Codex worktree name" >&2; exit 2 ;; esac
else
	echo "usage: $0 --name <name> --harness codex; or hook JSON on stdin" >&2
	exit 2
fi

common=$(git rev-parse --path-format=absolute --git-common-dir)
primary=$(cd "$(dirname "$common")" && pwd -P)
target_root="${AGENT_WORKTREES_DIR:?worktree-create: worktrees dir unresolved (run inside a git checkout)}"
case "$target_root" in /*) ;; *) echo "worktree-create: worktrees_dir must be absolute" >&2; exit 2 ;; esac
if [ -d "$target_root" ]; then target_root=$(cd "$target_root" && pwd -P)
else target_root="$(cd "$(dirname "$target_root")" && pwd -P)/$(basename "$target_root")"; fi
[ "$target_root" != / ] || { echo "worktree-create: worktrees_dir cannot be /" >&2; exit 2; }
case "$target_root/" in "$primary/"*) echo "worktree-create: worktrees_dir must be outside the primary checkout" >&2; exit 2 ;; esac
mkdir -p "$target_root"
wt="$target_root/$name"

base=$(git -C "$primary" symbolic-ref -q --short refs/remotes/origin/HEAD || true)
if [ -z "$base" ] && git -C "$primary" show-ref -q refs/remotes/origin/main; then
	base=origin/main
fi
[ "$mode" != codex ] || [ -n "$base" ] || { echo "worktree-create: fetched default branch is missing" >&2; exit 2; }
[ -n "$base" ] || git rev-parse -q --verify HEAD > /dev/null || { echo "worktree-create: this repo has no commits yet; make a first commit, then try again" >&2; exit 1; }
if [ "$mode" = codex ]; then
	mkdir -p "$RUN_RECORD_DIR/$name"
	source "$here/../worker-draw/worker-caps.sh"
	owner="$(worker_owner_session)"
	queued=""
	while :; do
		acquire_draw_lock
		worker_capacity codex "$owner"
		require_free_record "$RUN_RECORD_DIR/$name"
		[ -n "$busy" ] || break
		[ -n "$queued" ] || { worker_queued 2> "$RUN_RECORD_DIR/$name/admission"; cat "$RUN_RECORD_DIR/$name/admission" >&2; }
		queued=1
		release_draw_lock
		sleep 5
	done
	rm -f "$RUN_RECORD_DIR/$name/pid" "$RUN_RECORD_DIR/$name/pid-start" "$RUN_RECORD_DIR/$name/queue-pid" "$RUN_RECORD_DIR/$name/provider" "$RUN_RECORD_DIR/$name/agent"
	printf '%s\n' "$owner" > "$RUN_RECORD_DIR/$name/owner-session"
	printf '{"provider":"codex"}\n' > "$RUN_RECORD_DIR/$name/native"
	admit_native "$RUN_RECORD_DIR/$name" codex
	release_draw_lock
fi
if ! git worktree add --detach "$wt" ${base:+"$base"} >&2; then
	[ "$mode" != codex ] || touch "$RUN_RECORD_DIR/$name/done"
	exit 1
fi

setup="$HOME/.config/$(basename "$primary")/worktree-setup.sh"
if [ -f "$setup" ]; then
	(cd "$wt" && bash "$setup" "$wt" "$primary" >&2) || echo "worktree-create: $setup failed in $wt" >&2
fi

echo "$wt"
