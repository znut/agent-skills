import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const SOURCE_LINES = 5
const COMMENT_CHARS = 500
const FINDING_CHARS = 1500
const REASON_CHARS = 200
const FAILED_JOBS_SHOWN = 2
const NO_START_MS = 15 * 60_000
const STALL_MS = 60 * 60_000
const ABANDONED_MS = 3 * 24 * 60 * 60_000
const WAIT_POLL_MS = 60_000
const CODEX = /^chatgpt-codex-connector(\[bot\])?$/
const FAILED = new Set(["failure", "timed_out", "startup_failure"])

export type TimelineEvent = { at?: string; type?: string; id?: number; actor?: string; body?: string; kind?: string; path?: string; line?: number | null; inReplyToId?: number; sha?: string | null }
type ReplyTarget = { thread: number } | { quote: string }
type Run = { id: number; status: string; conclusion: string | null }
type Job = {
	id: number
	name: string
	conclusion: string | null
	runner_name?: string | null
	run_attempt?: number
	steps?: { name: string; conclusion: string | null }[]
}

const quote = (text: string) => JSON.stringify(text)
const sha9 = (sha?: string | null) => (sha ? sha.slice(0, 9) : "")
const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const redact = (text: string) =>
	text
		.replace(/(gh[pousr]_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]{12,}/g, "[redacted]")
		.replace(/bearer [A-Za-z0-9._~+/=-]{12,}/gi, "bearer [redacted]")
const clean = (body?: string | null) => redact((body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim())

function gh(path: string, ...flags: string[]): string | null {
	// launchd has no checkout. The poller supplies the config's identity and repo.
	const repo = process.env.GH_REPO
	if (repo && !process.env.GH_TOKEN) return null
	const result = spawnSync(repo ? "gh" : "bgh", ["api", ...flags, repo ? path.replace("{owner}/{repo}", repo) : path], {
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, maxBuffer: 256 * 1024 * 1024,
	})
	return result.status === 0 ? result.stdout : null
}

export function ghJson<T>(path: string): T | null {
	const text = gh(path)
	if (text === null) return null
	try {
		return JSON.parse(text) as T
	} catch {
		return null
	}
}

export function capSources(lines: string[]): string[] {
	const counts = new Map<string, number>()
	const out: string[] = []
	for (const raw of lines) {
		const line = raw.replace(/[\r\n]+/g, " ")
		const id = line.split(" ", 1)[0]
		const seen = (counts.get(id) ?? 0) + 1
		counts.set(id, seen)
		if (seen <= SOURCE_LINES) out.push(line)
	}
	for (const [id, seen] of counts) if (seen > SOURCE_LINES) out.push(`${id} +${seen - SOURCE_LINES} more`)
	return out
}

// A step killed by its timeout exits 124 (timeout), 137 (SIGKILL) or 143 (SIGTERM).
const TIME_LIMIT = /Process completed with exit code (124|137|143)\b/

export function logReason(log: string, step = ""): string {
	const lines: { line: string; text: string }[] = []
	let script = false
	for (const raw of log.split(/\r?\n/)) {
		const line = raw.replace(/^\d{4}-\d\d-\d\dT\S+Z ?/, "").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim()
		if (!line) continue
		// "##[group]Run …" echoes the step's own script and env; its lines are source text, not output
		if (line.startsWith("##[group]Run ")) script = true
		else if (script && line.startsWith("##[endgroup]")) script = false
		else if (!script) lines.push({ line, text: line.replace(/^##\[[a-z]+\]/, "") })
	}
	const exit = (text: string) => /exit code \d+/.test(text)
	const failed = lines.find(({ text }) => text.includes("Failed:"))
	const killed = lines.map(({ text }) => TIME_LIMIT.exec(text)).find(Boolean)
	let reason: string
	if (killed) {
		const task = failed?.text.replace(/^.*Failed:\s*/, "")
		reason = `${task ? `${task} ` : ""}killed at the step time limit (exit ${killed[1]})`
	} else {
		const pick = failed
			?? lines.find(({ line, text }) => !exit(text) && (/\berror\b/i.test(line) || /\bFAIL\b/.test(text)))
			?? lines.find(({ text }) => exit(text))
		reason = pick?.text ?? ""
	}
	if (!reason) return step
	return cap(redact(step ? `${step}: ${reason}` : reason), REASON_CHARS)
}

function runnerFault(text: string): boolean {
	return /\bexit(?: code)? 124\b/i.test(text)
		|| /\brunner[-_ ](?:fault|failure|error|offline|unavailable|disconnected)\b/i.test(text)
		|| /\brunner\b.*(?:lost communication|shutdown|shut down|went offline|disconnected|not available|stopped responding)/i.test(text)
		|| /lost (?:communication|connection) with (?:the )?(?:self-hosted )?runner|no (?:available )?runners? (?:matching|available)/i.test(text)
}

export type Failure = { detail: string; infrastructure: boolean }

function failedJobs(runs: Run[], withRunner: boolean): Failure {
	const jobs: Job[] = []
	for (const run of runs) {
		const listed = ghJson<{ jobs: Job[] }>(`repos/{owner}/{repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`)
		for (const job of listed?.jobs ?? []) if (job.conclusion && FAILED.has(job.conclusion)) jobs.push(job)
	}
	if (!jobs.length) return { detail: "", infrastructure: false }
	let infrastructure = false
	const described = jobs.map((job) => {
		const logs = `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`
		const step = job.steps?.find((s) => s.conclusion && FAILED.has(s.conclusion))?.name ?? ""
		const log = gh(logs, "--allow-escape-sequences") ?? gh(logs) ?? ""
		const reason = logReason(log, step)
		if (job.conclusion === "startup_failure" || runnerFault(reason) || runnerFault(job.name)
			|| log.split("\n").some(line => line.includes("##[error]") && runnerFault(line))) infrastructure = true
		const where = withRunner ? `${job.runner_name ? `@${job.runner_name}` : ""} #${job.run_attempt ?? 1}` : ""
		return { bare: !reason || /Process completed with exit code \d+\.?$/.test(reason), text: `${job.name}${where}${reason ? ` ${quote(reason)}` : ""}` }
	})
	// a gate job with no reason or only "exit code 1" fails because another job failed; show it only when nothing else explains the red
	const shown = described.some((d) => !d.bare) ? described.filter((d) => !d.bare) : described
	const parts = shown.slice(0, FAILED_JOBS_SHOWN).map((d) => d.text)
	if (shown.length > FAILED_JOBS_SHOWN) parts.push(`+${shown.length - FAILED_JOBS_SHOWN} more`)
	return { detail: ` [${parts.join(", ")}]`, infrastructure }
}

function codexFinding(event: TimelineEvent): string {
	const body = event.body ?? ""
	const badge = /!\[(P\d) Badge\]/.exec(body)?.[1] ?? "finding"
	const lines = body
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/<[^>]*>/g, "")
		.replace(/\*\*/g, "")
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line && !/^Useful\? React with/.test(line))
	const [title = "", ...rest] = lines
	const text = rest.length ? `${title}${/[.!?]$/.test(title) ? "" : "."} ${rest.join(" ")}` : title
	return `codex ${badge} [${event.path ?? ""}:L${event.line ?? "?"}:${quote(cap(redact(text), FINDING_CHARS))}]`
}

const NOT_FOR_PM = new Set(["checks-success", "checks-failure", "checks-cancelled", "ready-stale"])

const quoteTarget = (body: string): ReplyTarget => ({ quote: cap(body.split("\n")[0].trim(), REASON_CHARS) })
const reviewKey = (actor: string, body: string) => `${actor.replace(/\[bot\]$/, "")}\n${body}`
const threadTarget = (event: TimelineEvent): ReplyTarget =>
	typeof event.id === "number" ? { thread: event.inReplyToId ?? event.id } : quoteTarget(clean(event.body))

export function timelineLines(source: string, number: string, events: TimelineEvent[], codexCursor: string, withTargets: boolean): string[] {
	const id = `${source}:${number}`
	const out: string[] = []
	const push = (line: string, targets: ReplyTarget[] = []) =>
		out.push(withTargets && targets.length ? `${line}\t${JSON.stringify(targets)}` : line)
	const said = new Set<string>()
	let threads: { actor: string; items: string[]; targets: ReplyTarget[] } | null = null
	const flush = () => {
		if (threads) push(`${id} ${threads.actor} comments [${threads.items.join(", ")}]`, threads.targets)
		threads = null
	}
	for (const event of events) {
		if (!event?.type || NOT_FOR_PM.has(event.type)) continue
		const actor = event.actor ?? "unknown"
		if (event.type === "commented" && event.kind === "review-thread" && !CODEX.test(actor)) {
			const item = `${event.path ?? ""}:L${event.line ?? "?"}:${quote(cap(clean(event.body), COMMENT_CHARS))}`
			if (threads?.actor === actor) {
				threads.items.push(item)
				threads.targets.push(threadTarget(event))
			} else {
				flush()
				threads = { actor, items: [item], targets: [threadTarget(event)] }
			}
			continue
		}
		flush()
		const body = clean(event.body)
		const text = body ? ` [${quote(cap(body, COMMENT_CHARS))}]` : ""
		const comment = () => {
			const key = reviewKey(actor, body)
			if (said.has(key)) return
			said.add(key)
			push(`${id} ${actor} comments${text}`, [quoteTarget(body)])
		}
		if (event.type === "commented") {
			if (CODEX.test(actor)) {
				const raw = event.body ?? ""
				const answered = /"code_review":\{"commit_sha":"([0-9a-f]+)","has_any_findings":(\w+),"has_unresolved_findings":\w+,"status":"completed"/.exec(raw)
					?? /Reviewed commit:\*\* `([0-9a-f]{7,40})`/.exec(raw)
				if (answered && codexCursor) markAnswered(codexCursor, answered[1])
				if (raw.includes("codex-review-receipt")) continue
				if (raw.includes("codex-review-state")) continue
				if (event.kind === "review-thread") {
					push(`${id} ${codexFinding(event)}`, [threadTarget(event)])
					continue
				}
			}
			if (body) comment()
		} else if (event.type === "approved") {
			if (body) comment()
		} else if (event.type === "changes-requested") {
			if (body) said.add(reviewKey(actor, body))
			push(`${id} ${actor} requests-changes${text}`, body ? [quoteTarget(body)] : [])
		} else out.push(`${id} ${event.type}${event.sha ? ` ${sha9(event.sha)}` : ""}`)
	}
	flush()
	return capSources(out)
}

export type CiLogEvent = {
	type?: string; run?: number; branch?: string; workflow?: string; event?: string; sha?: string
	outcome?: string; built?: string[]; skipped?: string[]; reason?: string; channel?: string; target?: string; detail?: string
	tenants?: string[]
}

function releaseLine(event: CiLogEvent): string {
	const reason = event.reason ? ` [${quote(cap(redact(event.reason), REASON_CHARS))}]` : ""
	if (event.type === "release-promoted") {
		const tenants = event.tenants?.length ? ` [${event.tenants.join(",")}]` : ""
		return `release:${event.channel} promoted ${sha9(event.sha)}${tenants}`
	}
	if (event.type === "release-red") return `release:${event.channel} red${reason}`
	if (event.type === "deploy-live") return `deploy:${event.target} ${sha9(event.sha)} live`
	if (event.outcome !== "published") return `release:${event.run} ${event.outcome}${reason}`
	const apps = [event.built?.length && `built: ${event.built.join(",")}`, event.skipped?.length && `skipped: ${event.skipped.join(",")}`]
		.filter(Boolean).join(" ")
	return `release:${event.run} published ${sha9(event.sha)}${apps ? ` [${apps}]` : ""}`
}

const RELEASE_TYPES = new Set(["release-run", "release-promoted", "release-red", "deploy-live"])
const SKIP_CI = new Set(["host-strain", "ci-queued"])

export function ciLine(event: CiLogEvent, jobs: Map<number, Failure>) {
	const sha = event.sha ? ` ${sha9(event.sha)}` : ` run ${event.run ?? "?"}`
	const failure = event.type === "main-red" || event.type === "release-red" ||
		(event.type === "release-run" && /fail|timed[_ -]?out|error/i.test(event.outcome ?? ""))
	if (failure && event.run && !jobs.has(event.run)) {
		jobs.set(event.run, failedJobs([{ id: event.run, status: "completed", conclusion: "failure" }], false))
	}
	const job = event.run ? jobs.get(event.run) : undefined
	const infrastructure = job?.infrastructure || runnerFault([event.reason, event.detail, event.outcome].join(" "))
	let line = ""
	if (event.type === "main-red") {
		line = `main:red${sha}${job?.detail || (event.workflow ? ` [${quote(event.workflow)}]` : "")}`
	} else if (event.type === "main-green") line = `main:green${sha}`
	else if (RELEASE_TYPES.has(event.type ?? "")) line = releaseLine(event)
	else if (event.type && !SKIP_CI.has(event.type)) line = `ci:${event.type} ${event.branch ?? "?"} run ${event.run ?? "?"}`
	return { line, failure, infrastructure }
}

const ANSWERED_KEPT = 20
const answeredHeads = (cursor: string) => read(cursor).split("\n").filter(Boolean)
function markAnswered(cursor: string, sha: string) {
	const heads = answeredHeads(cursor).filter((head) => head !== sha)
	writeFileSync(cursor, `${[...heads, sha].slice(-ANSWERED_KEPT).join("\n")}\n`)
}

export function pushedAt(ref: string, sha: string): number {
	const pushes = ghJson<Array<{ after: string; timestamp: string }>>(
		`repos/{owner}/{repo}/activity?ref=${encodeURIComponent(`refs/heads/${ref}`)}&per_page=100`,
	)
	const push = (pushes ?? []).find((entry) => entry.after === sha)
	return push ? Date.parse(push.timestamp) : Number.NaN
}

export function codexApproval(pr: string, codexCursor: string): string[] {
	const live = ghJson<{ state: string; draft: boolean; head: { sha: string; ref: string } }>(`repos/{owner}/{repo}/pulls/${pr}`)
	if (!live || live.state !== "open" || live.draft || !live.head?.sha) return []
	if (answeredHeads(codexCursor).some((head) => live.head.sha.startsWith(head))) return []
	const since = pushedAt(live.head.ref, live.head.sha)
	if (!Number.isFinite(since)) return []
	const reactions = ghJson<Array<{ content: string; created_at: string; user: { login: string } | null }>>(
		`repos/{owner}/{repo}/issues/${pr}/reactions?per_page=100`,
	)
	const approved = (reactions ?? []).some((reaction) =>
		reaction.content === "+1" && CODEX.test(reaction.user?.login ?? "") && Date.parse(reaction.created_at) >= since)
	if (!approved) return []
	const after = ghJson<{ head: { sha: string } }>(`repos/{owner}/{repo}/pulls/${pr}`)
	if (after?.head?.sha !== live.head.sha) return []
	markAnswered(codexCursor, live.head.sha)
	return [`pr:${pr} codex approved ${sha9(live.head.sha)}`]
}

const read = (path: string) => {
	try {
		return readFileSync(path, "utf8")
	} catch {
		return ""
	}
}
const mtime = (path: string) => {
	try {
		return statSync(path).mtimeMs
	} catch {
		return 0
	}
}
const alive = (pid: string) => {
	if (!/^[1-9]\d*$/.test(pid)) return false
	try {
		process.kill(Number(pid), 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM"
	}
}
const lastLine = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? ""

export type WorkerResult = {
	status?: string
	pr?: string
	sha?: string
	verdict?: string
	questions: string[]
	awaiting: string
	reason: string
}

export function parseResult(message: string): WorkerResult {
	const blocks = [...message.matchAll(/```ya?ml\n([\s\S]*?)(?:```|$)/g)]
	const yaml = blocks.at(-1)?.[1] ?? message
	const prose = (blocks.length ? message.slice(0, blocks.at(-1)?.index) : message)
		.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("```")) ?? ""
	const field = (name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, "m").exec(yaml)?.[1]?.trim()
	const blockAfter = (name: string) => {
		const lines = yaml.split("\n")
		const start = lines.findIndex((line) => line.startsWith(`${name}:`))
		if (start < 0) return []
		const out: string[] = []
		for (const line of lines.slice(start + 1)) {
			if (!/^(\s|- )/.test(line) && line.trim()) break
			if (line.trim()) out.push(line.trim())
		}
		return out
	}
	const unquote = (text: string) => text.replace(/^(["'])(.*)\1$/, "$2")
	const inline = field("open_questions") ?? ""
	let questions: string[]
	if (/^(\[\s*\]|none|n\/a|-)?$/i.test(inline)) {
		questions = inline ? [] : blockAfter("open_questions").map((line) => unquote(line.replace(/^-\s*/, "")))
	} else {
		let listed: unknown
		try {
			listed = JSON.parse(inline)
		} catch {}
		const flow = /^\[(.*)\]$/.exec(inline)?.[1]
		questions = Array.isArray(listed) ? listed.map(String)
			: flow !== undefined ? flow.split(",").map((item) => unquote(item.trim()))
			: [unquote(inline)]
	}
	const review = field("review") ?? ""
	const pass = review.lastIndexOf("PASS")
	const block = review.lastIndexOf("BLOCK")
	const awaiting = [field("awaiting") ?? "", ...blockAfter("awaiting")].filter((line) => line && line !== "|").join("\n")
	return {
		status: field("status")?.split(/\s/)[0],
		pr: /\/pull\/(\d+)/.exec(field("pr_url") ?? "")?.[1],
		sha: /^[0-9a-f]{7,40}\b/.exec(field("reviewed_sha") ?? "")?.[0],
		verdict: pass < 0 && block < 0 ? undefined : pass > block ? "PASS" : "BLOCK",
		questions: questions.filter(Boolean),
		awaiting,
		reason: prose || review,
	}
}

export function awaitedRun(awaiting: string): { run: string; repo: string } | null {
	const url = /github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d+)/.exec(awaiting)
	if (url) return { run: url[2], repo: url[1] }
	const id = /\b(\d{9,})\b/.exec(awaiting)
	const repo = /(?:--repo|-R)[ =]([^/\s]+\/[^/\s]+)/.exec(awaiting)?.[1] ?? "{owner}/{repo}"
	return id ? { run: id[1], repo } : null
}

const PROVIDER_NAMES: Record<string, string> = { antigravity: "agy", openai: "codex" }

function completionLines(task: string, record: string, waitFile: string): string[] {
	const id = `worker:${task}`
	const provider = read(join(record, "provider")).trim()
	if (read(join(record, "fault")).startsWith("quota")) return [`${id} quota ${PROVIDER_NAMES[provider] ?? provider}`]
	const exit = read(join(record, "exit-code")).trim()
	let message = read(join(record, "last-message"))
	if (!message && provider === "claude") {
		try {
			message = String(JSON.parse(read(join(record, "result.json"))).result ?? "")
		} catch {}
	}
	const result = parseResult(message)
	const ask = result.questions.length ? [`${id} needs-help ${JSON.stringify(result.questions.map((q) => cap(q, COMMENT_CHARS)))}`] : []
	if (exit === "0" && !result.status) {
		const prMatch = /\/pull\/(\d+)/.exec(message)?.[1]
		if (prMatch) return [`${id} done pr:${prMatch}`, ...ask]
	}
	if (exit !== "0" || !["pass", "blocked", "awaiting_external", "review_pending"].includes(result.status ?? "")) {
		const last = cap(lastLine(message) || lastLine(read(join(record, "stderr.log"))), REASON_CHARS)
		return [`${id} stopped exit ${exit || "?"}${last ? ` ${JSON.stringify([last])}` : ""}`]
	}
	if (result.status === "pass") {
		const done = [`${id} done`, result.pr && `pr:${result.pr}`, result.verdict && `review ${result.verdict}`, sha9(result.sha)].filter(Boolean).join(" ")
		return [done, ...ask]
	}
	if (result.status === "blocked") return ask.length ? ask : [`${id} blocked ${JSON.stringify([cap(result.reason, COMMENT_CHARS)])}`]
	if (result.status === "review_pending") return [`${id} waiting review`, ...ask]
	const awaited = awaitedRun(result.awaiting)
	if (awaited) {
		writeFileSync(waitFile, JSON.stringify(awaited))
		return ask
	}
	const first = result.awaiting.split("\n")[0] ?? ""
	return [`${id} waiting${first ? ` ${JSON.stringify([cap(first, REASON_CHARS)])}` : ""}`, ...ask]
}

function worktreeActivity(cwd: string): number {
	let latest = 0
	if (cwd && existsSync(cwd)) {
		const git = (...args: string[]) =>
			spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout?.trim() ?? ""
		latest = Math.max(latest, Number(git("log", "-1", "--format=%ct")) * 1000 || 0)
		const index = git("rev-parse", "--path-format=absolute", "--git-path", "index")
		if (index) latest = Math.max(latest, mtime(index))
	}
	return latest
}

function lastActivity(record: string, cwd: string): number {
	let latest = worktreeActivity(cwd)
	for (const name of readdirSync(record)) latest = Math.max(latest, mtime(join(record, name)))
	return latest
}

// A worker fixes its own red CI; the PM hears only of a ready PR on its live head that no live worker owns.
export function handedOverFailure(records: string, pr: string, sha?: string | null): string {
	const live = ghJson<{ state: string; draft: boolean; head: { sha: string; ref: string } }>(`repos/{owner}/{repo}/pulls/${pr}`)
	if (!sha || !live || live.state !== "open" || live.draft || live.head?.sha !== sha) return ""
	if (workerOwns(records, live.head.ref)) return ""
	const runs = ghJson<{ workflow_runs: Run[] }>(`repos/{owner}/{repo}/actions/runs?head_sha=${sha}&per_page=20`)
	const failed = (runs?.workflow_runs ?? []).filter((run) => run.conclusion && FAILED.has(run.conclusion))
	return `pr:${pr} checks failed ${sha9(sha)}${failedJobs(failed, true).detail}`
}

function workerOwns(records: string, ref: string): boolean {
	if (!records || !existsSync(records)) return false
	for (const task of readdirSync(records)) {
		const record = join(records, task)
		if (existsSync(join(record, "done"))) continue
		const native = existsSync(join(record, "native"))
		const started = mtime(join(record, "started")) || mtime(join(record, "native"))
		const running = alive(read(join(record, "pid")).trim()) || alive(read(join(record, "queue-pid")).trim())
			|| (native && Date.now() - started < 24 * 60 * 60_000)
		if (!running) continue
		if (ref === task || ref.endsWith(`/${task}`)) return true
		const cwd = read(join(record, "cwd")).trim()
		if (cwd && existsSync(cwd) && spawnSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8" }).stdout?.trim() === ref) return true
	}
	return false
}

export function workerLines(
	cursorDir: string,
	records: string,
	tasks: Map<string, string>,
	emit: (role: string, ...lines: string[]) => void,
	now = Date.now(),
) {
	const baseline = mtime(join(cursorDir, "worker-baseline"))
	const pollStamp = join(cursorDir, "worker-wait-poll")
	const pollWaits = now - mtime(pollStamp) >= WAIT_POLL_MS
	let polled = false
	for (const [task, role] of tasks) {
		const record = join(records, task)
		const native = existsSync(join(record, "native"))
		let agent = read(join(record, "agent")).trim()
		if (native && !agent) {
			try {
				agent = JSON.parse(read(join(record, "native"))).agent
			} catch {}
		}
		if (!agent || agent === "reviewer") continue
		const waitFile = join(cursorDir, `worker-wait-${task}`)
		const done = statSync(join(record, "done"), { throwIfNoEntry: false })
		if (done) {
			const cursor = join(cursorDir, `worker-done-${task}`)
			const start = join(record, "start-epoch")
			const epoch = read(start).trim()
			const reported = read(cursor)
			const fresh = epoch && reported
				? epoch !== reported
				: (mtime(start) || done.birthtimeMs || done.mtimeMs) > mtime(cursor)
			if (done.mtimeMs > baseline && fresh && !(role.startsWith("pm-cc-") && native)) {
				rmSync(waitFile, { force: true })
				emit(role, ...completionLines(task, record, waitFile))
				writeFileSync(cursor, epoch)
			}
			if (existsSync(waitFile) && pollWaits) {
				polled = true
				let wait: { run: string; repo: string } | null = null
				try {
					wait = JSON.parse(read(waitFile))
				} catch {}
				const run = wait && ghJson<{ status: string; conclusion: string | null }>(`repos/${wait.repo}/actions/runs/${wait.run}`)
				if (wait && run?.status === "completed") {
					emit(role, `worker:${task} waiting-done run ${wait.run} ${run.conclusion ?? "unknown"}`)
					rmSync(waitFile, { force: true })
				}
			}
			continue
		}
		const epoch = read(join(record, "start-epoch")).trim()
		if (native && epoch && existsSync(join(record, "native-queued")) && !existsSync(join(record, "started"))) {
			const cursor = join(cursorDir, `worker-native-${task}`)
			if (read(cursor).trim() !== epoch) {
				let model = ""
				try {
					model = JSON.parse(read(join(record, "native"))).model ?? ""
				} catch {}
				emit(role, `worker:${task} native-ready agent=${agent} model=${model} prompt=${join(record, "prompt")}`)
				writeFileSync(cursor, epoch)
			}
		}
		rmSync(waitFile, { force: true })
		if (alive(read(join(record, "queue-pid")).trim())) continue
		const admitted = native ? (existsSync(join(record, "started")) || existsSync(join(record, "launched")) ? 0 : mtime(join(record, "native")))
			: existsSync(join(record, "start-epoch")) ? 0 : mtime(join(record, "admission"))
		if (admitted) {
			const cwd = read(join(record, "cwd")).trim()
			if (worktreeActivity(cwd) > admitted + 5_000) continue
			const cursor = join(cursorDir, `worker-nostart-${task}`)
			if (now - admitted >= NO_START_MS && now - admitted < ABANDONED_MS && read(cursor) !== String(admitted)) {
				emit(role, `worker:${task} no-start ${Math.floor((now - admitted) / 60_000)}m`)
				writeFileSync(cursor, String(admitted))
			}
			continue
		}
		if (native || !existsSync(join(record, "start-epoch"))) continue
		const active = lastActivity(record, read(join(record, "cwd")).trim())
		const cursor = join(cursorDir, `worker-stalled-${task}`)
		if (now - active >= STALL_MS && now - active < ABANDONED_MS && read(cursor) !== String(active)) {
			emit(role, `worker:${task} stalled ${Math.floor((now - active) / 60_000)}m`)
			writeFileSync(cursor, String(active))
		}
	}
	if (polled) writeFileSync(pollStamp, String(now))
}
