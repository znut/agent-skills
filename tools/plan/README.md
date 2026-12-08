# plan

`plan` holds a repo's work plan: tickets with a lane, a status, a priority,
the tickets each one waits on, and its pull request. It replaces GitHub Issues
and the GitHub Project board as the place a dispatcher reads `ready` work from.
Run `bun tools/plan/plan.mjs` for commands, flags, and environment variables.

## Two modes, one schema

- **Local** keeps the plan in one SQLite file. Small repos need nothing else:
  no account, no network.
- **Hosted** is a server the CLI reaches over HTTP with a bearer token. The
  server lives in the repo it serves and answers the API `http-store.mjs`
  calls. Set `PLAN_URL` and `PLAN_TOKEN` to use it.

The read token sees everything and changes nothing. Give cloud workers only the
read token. The write token belongs to the CLI on a trusted machine.

## Import from GitHub

While GitHub stays the source, `plan import github` copies the repo's open
issues and that board's Status and Service in one paginated GraphQL query, and
caches the answer. Running it again changes only what changed on GitHub. An
imported issue that is no longer open becomes `closed`.

- The import owns each imported ticket's lane, title, status, body, waits, and
  pull request; the next import overwrites a local edit to those. Class, size,
  priority, and feature stay as set in the plan.
- A `lane:<name>` label sets the lane; without one, the board's Service does.
- A ticket made in the plan is never overwritten. When an open issue has the
  number of a ticket made in the plan, the import stops before writing
  anything and names the numbers; settle them before importing again.
- A ticket waits only on tickets the plan holds and that are not done or
  closed. An issue that left the open set no longer holds anything back, and
  the import drops a wait on a number that a ticket made in the plan holds.
