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
person who never logged in. bgh finds the real binary as the first `gh` on
PATH that is not itself. A preset `GH_TOKEN`, or a directory outside any git
repo, runs the real gh unchanged.

## Configure (once per repo)

Token resolution is **per-repo** via machine-local git config — different
repos/orgs use different bot identities, and worktrees inherit automatically
because they share the main `.git/config`:

```sh
cd <repo>
git config agent.bot-token-item <keychain service>       # macOS login keychain
git config agent.bot-token-file '~/.config/<bot>.token'  # or a token file
```

`agent.bot-token-item` names a generic-password item in the login keychain;
bgh reads it with `security find-generic-password -s <item> -w` on each call.
Store the token once; `-w` with no value prompts for it, so the token never
goes on a command line:

```sh
security add-generic-password -U -s <item> -a "$USER" -w
```

With both keys set, the keychain item wins. A missing or empty item is an
error that prints the store command.

No config → clear error (never silently falls back to the user's own login).
One-call override: `BGH_TOKEN_FILE=<path> bgh …`.

## PR bodies and lanes

When a clone has `scripts/check-pr-body.sh`, explicit bodies supplied to
`pr create` and `pr edit` pass through that checker before gh runs. The
checker receives the body on stdin and the NUL-delimited changed paths from
the local branch, or from the PR itself for `pr edit <number|url>`. The comparison uses `--base`, the branch's
`gh-merge-base` setting, or the local `origin/HEAD` (falling back to
`origin/main`). Run body edits from the PR's head branch with its base
configured locally.

On `pr create`, the run record for the checkout supplies the `lane:<lane>`
and `role:<role>` labels. The launcher records the dispatcher's role in the
`role` file. bgh creates the repository's role label when needed. Records live
in `$AGENT_RUNTIME_DIR/run-records`; the runtime defaults to
`${TMPDIR:-/tmp}/agent-tools`. A checkout without a matching run record gets
no automatic labels.

## Ready check

`bgh pr ready <n>` first runs the check the clone declares:

```sh
git config agent.ready-check 'bash scripts/final-check.sh'
```

bgh runs `<command> <n>` from the repo root and refuses to mark the PR ready
when it exits non-zero, leaving the check's output on the terminal. `--undo`
is never gated. The clone decides what ready needs, such as a green local
gate result for the head and a review verdict naming it; bgh only holds the
door. No shell parsing is involved, and a refusal is an ordinary command
failure the agent reads and acts on.

## Auto-merge

After `pr create` without `--draft`, or `pr ready` without `--undo`, succeeds,
bgh finds the PR and, when it is not a draft, runs
`gh pr merge --auto --merge <url>` as the same identity. GitHub then merges
once the branch rules pass, so the merge shows as that identity while the
approval stays the merge decision. A failure of that step prints a warning and
never changes the original command's result.

## Self-event log

`bgh` logs the ids of the comments and reviews it creates so the session's
watcher can skip its own echoes. Set `BGH_SELF_LOG=<file>` explicitly, or let
`bgh` derive it: for posting-shaped calls it reads the role from the session's
marker, `/tmp/<cc|pi|codex>-session-roles/<session id>`, which `boot-report`
writes at every PM and TL boot.

Posting-shaped calls are `pr comment`, `issue comment`, `pr review`, and `api`
calls to comments/reviews endpoints using `POST` or `PATCH`. Path-unsafe
session ids (`/`, `..`) are skipped. Explicit `BGH_SELF_LOG` always wins;
absent config or marker falls back to plain `gh`.
