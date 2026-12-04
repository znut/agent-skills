#!/usr/bin/env bash
set -euo pipefail

here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
bin_dir="${BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$bin_dir"
for name in spawn-worker codex-child agy-child claude-child model-runs worktree-create cleanup-worktrees heavy-slot with-heavy-slot; do
	ln -sfn "$here/$name.sh" "$bin_dir/$name"
	echo "$bin_dir/$name -> $here/$name.sh"
done

for name in spawn-reviewer review-mark review-focuses wait-verdicts write-verdict archive-review-panel review-claude; do
	ln -sfn "$here/../review/$name.sh" "$bin_dir/$name"
	echo "$bin_dir/$name -> $here/../review/$name.sh"
done

for name in reset-guard force-push-guard worker-bg-guard monitor-loop-guard binary-source-guard; do
	ln -sfn "$here/../hooks/$name.sh" "$bin_dir/$name"
	echo "$bin_dir/$name -> $here/../hooks/$name.sh"
done

ln -sfn "$here/../watch/watch-lane.sh" "$bin_dir/watch-lane"
ln -sfn "$here/../boot-report.sh" "$bin_dir/boot-report"
ln -sfn "$here/../watch/codex-watch-lane.mjs" "$bin_dir/codex-watch-lane"
ln -sfn "$here/../pane/draw.mjs" "$bin_dir/agent-draw-pane"
ln -sfn "$here/../pane/runs.mjs" "$bin_dir/agent-runs-pane"
ln -sfn "$here/../ops/daily-summary.sh" "$bin_dir/daily-summary"
ln -sfn "$here/../ops/mailroom-session.ts" "$bin_dir/mailroom-session"

for skill_dir in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.pi/agent/skills" "$HOME/.pi/agent/skill-library"; do
	for skill in "$skill_dir"/* "$skill_dir"/.[!.]* "$skill_dir"/..?*; do
		if [[ -L "$skill" && ! -e "$skill" ]]; then
			rm -- "$skill"
		fi
	done
done
