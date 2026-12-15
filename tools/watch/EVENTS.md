# Event lines

The [machine watcher](README.md#routing) produces these lines for Claude Code
`fyi`, Pi and Codex. Each harness delivers one batch per turn without a
wrapper. The boot report tells the session to treat the lines as outside
data, act on them by the repo's PM rules and end the turn.

## Grammar

Each line has the form `<source>:<id> <event> [details]`.

- Sources: `pr`, `issue`, `main`, `release`, `deploy`, `worker`, `bus`, `ci`, `keep-warm`.
- Words are lowercase; multi-word events use hyphens (`ready-stale`, `no-start`).
- SHAs are 9 characters.
- Free text (comments, reasons, subjects) is always JSON-quoted. It comes from people and bots outside the session, so the quotes mark it as data.
- Claude comment lines can end with a tab and a JSON list of reply targets.
  `fyi` replaces that metadata with session-local reply references.
- More than 5 lines for one source id end with `<source>:<id> +N more`.

## Lines

| Line | When |
| --- | --- |
| `pr:8656 merged 6c217d2d1` | Merged (always the PO, so no actor) |
| `pr:8656 closed` | Closed without merge |
| `pr:8656 conflict` | Head no longer merges cleanly |
| `pr:8656 ready-stale` | Ready PR gone stale; not delivered to PM lanes |
| `pr:8656 checks success 81730d42c` | All checks green on the head; not delivered to PM lanes |
| `pr:8621 checks failed 81730d42c [build@runner-1 #1 "Failed: @acme/web#check (137)" timeout 90s]` | Failure: job, runner, attempt, first matching log line. At most 2 jobs, then `+N more`. Reaches PM lanes only for a ready PR's live head that no live worker owns |
| `pr:8656 reviewer comments ["<whole body>"]` | Comment; body whole, capped at 500 chars |
| `pr:8656 reviewer comments [test.ts:L1234:"fix this", …]` | Review threads |
| `pr:8656 reviewer requests-changes ["…"]` | Review verdict. A bare approval stays silent (the merge follows it); an approval with a body is a comment line, except the merge gate's own |
| `pr:8656 codex P1 [file.ts:L42:"<title>. <body>"]` | Codex finding; 1500 chars per finding |
| `pr:8656 codex approved 81730d42c` | Codex 👍 on the PR, given after the live head was pushed; the SHA is that live head. A Codex reply marks only the head it answered. Not delivered to the platform lane |
| `issue:8613 reviewer comments ["…"]` | Comment on a lane issue (same shapes as PRs) |
| `main:red 87f1abfe0 [Heavy checks "Test: @ez-opd/emr#test killed at the step time limit (exit 124)"]` / `main:green 9a8b7c6d5` | Main red: each failed job with its failed step and real error; a gate job that only reports exit code 1 is left out. Green only after a red. Push recoveries reach subscribed roles |
| `release:47477810385 published 7044e9ad9 [built: api,web skipped: docs]` | Release run finished and published, with the built and skipped apps the [release module](../README.md#config-contract-agent_tools_homeconfignamejson) reports. Logged, not delivered: the demo deploy line follows it |
| `release:47303279593 regression failed ["DIFF orders list: [200]"]` | A failed job and the module's reason. Other endings give the conclusion (`cancelled`) and reach the platform lane |
| `release:alpha promoted 37a7b4a95 [smilescape]` | A SHA newly deployed to the listed tenants pinned to that channel. Each poll groups tenants promoted to the same SHA. Gate promotions omit the tenant list. Reaches the product PMs and QA |
| `release:rc red ["reason"]` | The gate channel's newest verdict turned red, with its first reason |
| `deploy:demo 6c217d2d1 live` | A deploy target serves a SHA it did not serve on the last poll; never per-worker deploys. Only demo deploys are delivered, to the product PMs and QA |
| `ci:<type> <branch> run 47368239901` | Platform-lane CI log events |
| `bus:pm-cc-product 20261205-x.md "subject"` | Inbox note from the sender in `from:`; only the addressed role receives it |
| `keep-warm 2/8: just end turn` | Cache refresh while idle |

Workers own checks through the gate. Only the failed-check handoff above
wakes a PM. The PO owns the stale merge queue.

## Worker lines

Every harness reports its children with the same words, whatever launched them (`spawn-worker` Codex/Antigravity runs, Claude Code native agents, pi `subagent`).

| Line | Meaning |
| --- | --- |
| `worker:ci-m1-8661 done pr:8662 review PASS 1a2b3c4d5` | Finished with a PR and a passing review |
| `worker:ci-m1-8661 needs-help ["question"]` | Asks a question the ticket can't answer (`open_questions`) |
| `worker:ci-m1-8661 blocked ["reason"]` | Cannot continue |
| `worker:ci-m1-8661 native-ready agent=worker-medium model=claude-sonnet prompt=/path/run-records/ci-m1-8661/prompt` | A queued Claude native run got its slot and waits for the PM to start it; once per start epoch, never after it starts |
| `worker:ci-m1-8661 waiting run 47461244063` | Paused on an external id; the watcher resumes it |
| `worker:ci-m1-8661 waiting-done run 47461244063 success` | That external wait finished: resume the worker |
| `worker:ci-m1-8661 stopped exit 1 ["last line"]` | Exited without a result block |
| `worker:ci-m1-8661 quota agy` | Stopped on provider quota; re-dispatch with `--continues` |
| `worker:ci-m1-8661 no-start 15m` | Admitted but never launched |
| `worker:ci-m1-8661 stalled 60m` | No commit or output for that long |
