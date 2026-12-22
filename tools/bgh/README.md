# bgh — per-clone-identity gh wrapper

`bgh <anything gh takes>` runs `gh` as the identity the clone declares: a bot
token from the macOS login keychain or a token file, or the user's own login. Scripts and agents call `bgh` for every
GitHub write, so identity is the clone's choice, never the call site's.

## Install (once per machine)

```sh
ln -s ~/src/agent-skills/tools/bgh/bgh ~/.local/bin/bgh
ln -s ~/src/agent-skills/tools/bgh/bgh ~/.local/bin/gh   # ahead of the real gh on PATH
```

Installed as `gh`, every gh call in a clone uses that clone's identity, the
way a per-repo tool-version file picks a runtime, and nothing can post as a
person who never logged in.

## Configure (once per repo)

Token resolution is **per-repo** via machine-local git config — different
repos/orgs use different bot identities, and worktrees inherit automatically
because they share the main `.git/config`:

```sh
cd <repo>
git config agent.bot-token-item <keychain service>       # macOS login keychain
git config agent.bot-token-file '~/.config/<bot>.token'  # or a token file
```

`agent.bot-token-item` names a generic-password item in the login keychain.
Store the token once; `-w` with no value prompts for it, so the token never
goes on a command line:

```sh
security add-generic-password -U -s <item> -a "$USER" -w
```

No config → clear error (never silently falls back to the user's own login).

## PR bodies and lanes

When a clone has `scripts/check-pr-body.sh`, explicit bodies supplied to
`pr create` and `pr edit` pass through that checker before gh runs. The
checker receives the body on stdin and the NUL-delimited changed paths from
the local branch, or from the PR itself for `pr edit <number|url>`. The comparison uses `--base`, the branch's
`gh-merge-base` setting, or the local `origin/HEAD` (falling back to
`origin/main`). Run body edits from the PR's head branch with its base
configured locally.

Once main contains the path labeler, it assigns PR lanes from the changed
files. The worker lane stays in the run record. Until then, the wrapper
uses the run record or the dispatching session’s role to supply the lane.
It adds a lane label only when the repo has that label.
Explicit labels pass through in either case.

## Ready check

`bgh pr ready <n>` first runs the check the clone declares:

```sh
git config agent.ready-check 'bash scripts/final-check.sh'
```

bgh runs `<command> <n>` from the repo root and refuses to mark the PR ready
when it exits non-zero. The clone decides what ready needs, such as a green local
gate result for the head and a review verdict naming it; bgh only holds the
door.

## PO review gate (`jev-pr-gate`)

In repos with `.github/workflows/auto-merge.yml` (or `git config agent.jev-po-gate true`),
non-draft `bgh pr create` and `bgh pr ready` run `tools/jev-pr-gate/jev-pr-gate.mjs --mode po`
*before* the PR becomes ready. When Jev (`jev-preview`) flags a new page, big UI mock, or
product-direction change (or the deterministic fallback triggers when offline/unkeyed), `bgh`
attaches `needs-po` before GitHub fires `ready_for_review`, before any merge check runs.
A PR body line `PO decided: "their exact words"` settles the product-direction question; a new
page or a big mock still waits for the PO. The quote is kept in the audit log.
Set `BGH_SKIP_JEV_PO=1` to bypass for a single call.

## Auto-merge

The repo opts in with `.github/workflows/auto-merge.yml` or
`git config agent.auto-merge true`. Then, after `pr create` without `--draft`, or `pr ready` without `--undo`, succeeds,
bgh finds the PR and, when it is not a draft, runs
`gh pr merge --auto --merge <url>` as the same identity. GitHub then merges
once the branch rules pass, so the merge shows as that identity while the
approval stays the merge decision.

## Self-event log

After a successful write, bgh uses the session role recorded by boot-report
to tell the [watcher](../watch/README.md#routing) which role acted. Sessions
sharing a GitHub login still receive each other’s updates.
