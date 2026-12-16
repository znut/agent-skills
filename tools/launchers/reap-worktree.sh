
reap_set_self() {
	local f
	if [ -n "${BASHPID:-}" ]; then
		REAP_SELF="$BASHPID"
		return 0
	fi
	f="$(mktemp)" || return 1
	sh -c 'echo "$PPID"' >"$f"
	REAP_SELF="$(cat "$f")"
	rm -f "$f"
	[ -n "$REAP_SELF" ]
}

reap_cwd_table() {
	local err out self_cwd rc
	reap_set_self || { echo 'reap-worktree: cannot read own pid' >&2; return 1; }
	self_cwd="$(pwd -P)"
	err="$(mktemp)" || return 1
	if out="$(perl -e 'alarm 10; exec @ARGV' lsof -d cwd -n -P -Fpn 2>"$err")"; then
		rc=0
	else
		rc=$?
	fi
	if [ "$rc" -ne 0 ] || [ -s "$err" ]; then
		printf 'reap-worktree: lsof probe failed (exit %s): %s\n' "$rc" "$(tr '\n' ' ' <"$err")" >&2
		rm -f "$err"
		return 1
	fi
	rm -f "$err"
	if ! awk -v pid="$REAP_SELF" -v w="$self_cwd" '
		/^p[0-9]+$/ { caller = (substr($0, 2) == pid) }
		/^n\// && caller && substr($0, 2) == w { found = 1 }
		END { exit !found }
	' <<<"$out"; then
		printf 'reap-worktree: lsof probe table missing its own caller (pid %s) — partial scan\n' "$REAP_SELF" >&2
		return 1
	fi
	printf '%s\n' "$out"
}

reap_find() {
	local wt="$1" real table procs hits
	[ -n "$wt" ] && real="$(cd "$wt" 2>/dev/null && pwd -P)" || { printf 'reap-worktree: cannot resolve "%s"\n' "$wt" >&2; return 1; }
	table="$(reap_cwd_table)" || return 1
	procs="$(ps -axww -o pid=,command=)" || { echo 'reap-worktree: ps failed' >&2; return 1; }
	hits="$(printf '%s\n--ps--\n%s\n' "$table" "$procs" | awk -v w="$real" -v keep_proxy="${REAP_KEEP_PROXY:-}" '
		$0 == "--ps--" { ps = 1; next }
		!ps && /^p[0-9]+$/ { pid = substr($0, 2); next }
		!ps && /^n\// { cwd = substr($0, 2); if (cwd == w || index(cwd, w "/") == 1) hit[pid] = 1; next }
		!ps { next }
		{
			cmd = $0
			sub(/^ *[0-9]+ +/, "", cmd)
			line[$1] = cmd
			if (index($2, w "/") == 1 || index($3, w "/") == 1) hit[$1] = 1
		}
		END { for (p in hit) if ((p in line) && !(keep_proxy && line[p] ~ /portless[^ ]* proxy start/)) printf "%s\t%s\n", p, line[p] }
	')" || { echo 'reap-worktree: process match failed' >&2; return 1; }
	[ -z "$hits" ] || sort -n <<<"$hits"
}

reap_family() {
	local snapshot
	reap_set_self || { echo 'reap-worktree: cannot read own pid' >&2; return 1; }
	snapshot="$(ps -axww -o pid=,ppid=)" || { echo 'reap-worktree: ps failed' >&2; return 1; }
	awk -v me="$REAP_SELF" '
		{ pp[$1] = $2 }
		END {
			for (p = me; p > 1 && !(p in fam); p = pp[p]) fam[p] = 1
			desc[me] = 1
			do {
				n = 0
				for (c in pp) if (!(c in desc) && (pp[c] in desc)) { desc[c] = 1; fam[c] = 1; n++ }
			} while (n)
			for (p in fam) print p
		}' <<<"$snapshot"
}

reap_held() {
	local pids snapshot
	pids="$(cut -f1 | tr '\n' ' ')"
	snapshot="$(ps -axww -o pid=,ppid=,pgid=,command=)" || { echo 'reap-worktree: ps failed' >&2; return 1; }
	awk -v inside="$pids" -v dead_groups=" ${1:-} " '
		{
			ppid[$1] = $2
			n = split($4, w, "/")
			held[$1] = ($4 ~ /^-/ || (w[n] ~ /^(claude|codex|antigravity|pi)$/ && !index(dead_groups, " " $3 " ")))
			cmd[$1] = $0
			sub(/^ *[0-9]+ +[0-9]+ +[0-9]+ +/, "", cmd[$1])
		}
		END {
			k = split(inside, ids, " ")
			for (i = 1; i <= k; i++)
				for (p = ids[i]; p > 1 && (p in ppid); p = ppid[p])
					if (held[p]) { print "pid " ids[i] " (under pid " p ": " substr(cmd[p], 1, 60) ")"; break }
		}' <<<"$snapshot"
}

reap_strangers() {
	local pid cmd
	while IFS=$'\t' read -r pid cmd; do
		[ -z "$pid" ] || [[ "$1" == *" $pid "* ]] || printf '%s\t%s\n' "$pid" "$cmd"
	done
}

reap_epoch() {
	date -j -f '%a %b %e %T %Y' "$1" +%s 2>/dev/null || date -d "$1" +%s 2>/dev/null
}

reap_alive() {
	local pid start
	while IFS='|' read -r pid start; do
		[ -z "$pid" ] || [ "$(ps -o lstart= -p "$pid" 2>/dev/null)" != "$start" ] || printf '%s\n' "$pid"
	done
}

reap_worker_run() {
	is_worker "$1" && [[ -z "$3" ]] || return 0
	local lib
	lib="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
	(cd "$2" && source "$lib/../worker-draw/state-dir.sh" && REAP_KEEP_PROXY=1 reap_worktree "$2" --apply) > /dev/null 2>&1 || true
}

reap_worktree() {
	local wt="$1" apply=0 root real found held fam strangers pid cmd start started scan_at stamp="" cand="" left=0 verb=WOULD-STOP
	[ "${2:-}" != --apply ] || { apply=1; verb=STOP; }
	[ -n "${AGENT_WORKTREES_DIR:-}" ] && root="$(cd "$AGENT_WORKTREES_DIR" 2>/dev/null && pwd -P)" \
		|| { echo 'reap-worktree: worktrees dir unresolved — nothing stopped' >&2; return 1; }
	[ -n "$wt" ] && real="$(cd "$wt" 2>/dev/null && pwd -P)" || { printf 'reap-worktree: cannot resolve "%s" — nothing stopped\n' "$wt" >&2; return 1; }
	local allowed=0 extra extra_real
	if [ "$(dirname "$real")" = "$root" ]; then
		allowed=1
	elif [ -n "${AGENT_WORKTREES_EXTRA_DIRS:-}" ]; then
		IFS=':' read -r -a _extra_dirs <<<"$AGENT_WORKTREES_EXTRA_DIRS"
		for extra in "${_extra_dirs[@]}"; do
			[ -n "$extra" ] || continue
			extra_real="$(cd "$extra" 2>/dev/null && pwd -P)" || continue
			case "$real" in
				"$extra_real"/*) allowed=1; break ;;
			esac
		done
		unset _extra_dirs
	fi
	[ "$allowed" -eq 1 ] || { printf 'reap-worktree: %s is not directly under %s — nothing stopped\n' "$real" "$root" >&2; return 1; }

	scan_at="$(date +%s)"
	found="$(reap_find "$real")" || return 1
	[ -n "$found" ] || return 0
	fam="$(reap_family)" || return 1
	fam=" $(tr '\n' ' ' <<<"$fam")"
	strangers="$(reap_strangers "$fam" <<<"$found")"
	held="$(reap_held "${3:-}" <<<"$strangers")" || return 1
	[ -z "$held" ] || { printf 'reap-worktree: %s is in use by a session — nothing stopped:\n%s\n' "$real" "$held" >&2; return 1; }
	while IFS=$'\t' read -r pid cmd; do
		if [[ "$fam" == *" $pid "* ]]; then
			printf 'reap-worktree: pid %s stays (this process or its parents): %s\n' "$pid" "${cmd:0:100}" >&2
			left=1
			continue
		fi
		start="$(ps -o lstart= -p "$pid" 2>/dev/null)"
		[ -n "$start" ] || continue
		started="$(reap_epoch "$start")"
		if [ -z "$started" ] || [ "$started" -ge "$scan_at" ]; then
			printf 'reap-worktree: pid %s stays (started at or after the scan): %s\n' "$pid" "${cmd:0:100}" >&2
			left=1
			continue
		fi
		cand="$cand $pid"
		stamp="$stamp$pid|$start"$'\n'
		cmd="${cmd//$real\//./}"
		printf '%s\tPROCESS\t%s pid %s: %s\n' "$real" "$verb" "$pid" "${cmd:0:110}"
	done <<<"$found"
	[ "$apply" -eq 1 ] && [ -n "$cand" ] || return "$left"

	for pid in $(reap_alive <<<"$stamp"); do kill -TERM "$pid" 2>/dev/null || true; done
	for _ in 1 2 3 4 5 6; do
		[ -n "$(reap_alive <<<"$stamp")" ] || break
		sleep 0.5
	done
	for pid in $(reap_alive <<<"$stamp"); do kill -KILL "$pid" 2>/dev/null || true; done
	for _ in 1 2 3 4; do
		found="$(reap_find "$real")" || return 1
		strangers="$(reap_strangers "$fam" <<<"$found")"
		[ -n "$strangers" ] || return "$left"
		sleep 0.5
	done
	printf 'reap-worktree: still running inside %s:\n%s\n' "$real" "$strangers" >&2
	return 1
}

reap_workspace_pids() {
	local workspace="$1" cwd_table pids pid executable
	cwd_table="$(lsof -a -u "$(id -u)" -d cwd -n -P -Fpn)" || return 1
	awk -v w="$workspace" '
		/^p/ { pid = substr($0, 2) }
		/^n/ { path = substr($0, 2); if (path == w || index(path, w "/") == 1) print pid }
	' <<<"$cwd_table" || return 1
	pids="$(ps -U "$(id -un)" -o pid=)" || return 1
	if [ "$(uname -s)" = Darwin ]; then
		/usr/bin/ruby -rfiddle -e '
			path_for = Fiddle::Function.new(Fiddle::Handle::DEFAULT["proc_pidpath"],
				[Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
			workspace = ARGV.fetch(0)
			buffer = "\0" * 4096
			STDIN.each_line do |line|
				pid = line.to_i
				next unless path_for.call(pid, buffer, buffer.bytesize) > 0
				puts pid if buffer.split("\0", 2).first.start_with?(workspace + "/")
			end
		' "$workspace" <<<"$pids"
	else
		for pid in $pids; do
			executable="$(readlink "/proc/$pid/exe" 2>/dev/null)" || continue
			[[ "$executable" != "$workspace/"* ]] || printf '%s\n' "$pid"
		done
	fi
}

reap_workspace() (
	local workspace pass family matches pid
	[ -n "${1:-}" ] && workspace="$(cd "$1" && pwd -P)" && [ "$workspace" != / ] || return 1
	cd / || return 1
	for pass in 1 2 3 4 5 6; do
		family="$(reap_family)" || return 1
		matches="$(reap_workspace_pids "$workspace")" || return 1
		matches="$(awk 'NR == FNR { keep[$1] = 1; next } $1 ~ /^[1-9][0-9]*$/ && !keep[$1] && !seen[$1]++' \
			<(printf '%s\n' "$family") <(printf '%s\n' "$matches"))" || return 1
		if [ -z "$matches" ]; then
			printf 'reap-workspace: nothing left running in %s\n' "$workspace"
			return 0
		fi
		if [ "$pass" -eq 6 ]; then
			printf 'reap-workspace: processes still running in %s:\n%s\n' "$workspace" "$matches" >&2
			return 1
		fi
		for pid in $matches; do
			printf 'reap-workspace: stopping pid %s\n' "$pid"
			kill -KILL "$pid" 2>/dev/null || true
		done
		sleep 1
	done
)
