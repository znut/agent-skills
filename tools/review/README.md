# Review tools

Run [the launcher installer](../launchers/README.md#install) to put the review
commands on PATH. The tools use the shared [worker-draw environment](../worker-draw/README.md#env).
Run `spawn-reviewer --help` or `review-claude --help` for launch syntax.
For a stacked branch, supply its parent as the review base.
The other commands print usage when given invalid arguments.

| Command | When to use it |
|---|---|
| `spawn-reviewer` | Request fresh review of a clean, committed tip. Retry exit 75 with the same head and base. |
| `review-focuses` | Inspect the review scopes a repository requires. |
| `wait-verdicts` | Wait for the required verdicts before marking a branch. |
| `write-verdict` | Publish a verdict file with `PASS` or `BLOCK` on line one and a `Consumers:` section. |
| `review-mark` | Mark a branch after the required verdicts pass. Code review carries across rebases and base merges when the patch matches. |
| `archive-review-panel` | Preview expired panels and archive them when their reviewers are idle. |
| `review-claude` | Fall back to native Claude with first-party Max authentication. A fold keeps the original review inputs. |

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
