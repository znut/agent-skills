# Review tools

Run [the launcher installer](../launchers/README.md#install) to put the review
commands on PATH. The tools use the shared [worker-draw environment](../worker-draw/README.md#env).
Run them in the repository under review, or pass its checkout with `--cwd` or
`--worktree`.

| Command | Work |
|---|---|
| `spawn-reviewer --sync --cwd <checkout> --sha <head>` | Launches fresh reviewers for the clean HEAD. Use `--base <sha>` for a stacked branch or to override the default-branch merge base, `--previous-reviewed-sha <sha>` for a fold, `--provider <claude\|codex\|antigravity>` to pin the provider, and `--dry-run` to inspect the draw and briefs. `--ticket` accepts a number or `owner/repo#number`. `--wait <seconds>` defaults to 270. Retry exit 75 with the same head and base. |
| `review-focuses <base> <head>` | Prints the repository's normalized focus and pathspec rows. |
| `wait-verdicts <head> <base> [--timeout <seconds>] <focus>...` | Prints verdict paths once the requested reviews finish. |
| `write-verdict <head> <base> <focus> <file>` | Publishes and consumes a file with `PASS` or `BLOCK` on line one and a `Consumers:` section. |
| `review-mark <branch>` | Writes the branch marker after required PASS verdicts. Code review retains the same-patch carry across rebases and base merges. Use `BRANCH_BASE` to supply a ref or SHA explicitly. |
| `archive-review-panel [--apply]` | Reports panels older than seven days, or moves them into the archive when they have no live reviewers. |
| `review-claude --focus <focus> --worktree <checkout> --base-sha <base> --rules-sha <rules> --reviewed-sha <head> --contract-file <file> --comm-file <file>` | Runs the native Claude fallback in a linked worktree with first-party Max authentication and read-only tools. A fold adds `--resume <session-id> --previous-reviewed-sha <sha>` and uses the original inputs. |

## Repository inputs

- `scripts/review-focuses.sh <base> <head>` emits one `focus<TAB>pathspec` row
  per Git pathspec. Repeat a focus to include multiple pathspecs. Use `.` for the
  whole diff. A bare focus name also selects the whole diff. Empty output skips
  review. A checkout without the script gets one `code` review of the whole diff.
- `.agent/review-checklist.md` supplies the checklist when present. The launcher
  uses the default-branch version when available.
- `scripts/review-grep.sh <base> <head>` supplies the added-line scan when present.
  It prints findings and exits zero. The launcher includes its report in the brief.
- `AGENT_REVIEW_ADVISORY_FOCUSES` holds space-separated focus names that
  `review-mark` treats as advisory. The panel still waits for their verdicts.
  `code` is always required when the repository derives it.
- `AGENT_AUTHOR` and `AGENT_AUTHOR_MODEL` identify the last coder for reviewer
  selection. The launcher can also read the checkout's shared run record.

The Git common directory holds `.review-briefs/`, `.review-panel/`,
`.review-panel-archive/`, native Claude records in `.review-claude/`, and marker
files in `.review-gate/`. Verdicts keep the existing
`.review-verdicts/<head>-<base>-<focus>.md` path. Reviewer children receive
`AGENT_REVIEW_SHA`, `AGENT_REVIEW_BASE`, and `AGENT_REVIEW_FOCUS` from the
launcher. On exit, they publish the final verdict with provider and model provenance
before completing their run record.
