#!/usr/bin/env bash
set -euo pipefail

input=$(cat)

case "$input" in
	*"reset --hard"*) ;;
	*) exit 0 ;;
esac

allow() { exit 0; }

parsed=$(bun --config=/dev/null --no-env-file -e '
let d = "";
process.stdin.on("data", (c) => { d += c });
process.stdin.on("end", () => {
	let j;
	try { j = JSON.parse(d) } catch { process.exit(0) }
	j = (j && typeof j === "object") ? j : {};
	const cmd = (j.tool_input && j.tool_input.command) || ""
	const cwd = j.cwd || ""
	process.stdout.write(cmd.replace(/\n/g, " ") + "\t" + cwd)
})' <<<"$input") || allow

cmd="${parsed%%$'\t'*}"
cwd="${parsed#*$'\t'}"

[ -n "$cmd" ] || allow
[[ "$cmd" == *"RESET_GUARD_SKIP=1"* ]] && allow

if [[ "$cmd" =~ reset[[:space:]]+--hard[[:space:]]+origin/([A-Za-z0-9._/-]+) ]]; then
	branch="${BASH_REMATCH[1]}"
else
	allow
fi

[ -n "$cwd" ] || cwd="$PWD"

git -C "$cwd" rev-parse --is-inside-work-tree >/dev/null 2>&1 || allow
git -C "$cwd" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null 2>&1 || allow
git -C "$cwd" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null 2>&1 || allow

unpushed=$(git -C "$cwd" log "$branch" --not "origin/$branch" --oneline 2>/dev/null) || allow

[ -n "$unpushed" ] || allow

printf '⛔ reset-guard: "%s" has unpushed local commits — reset --hard would eat them silently:\n%s\n' \
	"$branch" "$unpushed" >&2
printf 'Reconcile first — push it, cherry-pick it elsewhere, or explicitly abandon it:\n' >&2
printf '  1. push:         git push origin %s\n' "$branch" >&2
printf '  2. cherry-pick:  git cherry-pick <sha> (onto wherever the work belongs), then re-run the reset\n' >&2
printf '  3. abandon:      re-run the SAME command prefixed with RESET_GUARD_SKIP=1 once you have\n' >&2
printf '                   deliberately decided to discard the commits above\n' >&2
exit 2
