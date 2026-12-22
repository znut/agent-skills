/**
 * gh-status — shared local GitHub PR status poller for agents.
 *
 * Reads every $AGENT_TOOLS_HOME/config/*.json, plus each repo a PM session has
 * started in, and polls each repo once per
 * cycle (one GraphQL request plus two REST calls: issue comments and Actions
 * runs), materializing PR state as local files under
 * $AGENT_TOOLS_HOME/var/<name>/gh-status/ so any number of agents can watch for
 * merge/CI/comment/review events with zero GitHub calls and zero model-token
 * polling:
 *
 *   status/pr-<n>.json      — current snapshot per PR (overwritten every poll)
 *   status/state.json       — full snapshot of the last poll + comment cursors
 *   events/pr-<n>.log       — the PR's timeline, append-only JSONL
 *     {at, type, id?, actor?, body?, kind?, path?, line?, sha?}: merged,
 *     closed, checks-success, checks-failure, checks-cancelled, approved, changes-requested,
 *     commented, ready-stale, conflict. The machine watcher routes new entries
 *     to the role streams after each poll.
 *   events/pr-<n>.merged    — marker, touched once, for watchers that key
 *                             on a path
 *   events/pr-<n>.comments.json — the new comments/reviews since the last
 *                             cursor ({author, createdAt, kind, path?, line?,
 *                             body}), overwritten each batch
 *   events/issue-<n>.log / .comments.json — ISSUE comments, same shapes: one
 *     repo-wide `issues/comments?since=` REST call per cycle feeds them;
 *     PR-owned comments are routed to the pr-<n> flow, first sight is
 *     baseline-only.
 *
 * Configs with a `board` block additionally get a 1-point board-change probe
 * per cycle that re-derives $AGENT_TOOLS_HOME/var/<name>/board-snapshot.md on
 * change (see probeBoard) — agents read the board from that file, no API calls.
 *
 * Files of PRs that left the tracked window and have been merged or closed
 * for PRUNE_AFTER_MS are removed, as are issue files idle that long.
 *
 * CI health: one extra REST call per repo per cycle (`actions/runs?per_page=100`).
 * Transitions append to `events/ci.log` (one per config var dir) as JSONL
 * {at, type, run, branch, workflow, sha?, minutes?, detail?}: main-red, main-green
 * (a red workflow's newest main run passed), ci-queued, ci-slow, host-strain. Fired run ids persist in state.json (ciFired); first
 * sight seeds them without emitting. ci.log rotates to ci.log.1 past CI_LOG_MAX_BYTES.
 * A config's `releaseModule` (absolute path) names a module whose
 * `pollRelease(config, prevState, headers)` returns `{events, state}` each cycle: the events
 * (release-run, release-promoted, release-red, deploy-live) go to ci.log, the state into state.json.
 *
 * The comments payload fetch only runs on a detected change, and a
 * follow-up call's failure is caught locally so it never
 * aborts the main poll loop.
 */

import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { configDir, loadAllConfigs, originRepo, readToken, reposDir, varDir } from "../lib/config.mjs"
import { prepareWatcher } from "../watch/route.ts"

const POLL_MS = 40_000
const PR_WINDOW = 30
export const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000
const PRUNE_EVERY_MS = 60 * 60 * 1000

const CI_RUNS_PER_PAGE = 100
const CI_QUEUED_MIN = 5
const CI_SLOW_MIN = 10
const CI_STRAIN_LOAD = 16
const CI_STRAIN_FREE_GB = 2
const CI_STRAIN_EVERY_MS = 10 * 60 * 1000
const CI_LOG_MAX_BYTES = 256 * 1024

const QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: ${PR_WINDOW}, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        state
        isDraft
        merged
        mergedAt
        closedAt
        headRefName
        labels(first: 100) { nodes { name } }
        title
        updatedAt
        reviewDecision
        mergeable
        mergeCommit { oid }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 1) {
                  checkRunCountsByState { state count }
                  statusContextCountsByState { state count }
                }
              }
            }
          }
        }
        comments(last: 1) {
          totalCount
          nodes { updatedAt }
        }
        reviews(last: 1) {
          totalCount
          nodes { updatedAt state body author { login } }
        }
      }
    }
  }
}`

type RepoConfig = {
	name: string
	org: string
	repo: string
	tokenFile?: string
	tokenItem?: string
	defaultBranch?: string
	board?: { owner: string; projectNumber: number }
	releaseModule?: string
	// Checkout whose merged worktrees are retired after each newly seen merge.
	checkout?: string
}

type CheckCount = { state: string; count: number }
type CheckRollup = {
	state: string
	contexts: { checkRunCountsByState: CheckCount[]; statusContextCountsByState: CheckCount[] }
}

type Pr = {
	number: number
	state: "OPEN" | "CLOSED" | "MERGED"
	isDraft: boolean
	merged: boolean
	mergedAt: string | null
	closedAt?: string | null
	headRefName: string
	labels?: { nodes: Array<{ name: string }> }
	title: string
	updatedAt: string
	reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
	mergeCommit: { oid: string } | null
	commits: { nodes: Array<{ commit: { oid: string; statusCheckRollup: CheckRollup | null } }> }
	comments: { totalCount: number; nodes: Array<{ updatedAt: string }> }
	reviews: { totalCount: number; nodes: Array<{ updatedAt: string; state: string; body: string | null; author: { login: string } | null }> }
}

type PollState = {
	fetchedAt: string
	prs: number[]
	commentCursors: Record<string, { count: number; lastAt: string | null }>
	boardUpdatedAt?: string | null
	issueCommentCursor?: string | null
	prunedAt?: string | null
	ciFired?: Partial<Record<CiType, number[]>>
	redWorkflows?: string[]
	hostStrainAt?: string | null
} & Record<string, unknown>

export type CiType = "main-red" | "main-green" | "ci-queued" | "ci-slow" | "host-strain"
export type CiRun = { id: number; head_branch: string; head_sha?: string; name: string | null; event?: string; status: string; conclusion: string | null; created_at: string; updated_at?: string }
export type CiEvent = { at: string; type: CiType; run: number; branch: string; workflow: string; event?: string; sha?: string; minutes?: number; detail?: string }
export type HostSample = { load: number; freeGb: number }

const testsMain = (name: string) => /^(ci|release worker bundles)$/i.test(name)

/**
 * CI transitions for one cycle. Pure: `fired` is the persisted per-type run-id
 * list, returned updated (ids no longer in the window are dropped — they cannot
 * reappear). host-strain needs a run in progress, fires at most once per
 * CI_STRAIN_EVERY_MS, and carries the in-progress run it was seen under.
 */
export function ciTransitions(
	runs: CiRun[],
	now: number,
	defaultBranch: string,
	firedIn: Partial<Record<CiType, number[]>> | undefined,
	lastStrainAt: string | null | undefined,
	host: () => HostSample,
	redIn?: string[],
): { events: CiEvent[]; fired: Partial<Record<CiType, number[]>>; hostStrainAt: string | null; red: string[] } {
	const at = new Date(now).toISOString()
	const baseline = firedIn === undefined
	const fired = firedIn ?? {}
	const events: CiEvent[] = []
	const next: Partial<Record<CiType, number[]>> = {}
	const ids = new Set(runs.map((r) => r.id))
	for (const t of ["main-red", "main-green", "ci-queued", "ci-slow"] as const) next[t] = (fired[t] ?? []).filter((id) => ids.has(id))
	const mainRuns = runs.filter((r) => r.head_branch === defaultBranch && r.event !== "workflow_run" && testsMain(r.name ?? ""))
	const previous = redIn ?? mainRuns.filter((r) => fired["main-red"]?.includes(r.id)).map((r) => r.name ?? "")
	const red = new Set(previous.filter(testsMain))
	const fire = (t: CiType, r: CiRun, extra: Partial<CiEvent> = {}) => {
		if (next[t]?.includes(r.id)) return
		next[t]?.push(r.id)
		events.push({ at, type: t, run: r.id, branch: r.head_branch, workflow: r.name ?? "", ...(r.event ? { event: r.event } : {}), ...(r.head_sha ? { sha: r.head_sha } : {}), ...extra })
	}
	// Several failures can finish between polls. Only a newer success of
	// the same workflow supersedes them, regardless of API response order.
	mainRuns.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
	const resolved = new Set<string>()
	const failed = new Set<string>()
	for (const r of mainRuns) {
		const name = r.name ?? ""
		if (r.status !== "completed" || resolved.has(name)) continue
		if (r.conclusion === "failure") {
			failed.add(name)
			red.add(name)
			fire("main-red", r)
		} else if (r.conclusion === "success") {
			resolved.add(name)
			if (!failed.has(name) && red.delete(name)) fire("main-green", r)
		}
	}
	let running: CiRun | undefined
	for (const r of runs) {
		if (r.status === "queued") {
			const minutes = Math.floor((now - Date.parse(r.created_at)) / 60_000)
			if (minutes > CI_QUEUED_MIN) fire("ci-queued", r, { minutes })
		}
		if (r.status === "in_progress") {
			running ??= r
			// run_started_at is when the run was queued; updated_at moves when a job starts.
			const minutes = Math.floor((now - Date.parse(r.updated_at ?? r.created_at)) / 60_000)
			if (minutes > CI_SLOW_MIN) fire("ci-slow", r, { minutes })
		}
	}
	if (baseline) events.length = 0
	let hostStrainAt = lastStrainAt ?? null
	if (running && !baseline && (!hostStrainAt || now - Date.parse(hostStrainAt) >= CI_STRAIN_EVERY_MS)) {
		const h = host()
		if (h.load > CI_STRAIN_LOAD || h.freeGb < CI_STRAIN_FREE_GB) {
			events.push({ at, type: "host-strain", run: running.id, branch: running.head_branch, workflow: running.name ?? "", detail: `load ${h.load}, free+inactive ${h.freeGb.toFixed(1)} GB` })
			hostStrainAt = at
		}
	}
	return { events, fired: next, hostStrainAt, red: [...red] }
}

function vmStat(): string {
	try {
		return Bun.spawnSync(["vm_stat"]).stdout.toString()
	} catch {
		return ""
	}
}

export function parseFreeGb(out: string): number {
	const size = Number(/page size of (\d+) bytes/.exec(out)?.[1])
	const free = /Pages free:\s+(\d+)/.exec(out)?.[1]
	const inactive = /Pages inactive:\s+(\d+)/.exec(out)?.[1]
	if (!size || free === undefined || inactive === undefined) return Number.POSITIVE_INFINITY
	return ((Number(free) + Number(inactive)) * size) / 1e9
}

/** macOS: free+inactive pages from vm_stat (16 KiB pages), load from os.loadavg. */
function sampleHost(): HostSample {
	const load = Number((loadavg()[0] ?? 0).toFixed(2))
	// No reading (non-darwin, spawn failure, unparsable) => Infinity: the memory check is skipped.
	return { load, freeGb: parseFreeGb(vmStat()) }
}

/** Rotate BEFORE appending: a full ci.log moves to ci.log.1, this cycle's events land in the fresh file. */
export function appendCiEvents(eventsDir: string, events: Array<CiEvent | { at: string; type: string }>): void {
	if (!events.length) return
	const log = `${eventsDir}/ci.log`
	if (existsSync(log) && statSync(log).size > CI_LOG_MAX_BYTES) renameSync(log, `${log}.1`)
	appendFileSync(log, events.map((e) => `${JSON.stringify(e)}\n`).join(""))
}

async function pollCi(config: RepoConfig, prev: PollState | null, eventsDir: string, token: string): Promise<Pick<PollState, "ciFired" | "redWorkflows" | "hostStrainAt">> {
	const res = await fetch(`https://api.github.com/repos/${config.org}/${config.repo}/actions/runs?per_page=${CI_RUNS_PER_PAGE}`, { headers: ghHeaders(token) })
	if (!res.ok) throw new Error(`actions runs fetch HTTP ${res.status}`)
	const { workflow_runs } = (await res.json()) as { workflow_runs: CiRun[] }
	const r = ciTransitions(workflow_runs, Date.now(), config.defaultBranch ?? "main", prev?.ciFired, prev?.hostStrainAt, sampleHost, prev?.redWorkflows)
	appendCiEvents(eventsDir, r.events)
	return { ciFired: r.fired, redWorkflows: r.red, hostStrainAt: r.hostStrainAt }
}

type Snapshot = {
	state?: string
	isDraft?: boolean
	merged?: boolean
	mergedAt?: string | null
	updatedAt?: string
	headOid?: string | null
	checks?: string | null
	reviewDecision?: string | null
	mergeable?: string | null
}

const NON_FAILURE_CHECK_STATES = new Set([
	"CANCELLED", "SUCCESS", "NEUTRAL", "SKIPPED", "IN_PROGRESS", "PENDING", "QUEUED", "WAITING",
])

export function checkRollupState(rollup: CheckRollup | null | undefined): string | null {
	if (!rollup || (rollup.state !== "FAILURE" && rollup.state !== "ERROR")) return rollup?.state ?? null
	const { checkRunCountsByState, statusContextCountsByState } = rollup.contexts
	const hasCancellation = checkRunCountsByState.some(({ state, count }) => count > 0 && state === "CANCELLED")
	const hasFailure = checkRunCountsByState.some(({ state, count }) => count > 0 && !NON_FAILURE_CHECK_STATES.has(state))
		|| statusContextCountsByState.some(({ state, count }) => count > 0 && (state === "FAILURE" || state === "ERROR"))
	return hasCancellation && !hasFailure ? "CANCELLED" : rollup.state
}

/**
 * Merge-state transition. UNKNOWN (GitHub still computing), or any other
 * value, keeps the stored state, so a conflict fires once per MERGEABLE -> CONFLICTING change.
 */
export function conflictTransition(prev: string | null | undefined, now: Pr["mergeable"]): { mergeable: string | null; fire: boolean } {
	if (now !== "MERGEABLE" && now !== "CONFLICTING") return { mergeable: prev ?? null, fire: false }
	return { mergeable: now, fire: now === "CONFLICTING" && prev !== "CONFLICTING" }
}

type CommentPayload = {
	id: number
	author: string
	createdAt: string
	kind: "issue" | "review" | "review-thread"
	path?: string
	line?: number | null
	inReplyToId?: number
	body: string
}

const COMMENT_BODY_CAP = 2000

function capBody(body: string | null | undefined): string {
	const s = (body ?? "").trim()
	return s.length > COMMENT_BODY_CAP ? `${s.slice(0, COMMENT_BODY_CAP)}\n…[truncated]` : s
}

function ghHeaders(token: string): Record<string, string> {
	return { authorization: `bearer ${token}`, "user-agent": "gh-status-poller", accept: "application/vnd.github+json" }
}

/** Targeted follow-up fetch for ONE PR, run only when the cursor in poll() detected new activity. */
async function fetchNewComments(owner: string, repo: string, prNumber: number, sinceAt: string, token: string): Promise<CommentPayload[]> {
	const headers = ghHeaders(token)
	const base = `https://api.github.com/repos/${owner}/${repo}`
	const sinceMs = Date.parse(sinceAt)

	const [issueRes, reviewCommentRes, reviewRes] = await Promise.all([
		fetch(`${base}/issues/${prNumber}/comments?sort=updated&direction=desc&per_page=30`, { headers }),
		fetch(`${base}/pulls/${prNumber}/comments?sort=updated&direction=desc&per_page=30`, { headers }),
		fetch(`${base}/pulls/${prNumber}/reviews?per_page=30`, { headers }),
	])
	if (!issueRes.ok) throw new Error(`issue comments fetch HTTP ${issueRes.status}`)
	if (!reviewCommentRes.ok) throw new Error(`review comments fetch HTTP ${reviewCommentRes.status}`)
	if (!reviewRes.ok) throw new Error(`reviews fetch HTTP ${reviewRes.status}`)

	const issueComments = (await issueRes.json()) as Array<{
		id: number
		user: { login: string } | null
		created_at: string
		updated_at: string
		body: string | null
	}>
	const reviewComments = (await reviewCommentRes.json()) as Array<{
		id: number
		user: { login: string } | null
		created_at: string
		updated_at: string
		body: string | null
		path: string
		line: number | null
		original_line: number | null
		in_reply_to_id?: number
	}>
	const reviews = (await reviewRes.json()) as Array<{
		id: number
		user: { login: string } | null
		submitted_at: string | null
		body: string | null
	}>

	const out: CommentPayload[] = []

	for (const c of issueComments) {
		if (Date.parse(c.updated_at) <= sinceMs) continue
		out.push({ id: c.id, author: c.user?.login ?? "unknown", createdAt: c.created_at, kind: "issue", body: capBody(c.body) })
	}
	for (const c of reviewComments) {
		if (Date.parse(c.updated_at) <= sinceMs) continue
		out.push({
			id: c.id,
			author: c.user?.login ?? "unknown",
			createdAt: c.created_at,
			kind: "review-thread",
			path: c.path,
			line: c.line ?? c.original_line ?? null,
			inReplyToId: c.in_reply_to_id,
			body: capBody(c.body),
		})
	}
	for (const r of reviews) {
		// Bare Approve/Request-changes with no written comment carries no text;
		// the state transition itself is already an approved / changes-requested
		// event, so skip it here.
		if (!r.submitted_at || Date.parse(r.submitted_at) <= sinceMs) continue
		if (!r.body || !r.body.trim()) continue
		out.push({ id: r.id, author: r.user?.login ?? "unknown", createdAt: r.submitted_at, kind: "review", body: capBody(r.body) })
	}

	out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	return out
}

/** Atomic write: agents reading concurrently never see a partial file. */
async function writeAtomic(path: string, content: string): Promise<void> {
	const tmp = `${path}.tmp`
	await Bun.write(tmp, content)
	renameSync(tmp, path)
}

/** Create-only marker for a monotonic fact. */
async function touch(path: string): Promise<void> {
	if (!(await Bun.file(path).exists())) await Bun.write(path, `${new Date().toISOString()}\n`)
}

type TimelineEvent = {
	at: string
	// GitHub object id of the comment/review behind a "commented" event —
	// lets a session skip fires for events it posted itself (self-echo
	// exclusion; the router matches against the role's posted-ids file).
	id?: number
	type: "merged" | "closed" | "checks-success" | "checks-failure" | "checks-cancelled" | "approved" | "changes-requested" | "commented" | "ready-stale" | "conflict"
	actor?: string
	body?: string
	kind?: string
	path?: string
	line?: number | null
	inReplyToId?: number
	sha?: string | null
}

// The watcher saves a byte position in each append-only timeline.
async function appendEvent(eventsDir: string, key: string | number, ev: TimelineEvent): Promise<void> {
	// key: bare number = PR, string = full prefix e.g. "issue-954"
	const name = typeof key === "number" ? `pr-${key}` : key
	const { appendFileSync } = await import("node:fs")
	appendFileSync(`${eventsDir}/${name}.log`, `${JSON.stringify(ev)}\n`)
}

async function readPrevState(stateFile: string): Promise<PollState | null> {
	try {
		return (await Bun.file(stateFile).json()) as PollState
	} catch {
		return null
	}
}

/**
 * Drop the files of PRs that left the tracked window and have been merged or
 * closed for PRUNE_AFTER_MS, and of issues whose log has been idle that long.
 * Open PRs outside the window keep their files: their state is unknown.
 */
export async function pruneOld(statusDir: string, eventsDir: string, window: Set<number>): Promise<void> {
	const { readdirSync, rmSync, statSync } = await import("node:fs")
	const cutoff = Date.now() - PRUNE_AFTER_MS
	const events = readdirSync(eventsDir)
	for (const f of readdirSync(statusDir)) {
		const m = /^pr-(\d+)\.json$/.exec(f)
		if (!m) continue
		const n = Number(m[1])
		if (window.has(n)) continue
		let snap: Snapshot
		try {
			snap = (await Bun.file(`${statusDir}/${f}`).json()) as Snapshot
		} catch {
			continue
		}
		if (snap.state === "OPEN") continue
		const last = Date.parse(snap.mergedAt ?? snap.updatedAt ?? "")
		if (!Number.isFinite(last) || last > cutoff) continue
		rmSync(`${statusDir}/${f}`, { force: true })
		for (const e of events) if (e.startsWith(`pr-${n}.`)) rmSync(`${eventsDir}/${e}`, { force: true })
	}
	for (const e of events) {
		const m = /^issue-(\d+)\.log$/.exec(e)
		if (!m) continue
		let mtime: number
		try {
			mtime = statSync(`${eventsDir}/${e}`).mtimeMs
		} catch {
			continue
		}
		if (mtime > cutoff) continue
		for (const f of events) if (f.startsWith(`issue-${m[1]}.`)) rmSync(`${eventsDir}/${f}`, { force: true })
	}
}

/**
 * ISSUE comment events — one repo-wide REST call per cycle
 * (`issues/comments?since=<cursor>`), mirroring the PR comment pattern:
 * `events/issue-<n>.comments.json` payload plus append-only
 * `events/issue-<n>.log` JSONL. First run records the cursor and never fires.
 * Comments whose issue is a PR are skipped — the PR flow owns those
 * (in-window PRs matched by number; out-of-window checked via a per-cycle
 * `issues/{n}` lookup, only on new-comment transitions). All authors are
 * emitted (bot included) — consumers filter by `actor`, same contract as the
 * PR events.
 */
async function pollIssueComments(
	config: RepoConfig,
	prevCursor: string | null | undefined,
	prNumbers: Set<number>,
	eventsDir: string,
	token: string,
): Promise<string> {
	const nowIso = new Date().toISOString()
	if (!prevCursor) return nowIso // baseline only — never fire on first sight

	const base = `https://api.github.com/repos/${config.org}/${config.repo}`
	const res = await fetch(`${base}/issues/comments?since=${encodeURIComponent(prevCursor)}&per_page=100&sort=updated&direction=asc`, {
		headers: ghHeaders(token),
	})
	if (!res.ok) throw new Error(`issue comments fetch HTTP ${res.status}`)
	const comments = (await res.json()) as Array<{
		id: number
		issue_url: string
		user: { login: string } | null
		created_at: string
		updated_at: string
		body: string | null
	}>

	const prevMs = Date.parse(prevCursor)
	let cursor = prevCursor
	const byIssue = new Map<number, typeof comments>()
	for (const c of comments) {
		if (Date.parse(c.updated_at) <= prevMs) continue // since= is inclusive
		if (Date.parse(c.updated_at) > Date.parse(cursor)) cursor = c.updated_at
		const n = Number(c.issue_url.split("/").pop())
		if (!Number.isFinite(n) || prNumbers.has(n)) continue
		if (!byIssue.has(n)) byIssue.set(n, [])
		byIssue.get(n)?.push(c)
	}

	for (const [n, list] of byIssue) {
		// out-of-window PR comments also arrive on this endpoint — skip them
		const issueRes = await fetch(`${base}/issues/${n}`, { headers: ghHeaders(token) })
		if (issueRes.ok && ((await issueRes.json()) as { pull_request?: unknown }).pull_request) continue

		const payload = list.map((c) => ({ issue: n, id: c.id, author: c.user?.login ?? "unknown", createdAt: c.created_at, body: capBody(c.body) }))
		await writeAtomic(`${eventsDir}/issue-${n}.comments.json`, `${JSON.stringify(payload, null, "\t")}\n`)
		for (const p of payload) {
			await appendEvent(eventsDir, `issue-${n}`, { at: p.createdAt, type: "commented", id: p.id, actor: p.author, body: p.body })
		}
	}
	return cursor
}

/**
 * Board-change probe — configs with a `board` block only. One 1-point GraphQL
 * query (`projectV2.updatedAt`) per cycle; a board-snapshot refresh (the
 * expensive multi-page search, ~15 points) runs ONLY when the stamp moved.
 * Agents then read the snapshot file with zero API calls of their own.
 * The refresh subprocess passes --force: probe-gating already rate-limits, and
 * the tool's own debounce would silently swallow a change that lands within
 * 60s of an earlier refresh. The new stamp is stored only after a successful
 * refresh, so a failed run self-heals by retrying on the next cycle.
 * Known blind spot: an issue TITLE edit may not bump projectV2.updatedAt —
 * the title stales until the next real board change. Field edits, adds,
 * status flips, and closes all bump it.
 */
async function probeBoard(config: RepoConfig, prevUpdatedAt: string | null | undefined, token: string): Promise<string | null | undefined> {
	if (!config.board) return undefined
	const { owner, projectNumber } = config.board
	const query = `query { organization(login: "${owner}") { projectV2(number: ${projectNumber}) { updatedAt } } }`
	const res = await fetch("https://api.github.com/graphql", {
		method: "POST",
		headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ query }),
	})
	if (!res.ok) throw new Error(`board probe HTTP ${res.status}`)
	const body = (await res.json()) as { data?: { organization: { projectV2: { updatedAt: string } | null } | null }; errors?: unknown }
	const updatedAt = body.data?.organization?.projectV2?.updatedAt
	if (!updatedAt) throw new Error(`board probe errors: ${JSON.stringify(body.errors ?? body)}`)
	if (prevUpdatedAt === updatedAt) return updatedAt

	const script = new URL("../board-snapshot/board-snapshot.mjs", import.meta.url).pathname
	// GH_TOKEN via env (not argv) so the child skips its own token read.
	const proc = Bun.spawn(["bun", script, config.name, "--force"], { stdout: "inherit", stderr: "inherit", env: { ...process.env, GH_TOKEN: token } })
	if ((await proc.exited) !== 0) throw new Error("board-snapshot refresh exited non-zero")
	return updatedAt
}

async function pollRepo(config: RepoConfig, token = readToken(config)) {
	const base = `${varDir(config.name)}/gh-status`
	const statusDir = `${base}/status`
	const eventsDir = `${base}/events`
	const stateFile = `${statusDir}/state.json`
	const { mkdirSync } = await import("node:fs")
	mkdirSync(statusDir, { recursive: true })
	mkdirSync(eventsDir, { recursive: true })

	const prevState = await readPrevState(stateFile)
	const prevCursors = prevState?.commentCursors ?? {}
	let newMerge = false

	const res = await fetch("https://api.github.com/graphql", {
		method: "POST",
		headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ query: QUERY, variables: { owner: config.org, name: config.repo } }),
	})
	if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`)
	const body = (await res.json()) as { data?: { repository: { pullRequests: { nodes: Pr[] } } }; errors?: unknown }
	if (!body.data) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`)

	const prs = body.data.repository.pullRequests.nodes
	const fetchedAt = new Date().toISOString()
	const nextCursors: Record<string, { count: number; lastAt: string | null }> = {}

	for (const pr of prs) {
		const rollup = checkRollupState(pr.commits.nodes[0]?.commit.statusCheckRollup)
		const sha = pr.commits.nodes[0]?.commit.oid ?? null

		const commentsTotal = pr.comments.totalCount
		const commentsLatest = pr.comments.nodes[0]?.updatedAt ?? null
		const reviewsTotal = pr.reviews.totalCount
		const reviewsLatest = pr.reviews.nodes[0]?.updatedAt ?? null
		const commentCount = commentsTotal + reviewsTotal
		const lastCommentAt = [commentsLatest, reviewsLatest].filter((d): d is string => !!d).sort().pop() ?? null

		// The previous snapshot is the transition detector for every event
		// that follows — read it BEFORE overwriting.
		let prev: Snapshot | null = null
		try {
			prev = JSON.parse(await Bun.file(`${statusDir}/pr-${pr.number}.json`).text())
		} catch {
			prev = null
		}

		const merge = conflictTransition(prev?.mergeable, pr.mergeable)

		const snapshot = {
			number: pr.number,
			state: pr.state,
			isDraft: pr.isDraft,
			merged: pr.merged,
			mergedAt: pr.mergedAt,
			mergeSha: pr.mergeCommit?.oid ?? null,
			closedAt: pr.closedAt,
			branch: pr.headRefName,
			labels: pr.labels?.nodes.map(label => label.name) ?? [],
			title: pr.title,
			checks: rollup,
			reviewDecision: pr.reviewDecision, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
			mergeable: merge.mergeable, // MERGEABLE | CONFLICTING | null; UNKNOWN keeps the last known
			commentCount, // issue comments + reviews combined
			lastCommentAt,
			updatedAt: pr.updatedAt,
			headOid: sha,
			fetchedAt,
		}
		await writeAtomic(`${statusDir}/pr-${pr.number}.json`, `${JSON.stringify(snapshot, null, "\t")}\n`)

		// Ready-stale: a READY (non-draft, open) PR whose head moved while ready —
		// someone pushed without flipping draft first, so the manager's final
		// check is void until it re-runs. Fires once per push, since the next
		// snapshot carries the new head.
		if (pr.state === "OPEN" && !pr.isDraft && prev?.state === "OPEN" && prev.isDraft === false && prev.headOid && sha && prev.headOid !== sha) {
			await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "ready-stale", sha })
		}

		if (pr.state === "OPEN" && merge.fire) await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "conflict", sha })

		if (pr.merged) {
			const marker = `${eventsDir}/pr-${pr.number}.merged`
			if (!(await Bun.file(marker).exists())) {
				await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "merged", sha: pr.mergeCommit?.oid ?? null })
				newMerge = true
			}
			await touch(marker)
		} else if (pr.state === "CLOSED" && prev?.state !== "CLOSED") {
			await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "closed" })
		}

		// CI rollup: an outcome is news when it differs from the last one seen,
		// or when it belongs to a new head.
		const headMoved = !!sha && prev?.headOid !== sha
		if (rollup === "SUCCESS") {
			if (prev?.checks !== "SUCCESS" || headMoved) await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "checks-success", sha })
		} else if (rollup === "CANCELLED") {
			if (prev?.checks !== "CANCELLED" || headMoved) await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "checks-cancelled", sha })
		} else if (rollup === "FAILURE" || rollup === "ERROR") {
			if ((prev?.checks !== "FAILURE" && prev?.checks !== "ERROR") || headMoved) await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "checks-failure", sha })
		}

		// Approval decision, same shape.
		if (pr.reviewDecision === "APPROVED" && prev?.reviewDecision !== "APPROVED") {
			const rv = pr.reviews.nodes[0]
			await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "approved", actor: rv?.author?.login, body: capBody(rv?.body) })
		} else if (pr.reviewDecision === "CHANGES_REQUESTED" && prev?.reviewDecision !== "CHANGES_REQUESTED") {
			const rv = pr.reviews.nodes[0]
			await appendEvent(eventsDir, pr.number, { at: fetchedAt, type: "changes-requested", actor: rv?.author?.login, body: capBody(rv?.body) })
		}

		// Comment/review activity — cursor-based. No baseline (PR unseen since
		// this poller last started, or new to the tracked window) => record
		// the cursor only, never fire.
		const prevCursor = prevCursors[String(pr.number)]
		if (prevCursor !== undefined && commentCount > prevCursor.count) {
			try {
				const sinceAt = prevCursor.lastAt ?? new Date(0).toISOString()
				const newComments = await fetchNewComments(config.org, config.repo, pr.number, sinceAt, token)
				await writeAtomic(`${eventsDir}/pr-${pr.number}.comments.json`, `${JSON.stringify(newComments, null, "\t")}\n`)
				for (const c of newComments) {
					await appendEvent(eventsDir, pr.number, { at: c.createdAt, type: "commented", id: c.id, actor: c.author, kind: c.kind, path: c.path, line: c.line, inReplyToId: c.inReplyToId, body: c.body })
				}
			} catch (e) {
				console.error(`${new Date().toISOString()} pr-${pr.number} comments payload fetch failed: ${e instanceof Error ? e.message : e}`)
			}
		}
		nextCursors[String(pr.number)] = { count: commentCount, lastAt: lastCommentAt }
	}

	let boardUpdatedAt = prevState?.boardUpdatedAt ?? null
	try {
		boardUpdatedAt = (await probeBoard(config, boardUpdatedAt, token)) ?? null
	} catch (e) {
		// keep the previous stamp — the change (if any) re-triggers next cycle
		console.error(`${new Date().toISOString()} [${config.name}] board probe failed: ${e instanceof Error ? e.message : e}`)
	}

	let issueCommentCursor = prevState?.issueCommentCursor ?? null
	try {
		issueCommentCursor = await pollIssueComments(config, issueCommentCursor, new Set(prs.map((p) => p.number)), eventsDir, token)
	} catch (e) {
		// keep the previous cursor — missed comments re-fetch next cycle
		console.error(`${new Date().toISOString()} [${config.name}] issue comments poll failed: ${e instanceof Error ? e.message : e}`)
	}

	let ci: Pick<PollState, "ciFired" | "redWorkflows" | "hostStrainAt"> = { ciFired: prevState?.ciFired, redWorkflows: prevState?.redWorkflows, hostStrainAt: prevState?.hostStrainAt }
	try {
		ci = await pollCi(config, prevState, eventsDir, token)
	} catch (e) {
		// keep the previous CI state — the next cycle re-evaluates
		console.error(`${new Date().toISOString()} [${config.name}] ci poll failed: ${e instanceof Error ? e.message : e}`)
	}

	let release: Record<string, unknown> = {}
	if (config.releaseModule) {
		try {
			const result = await (await import(config.releaseModule)).pollRelease(config, prevState ?? {}, ghHeaders(token))
			appendCiEvents(eventsDir, result.events)
			release = result.state
		} catch (e) {
			console.error(`${new Date().toISOString()} [${config.name}] release poll failed: ${e instanceof Error ? e.message : e}`)
		}
	}

	let prunedAt = prevState?.prunedAt ?? null
	if (!prunedAt || Date.parse(prunedAt) < Date.now() - PRUNE_EVERY_MS) {
		try {
			await pruneOld(statusDir, eventsDir, new Set(prs.map((p) => p.number)))
			prunedAt = fetchedAt
		} catch (e) {
			console.error(`${new Date().toISOString()} [${config.name}] prune failed: ${e instanceof Error ? e.message : e}`)
		}
	}

	if (newMerge && config.checkout) reapMergedWorktrees(config.checkout)

	const state: PollState = { fetchedAt, prs: prs.map((p) => p.number), commentCursors: nextCursors, boardUpdatedAt, issueCommentCursor, prunedAt, ...ci, ...release }
	await writeAtomic(stateFile, `${JSON.stringify(state, null, "\t")}\n`)
}

// cleanup-worktrees keeps live and unsaved trees and holds its own lock; it runs detached so the poll never waits on it.
function reapMergedWorktrees(checkout: string): void {
	const script = `${import.meta.dir}/../launchers/cleanup-worktrees.sh`
	try {
		Bun.spawn(["bash", script, "--apply"], { cwd: checkout, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref()
	} catch (e) {
		console.error(`${new Date().toISOString()} worktree reap failed to start: ${e instanceof Error ? e.message : e}`)
	}
}

async function routeOnce(name: string, state: string, env: Record<string, string>): Promise<void> {
	try {
		const child = Bun.spawn([process.execPath, "--config=/dev/null", "--no-env-file", `${import.meta.dir}/../watch/route.ts`, "--once"], {
			cwd: state, stdin: "ignore", stdout: "inherit", stderr: "inherit",
			env: { ...process.env, AGENT_STATE_DIR: state, ...env },
		})
		if (await child.exited !== 0) console.error(`[${name}] watcher exited ${child.exitCode}`)
	} catch (error) {
		console.error(`[${name}] watcher failed: ${error}`)
	}
}

/** Repos without a config: boot-report saves the checkout, whose own gh login polls it. */
function bootedRepos(): { config: RepoConfig; token: () => string }[] {
	const root = reposDir()
	return (existsSync(root) ? readdirSync(root) : []).filter(name => existsSync(join(root, name, "session-bus"))).map(name => {
		const file = join(root, name, "checkout")
		const cwd = existsSync(file) ? readFileSync(file, "utf8").trim() : ""
		const run = (command: string, ...args: string[]) =>
			execFileSync(command, args, { cwd, env: { ...process.env, GH_TOKEN: "" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
		const [org = "", repo = ""] = (cwd && existsSync(cwd) && originRepo(cwd) || "").split("/")
		let defaultBranch = "main"
		if (repo) {
			try {
				defaultBranch = run("git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD").replace(/^origin\//, "")
			} catch {}
		}
		return { config: { name: `repos/${name}`, org, repo, defaultBranch } as RepoConfig, token: () => {
			try {
				return run("gh", "auth", "token")
			} catch {
				throw new Error(`no gh login for ${cwd}`)
			}
		} }
	})
}

async function poll(): Promise<void> {
	const configured = existsSync(configDir()) ? loadAllConfigs() as RepoConfig[] : []
	const targets = [...configured.map(config => ({ config, token: () => readToken(config) as string })), ...bootedRepos()]
	for (const { config, token: login } of targets) {
		const state = varDir(config.name)
		let watching = false
		const prepare = () => {
			try {
				prepareWatcher(state)
				watching = true
			} catch (error) {
				console.error(`[${config.name}] watcher setup failed: ${error}`)
			}
		}
		// A repo's first poll finds old merges and comments: start reading after them.
		const polled = join(state, "gh-status/status/state.json")
		const first = Boolean(config.repo) && !existsSync(polled)
		if (!first) prepare()
		let token = ""
		try {
			// A repo without a GitHub remote still gets worker results and inbox notes.
			if (config.repo) {
				token = login()
				await pollRepo(config, token)
			}
		} catch (e) {
			console.error(`${new Date().toISOString()} [${config.name}] poll failed: ${e instanceof Error ? e.message : e}`)
		}
		if (first) {
			if (existsSync(polled)) rmSync(join(state, "watch-cursors/positions.json"), { force: true })
			prepare()
		}
		// Drain local inboxes even if this GitHub cycle failed. Isolate each
		// repo's gh identity and finish routing before the next poll.
		if (!watching) continue
		await routeOnce(config.name, state, { GH_TOKEN: token, GH_REPO: config.repo ? `${config.org}/${config.repo}` : "" })
	}
}

const isMain = import.meta.main
if (isMain) {
	console.log(`gh-status poller up — polling configured and booted repos every ${POLL_MS / 1000}s`)
	while (true) {
		await poll()
		await Bun.sleep(POLL_MS)
	}
}

export { poll, pollRepo }
