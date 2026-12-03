#!/usr/bin/env bash
set -euo pipefail

input=$(cat)

case "$input" in
	*"run_in_background"*) ;;
	*) exit 0 ;;
esac

allow() { exit 0; }

in_linked_worktree() {
	local dir=$1 out gitdir common
	case "$dir" in /*) ;; *) return 1 ;; esac
	[ -d "$dir" ] || return 1
	out=$(git -C "$dir" rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null) || return 1
	gitdir=${out%%$'\n'*}
	common=${out#*$'\n'}
	[ -n "$gitdir" ] && [ -n "$common" ] && [ "$gitdir" != "$common" ]
}

parsed=$(bun --config=/dev/null --no-env-file -e '
let d = "";
process.stdin.on("data", (c) => { d += c });
process.stdin.on("end", () => {
	let j;
	try { j = JSON.parse(d) } catch { process.exit(0) }
	j = (j && typeof j === "object") ? j : {};
	const ti = j.tool_input || {};
	const isBg = ti.run_in_background === true;
	const cmd = String(ti.command || "").trim();
	const isWatchLane = /^(?:(?:bash|sh)\s+scripts\/watch-lane\.sh|watch-lane)(\s+[A-Za-z0-9_-]+)*\s*$/.test(cmd);
	const cls = isBg ? (isWatchLane ? "watch-lane" : "true") : "false";
	process.stdout.write(cls + "\n" + String(j.cwd || ""));
});
' <<<"$input") || allow

class=""
call_cwd=""
{ IFS= read -r class || true; IFS= read -r call_cwd || true; } <<<"$parsed"

[ "$class" = "watch-lane" ] && allow
[ "$class" = "true" ] || allow

in_linked_worktree "$call_cwd" || allow

cat >&2 <<'EOF2'
worker-bg-guard: run_in_background:true denied in a pipeline worktree.
Run it FOREGROUND with an explicit 600000ms timeout on the same Bash call. If
the harness backgrounds it anyway, wait on its output file with a foreground
until-loop — never on a completion notification (.agent/worker-conventions.md
§External waits). The one exception: watch-lane <role> [pr#...].
EOF2
exit 2
