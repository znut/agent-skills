#!/usr/bin/env bash
set -euo pipefail

here="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
bin_dir="${BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$bin_dir"
for name in spawn-worker codex-child agy-child claude-child model-runs worktree-create cleanup-worktrees heavy-slot; do
	ln -sfn "$here/$name.sh" "$bin_dir/$name"
	echo "$bin_dir/$name -> $here/$name.sh"
done

for name in spawn-reviewer review-mark review-focuses wait-verdicts write-verdict archive-review-panel review-claude; do
	ln -sfn "$here/../review/$name.sh" "$bin_dir/$name"
	echo "$bin_dir/$name -> $here/../review/$name.sh"
done
