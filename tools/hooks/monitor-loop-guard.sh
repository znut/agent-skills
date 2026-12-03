#!/usr/bin/env bash
set -euo pipefail

input=$(cat)

case "$input" in
	*"watch-lane"*) ;;
	*) exit 0 ;;
esac

allow() { exit 0; }

denied=$(bun --config=/dev/null --no-env-file -e '
let d = "";
process.stdin.on("data", (c) => { d += c });
process.stdin.on("end", () => {
	let j;
	try { j = JSON.parse(d) } catch { process.exit(0) }
	j = (j && typeof j === "object") ? j : {};
	const ti = j.tool_input || {};
	const cmd = String(ti.command || "");
	const watchLanePresent = /\bwatch-lane\b/.test(cmd);
	const segments = cmd.split(/\|\||&&|;|\n|\|/);
	// "do for i in 1 2" glues a body prefix to a nested opener; strip prefixes
	// repeatedly, \b keeps "do" from matching inside "done".
	const BODY_PREFIX = /^(?:do|then|else)\b\s*|^[{(]\s*/;
	let depth = 0;
	let containedHit = false;
	for (const seg of segments) {
		const trimmed = seg.trim();
		let inner = trimmed;
		for (let stripped = ""; inner !== stripped; ) {
			stripped = inner;
			inner = inner.replace(BODY_PREFIX, "");
		}
		const opens = /^(while|until|for)\b/.test(inner);
		const closes = /^done\b/.test(trimmed);
		if (opens) depth += 1;
		if (/\bwatch-lane\b/.test(seg) && depth > 0) containedHit = true;
		if (closes) depth = Math.max(0, depth - 1);
	}
	const isDenied = watchLanePresent && (containedHit || depth !== 0);
	process.stdout.write(isDenied ? "true" : "false");
});
' <<<"$input") || allow

[ "$denied" = "true" ] || allow

cat >&2 <<'EOF2'
monitor-loop-guard: loop-wrapped watch-lane.sh denied. Arm ONE persistent Monitor
running SINGLE-SHOT `watch-lane <role> [pr#...]`; it ends on the
fire. Sweep/archive the inbox FIRST, then re-arm a fresh Monitor.
EOF2
exit 2
