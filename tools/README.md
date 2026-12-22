# tools/

Local, config-driven background services for agents working across GitHub
repos. They poll GitHub once, centrally, and materialize the result as local
files — many parallel agents each polling would exhaust the API quota. Agents
read a file: no API call, no quota, however many agents watch.

## Layout

```
tools/
  install.sh                 renders + installs the launchd services
  config/example.json        example config (copy the pattern; real configs
                              live OUTSIDE this repo, under $AGENT_TOOLS_HOME/config/)
  lib/                        shared config-loading + atomic-write helpers
  gh-status/poller.ts         multi-repo GitHub poller and machine watcher (bun)
  watch/                      role routing and local event readers
  board-snapshot/             board -> $AGENT_TOOLS_HOME/var/<name>/board-snapshot.md
  bgh/                        per-clone-identity gh wrapper; install as gh too
                              (bgh/README.md)
  boot-report.sh              session-boot state collector for TL/PM roles; also
                              writes the session's role marker under /tmp
                              (install on PATH like bgh:
                              ln -s ~/src/agent-skills/tools/boot-report.sh ~/.local/bin/boot-report;
                              skills call `boot-report <role>`)
  worker-draw/                worker draw + run record shared by spawn-worker and the pi subagent extension
                              (worker-draw/README.md)
  plan/                       repo work plan on local SQLite or a D1 Worker; CLI, web UI, GitHub issue import
                              (plan/README.md)
  d1-lint/                    zero-dep Cloudflare D1 static lint (ESLint/Oxlint) + EXPLAIN QUERY PLAN ratchet
                              (d1-lint/README.md)
  launchers/                  worker launchers: spawn-worker, codex/agy/claude-child, model-runs,
                              worktree-create, cleanup-worktrees, heavy-slot (launchers/README.md)
  hooks/                      user hooks and installer
  launchd/*.plist.template    launchd service templates, rendered by install.sh
```

`boot-report <role>` reads the [state directory](#state-directory)
for the board snapshot, session inbox, and poller files.

## State directory

Each repo has its own state directory: notes, inboxes, events, and the run log
the [draw](worker-draw/README.md#draw) learns from. A new repo starts with an
empty log, so its first draws explore. Worktrees share their repo's directory.

- A repo with a [config](#config-contract-agent_tools_homeconfignamejson) uses
  `$AGENT_TOOLS_HOME/var/<name>/`, where the poller writes.
- Any other repo uses `$AGENT_TOOLS_HOME/var/repos/<path of its checkout>/`.
  When you add a config later, move that directory to `var/<name>`.
- Outside a repo it is `state_dir`, else `$AGENT_TOOLS_HOME/var/default/`.
- `AGENT_STATE_DIR` overrides all of these.

Worker limits and provider quota belong to the machine, so all repos share
them. `state_dir` in `$AGENT_TOOLS_HOME/agent.env` holds the quota files, in
`providers/`; without it they are in `$AGENT_TOOLS_HOME/var/providers/`.

Under the state directory, `gh-status/` and `board-snapshot.md` hold
GitHub activity, with `warm-snapshot/` and `gate/` for sessions.
Files keyed by [role](watch/README.md#role-names) survive session restarts:
`session-bus/<role>-inbox/` (with `archive/`), `self-events/<role>.ids`,
`events/<role>`, `event-cursors/<role>`, `notes/<role>.md`, and `rules-read/<role>.stamp`.
Use the paths reported by `boot-report` when resuming a role.

## Config contract (`$AGENT_TOOLS_HOME/config/<name>.json`)

Config files are **not** part of this repo — they live under
`$AGENT_TOOLS_HOME` (default `~/.config/agent-tools`), one JSON file per
target repo, so cloning or forking this repo never carries anyone's real
project names, org names, or token file paths. `tools/config/example.json`
shows the shape (fill-me-in placeholders); copy it to
`$AGENT_TOOLS_HOME/config/<name>.json` and fill in your own values.

| Field | Used by | Required | Meaning |
|---|---|---|---|
| `name` | all | yes | Identifies this config; also the directory name under `$AGENT_TOOLS_HOME/var/<name>/` |
| `org` | gh-status, board-snapshot | yes | GitHub org/owner of the repo to poll (e.g. `YOUR_ORG`) |
| `repo` | gh-status, board-snapshot | yes | Repo name, without org (e.g. `YOUR_REPO`) |
| `tokenItem` | gh-status, board-snapshot | one of `tokenItem` / `tokenFile` | macOS login-keychain service holding the GitHub token; wins over `tokenFile` (same precedence as bgh). Store it: `security add-generic-password -U -s <item> -a "$USER" -w` |
| `tokenFile` | gh-status, board-snapshot | one of `tokenItem` / `tokenFile` | Path to a file containing a GitHub token, `~` expanded, read fresh on every poll/run (token rotation picked up automatically) |
| `defaultBranch` | gh-status | no (default `main`) | Branch for `main-red` in `events/ci.log`: fires when the newest completed run of a workflow on it failed |
| `board.owner` | board-snapshot, gh-status board probe | yes, if using board-snapshot | GitHub org that owns the ProjectV2 board |
| `board.projectNumber` | board-snapshot, gh-status board probe | yes, if using board-snapshot | ProjectV2 number (the `N` in `github.com/orgs/<org>/projects/N`) |
| `releaseModule` | gh-status | no | Absolute path to a module exporting `pollRelease(config, prevState, headers)`, called each cycle; it returns `{events, state}`: the events (`release-run`, `release-promoted`, `release-red`, `deploy-live`, shapes in [EVENTS.md](watch/EVENTS.md)) append to `events/ci.log`, the state persists in `state.json`. The module reads any other fields it needs from the same config |
| `watch` | watch, agent-ui | no | `platform`: the role that takes failures no PM owns (default `pm-cc-main`). `qa`: a role that gets only promoted releases, deploys to its `qaTargets`, and its inbox; without it these go to `platform` |

A repo needs a config only for a board, a release module, its own token, or
these roles.
Without one, the poller covers the repo once `boot-report` has run there, using
that checkout's `gh` login.

## What each tool writes

`gh-status/poller.ts` — per config `<name>`, under
`$AGENT_TOOLS_HOME/var/<name>/gh-status/`:

- `status/pr-<n>.json` (current snapshot per PR), `status/state.json`
- `events/pr-<n>.log` — the PR's timeline, append-only JSONL: merged, closed,
  checks-success, checks-failure, checks-cancelled, approved, changes-requested, commented,
  ready-stale, conflict. The machine watcher routes new events to role readers.
- `events/ci.log` — repo CI health, JSONL `{at, type, run, branch, workflow,
  minutes?, detail?}`: main-red, ci-queued, ci-slow, host-strain; with `releaseModule`
  set, also the module's release-run, release-promoted, release-red and deploy-live. Past 256 KiB it rotates to
  `ci.log.1` (replacing any older one) and a fresh `ci.log` starts.
- `events/pr-<n>.merged` — marker, for watchers that key on a path
- `events/pr-<n>.comments.json`, `events/issue-<n>.log`,
  `events/issue-<n>.comments.json` — the latest comment batch and the issue
  timeline

`board-snapshot/board-snapshot.mjs` — `$AGENT_TOOLS_HOME/var/<name>/board-snapshot.md`
(atomic write) plus `$AGENT_TOOLS_HOME/var/<name>/.board-snapshot-last-run`.
It only ever writes a local file — it never clones/commits/pushes.

## Install

1. `bun install` isn't needed — everything here is dependency-free (bun/node
   builtins only). You do need `bun` and the GitHub CLI (`gh`) on `PATH`.
2. Add a config file per target repo under `$AGENT_TOOLS_HOME/config/`
   (default `~/.config/agent-tools/config/`) — see Config contract.
3. Run `tools/install.sh` without arguments for usage. Preview the rendered
   launchd PATH before installing. Set `LAUNCH_AGENTS_DIR` to use a scratch
   destination for testing.
4. Run the printed `launchctl bootstrap gui/$UID ...` commands.

`gh-status` polls every config regardless of the `<name>` given here.

### Uninstall

```bash
launchctl bootout gui/$UID/com.agent-tools.gh-status
rm ~/Library/LaunchAgents/com.agent-tools.gh-status.plist
```

### Manual runs

Test a config before installing the services. Run
`bun tools/board-snapshot/board-snapshot.mjs` without arguments for usage.

## Verify

```bash
bun test tools/
```

Smoke one poll cycle (writes only under `$AGENT_TOOLS_HOME/var/`; the poller
loops forever by default, so run it in the background and kill it, or add a
one-shot wrapper if you need this often):

```bash
timeout 15 bun tools/gh-status/poller.ts || true
cat "$AGENT_TOOLS_HOME/var/<name>/gh-status/status/state.json"
```

Both smoke tests need a real config at `$AGENT_TOOLS_HOME/config/<name>.json`
with a valid `tokenItem` or `tokenFile` — they make live GitHub calls.


## Shared session tooling

The [launcher installer](launchers/README.md) links the
[lane watcher](watch/README.md), [pane commands](pane/README.md),
and [guards](hooks/README.md).
The [hook installer](hooks/README.md) merges their wiring into user settings.
