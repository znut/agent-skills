import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentStateDir } from "../lib/config.mjs"
import { writeAtomic } from "../lib/fs-util.mjs"
import { capSources, ciLine, codexApproval, ghJson, handedOverFailure, timelineLines, workerLines, type CiLogEvent, type Failure, type TimelineEvent } from "./event-lines"
import { rolePattern } from "./read-events.mjs"

const PLATFORM = "pm-cc-platform"
const QA = "pm-cd-qa"
type Lanes = Record<string, string[]>
type Position = { ino: number; offset: number }
type Snapshot = {
	branch: string; labels?: string[]; state: string; isDraft?: boolean; headOid?: string
	mergedAt?: string; mergeSha?: string
}
type Owner = { role: string; time: number }
const files = (dir: string) => existsSync(dir) ? readdirSync(dir).sort() : []
const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : ""
const lanes = (pr: Snapshot) => (pr.labels ?? []).filter(label => label.startsWith("lane:")).map(label => label.slice(5))
const sameState = (a: string, b: string) => a === b || (existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b))
const isLog = (file: string) => /^(?:ci|(?:pr|issue)-\d+)\.log$/.test(file)

function jsonLines<T>(text: string): T[] {
	const rows: T[] = []
	for (const line of text.split("\n")) {
		if (!line) continue
		try {
			const row = JSON.parse(line)
			if (row?.type) rows.push(row)
		} catch {}
	}
	return rows
}

// Start at the ends of pre-install logs. Do this before polling so the first
// cycle's new events are delivered, even if the service is then restarted.
export function prepareWatcher(state: string) {
	const dir = join(state, "watch-cursors")
	const positions = join(dir, "positions.json")
	if (existsSync(positions)) return
	mkdirSync(dir, { recursive: true })
	const logs = join(state, "gh-status/events")
	const initial: Record<string, Position> = {}
	for (const file of files(logs).filter(isLog)) {
		const { ino, size } = statSync(join(logs, file))
		initial[file] = { ino, offset: size }
	}
	writeFileSync(join(dir, "worker-baseline"), "")
	writeAtomic(positions, JSON.stringify(initial))
}

function inboxes(state: string, emit: (role: string, line: string) => void) {
	const bus = join(state, "session-bus")
	for (const entry of files(bus)) {
		if (!entry.endsWith("-inbox")) continue
		const role = entry.slice(0, -"-inbox".length)
		if (!rolePattern.test(role)) continue
		const dir = join(bus, entry)
		const seenPath = join(dir, ".seen")
		const seen = new Set(read(seenPath).split("\n"))
		for (const note of readdirSync(dir, { withFileTypes: true })) {
			if (!note.isFile() || note.name.startsWith(".") || seen.has(note.name)) continue
			const body = read(join(dir, note.name)).replaceAll("\r", "")
			const fields = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body)?.[1] ?? ""
			const from = /^from:[ \t]*(.+)$/m.exec(fields)?.[1].trim() || "unknown"
			const subject = /^(?:subject|re):[ \t]*(.+)$/m.exec(fields)?.[1].trim()
			emit(role, `bus:${from} ${note.name}${subject ? " " + JSON.stringify(subject) : ""}`)
			appendFileSync(seenPath, note.name + "\n")
		}
	}
}

function failureOwner(sha: string, prs: Map<string, Snapshot>, owners: Map<string, Owner[]>, watching: Lanes) {
	if (!/^[a-f0-9]{7,40}$/i.test(sha)) return PLATFORM
	const merged = [...prs.values()].filter(pr => pr.state === "MERGED")
	const matches = merged.filter(pr => pr.mergeSha?.startsWith(sha))
	let red = matches.length === 1 ? matches[0] : undefined
	if (!red) {
		// The merge may predate the snapshot window or the mergeSha field.
		type Pull = { merge_commit_sha: string; merged_at: string; head: { ref: string }; labels: { name: string }[] }
		const pulls = ghJson<Pull[]>(`repos/{owner}/{repo}/commits/${sha}/pulls`)
		const pr = pulls?.find(pr => pr.merged_at && pr.merge_commit_sha?.startsWith(sha))
		if (!pr) return PLATFORM
		red = { state: "MERGED", branch: pr.head.ref, mergedAt: pr.merged_at, labels: pr.labels.map(label => label.name) }
	}
	const owner = (pr: Snapshot) => {
		// GitHub reports merge times at second precision. A later dispatch
		// reusing this branch cannot own a release of the earlier merge.
		const until = pr.mergedAt ? Date.parse(pr.mergedAt) + 999 : Infinity
		return owners.get(pr.branch)?.find(run => run.time <= until)?.role
	}
	const direct = owner(red)
	if (direct) return direct
	const affected = lanes(red)
	const subscribers = Object.keys(watching).filter(role => watching[role].some(lane => affected.includes(lane))).sort()
	// Compare merges only in a lane shared by the red PR, the previous PR and its PM.
	let last = 0
	let chosen = subscribers[0] ?? PLATFORM
	for (const pr of merged) {
		const role = owner(pr)
		const at = Date.parse(pr.mergedAt ?? "")
		if (role && subscribers.includes(role) && at > last &&
			lanes(pr).some(lane => affected.includes(lane) && watching[role].includes(lane))) {
			last = at
			chosen = role
		}
	}
	return chosen
}

function dispatches(state: string, records: string, roles: string[]) {
	const owners = new Map<string, Owner[]>()
	const tasks = new Map<string, string>()
	for (const task of files(records)) {
		if (!/^[a-z0-9-]+$/.test(task)) continue
		const record = join(records, task)
		const project = read(join(record, "dispatch-state")).trim()
		if (project && !sameState(project, state)) continue
		const role = read(join(record, "role")).trim()
		if (!role) {
			// Older records have a lane but no dispatch role.
			let lane = read(join(record, "lane")).trim()
			if (!lane && existsSync(join(record, "native"))) {
				try {
					lane = JSON.parse(read(join(record, "native"))).lane
				} catch {}
			}
			const legacy = lane && roles.find(name => name.endsWith(`-${lane}`))
			if (legacy) tasks.set(task, legacy)
			continue
		}
		if (!rolePattern.test(role) || role === QA) continue
		tasks.set(task, role)
		const branch = read(join(record, "dispatch-branch")).trim()
		const time = Number(read(join(record, "dispatch-ms")))
		if (!branch) continue
		if (!owners.has(branch)) owners.set(branch, [])
		owners.get(branch)!.push({ role, time })
	}
	for (const history of owners.values()) history.sort((a, b) => b.time - a.time)
	return { owners, tasks }
}

function routeCi(
	rows: CiLogEvent[], prs: Map<string, Snapshot>, owners: Map<string, Owner[]>, watching: Lanes,
	emit: (role: string, ...lines: string[]) => void,
) {
	const jobs = new Map<number, Failure>()
	const routed = new Map<string, string>()
	const batches = new Map<string, string[]>()
	function add(role: string, line: string) {
		if (!batches.has(role)) batches.set(role, [])
		batches.get(role)!.push(line)
	}
	for (const event of rows) {
		const { line, failure, infrastructure } = ciLine(event, jobs)
		if (!line) continue
		if (failure) {
			// Gate verdicts may include only an abbreviated SHA in the reason.
			const sha = event.sha ?? /\bsha ([a-f0-9]{7,40})\b/i.exec(event.reason ?? "")?.[1]
			if (infrastructure || !sha) add(PLATFORM, line)
			else {
				if (!routed.has(sha)) routed.set(sha, failureOwner(sha, prs, owners, watching))
				add(routed.get(sha)!, line)
			}
		} else if (event.type === "main-green" && (!event.event || event.event === "push")) {
			for (const role of Object.keys(watching)) add(role, line)
		} else {
			add(PLATFORM, line)
			if (event.type === "deploy-live" && event.target === "demo") add(QA, line)
		}
	}
	for (const [role, lines] of batches) emit(role, ...capSources(lines))
}

// launchd runs in the tools checkout. Older configs only identify the
// repository by its GitHub name and keep its clone beside the shared state.
function checkoutRoot(state: string) {
	const checkout = process.env.AGENT_WATCH_CHECKOUT
	if (checkout === "") {
		const parent = dirname(realpathSync(state))
		const matches = files(parent).filter(name => {
			const config = join(parent, name, ".git/config")
			if (!existsSync(config)) return false
			const origin = spawnSync("git", ["config", "--file", config, "--get", "remote.origin.url"], { encoding: "utf8" })
			const repo = origin.stdout?.trim().replace(/\.git$/, "").split(/[:/]/).slice(-2).join("/")
			return repo?.toLowerCase() === process.env.GH_REPO?.toLowerCase()
		})
		return matches.length === 1 ? join(parent, matches[0]) : undefined
	}
	const cwd = checkout ?? process.cwd()
	const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" })
	return git.status === 0 ? dirname(git.stdout.trim()) : cwd
}

function knownRoles(state: string): Lanes {
	const roles = [
		...files(join(state, "events")),
		...files(join(state, "session-bus")).filter(name => name.endsWith("-inbox")).map(name => name.slice(0, -6)),
		...files(join(state, "gh-status/watch")).filter(name => name.endsWith(".list")).map(name => name.slice(0, -5)),
	]
	return Object.fromEntries(roles.map(role => [role, []]))
}

function route(state: string) {
	const root = checkoutRoot(state)
	const path = root && join(root, ".agent/lane-subscriptions.json")
	const filtered = !!path && existsSync(path)
	const watching: Lanes = filtered ? JSON.parse(readFileSync(path, "utf8")) : knownRoles(state)
	for (const role of Object.keys(watching)) {
		if (role === QA || !rolePattern.test(role) || !Array.isArray(watching[role])) delete watching[role]
	}
	const roles = Object.keys(watching)
	const gh = join(state, "gh-status")
	const events = join(state, "events")
	const cursors = join(state, "watch-cursors")
	const positionPath = join(cursors, "positions.json")
	const positions: Record<string, Position> = JSON.parse(read(positionPath))
	mkdirSync(events, { recursive: true })
	function emit(role: string, ...lines: string[]) {
		if (!lines.length) return
		appendFileSync(join(events, role), lines.map(line => line.replace(/[\r\n]+/g, " ") + "\n").join(""))
	}
	inboxes(state, emit)

	const records = join(process.env.AGENT_RUNTIME_DIR || join(tmpdir(), "agent-tools"), "run-records")
	const { owners, tasks } = dispatches(state, records, roles)
	workerLines(cursors, records, tasks, emit)

	const prs = new Map<string, Snapshot>()
	const status = join(gh, "status")
	for (const file of files(status)) {
		const number = /^pr-(\d+)\.json$/.exec(file)?.[1]
		if (!number) continue
		const pr: Snapshot = JSON.parse(read(join(status, file)))
		if (pr.state === "MERGED" && !pr.mergeSha) {
			const log = read(join(gh, "events", `pr-${number}.log`))
			pr.mergeSha = jsonLines<TimelineEvent>(log).find(event => event.type === "merged")?.sha ?? undefined
		}
		prs.set(number, pr)
	}

	// The poller is the only writer, and waits for this pass before appending again.
	function take(file: string) {
		const path = join(gh, "events", file)
		const saved = positions[file]
		const { ino, size } = statSync(path)
		let batch = ""
		if (saved && saved.ino !== ino && file === "ci.log" && existsSync(path + ".1") && statSync(path + ".1").ino === saved.ino) {
			batch = readFileSync(path + ".1").toString("utf8", saved.offset)
		}
		const start = saved?.ino === ino && saved.offset <= size ? saved.offset : 0
		if (size > start) batch += readFileSync(path).toString("utf8", start)
		positions[file] = { ino, offset: size }
		return batch
	}

	const subscribers = (pr: Snapshot) => !filtered ? roles : roles.filter(role => lanes(pr).some(lane => watching[role].includes(lane)))
	const issues = new Map(roles.map(role => [role, new Set(read(join(gh, "watch", role + ".list")).split(/\s+/))]))
	const bot = process.env.AGENT_WATCH_LANE_BOT_LOGIN ?? ""
	for (const file of files(join(gh, "events")).filter(isLog)) {
		if (file === "ci.log") {
			routeCi(jsonLines<CiLogEvent>(take(file)), prs, owners, watching, emit)
			continue
		}
		const [kind, number] = file.slice(0, -4).split("-")
		const pr = prs.get(number)
		// The path labeler can finish one cycle after GitHub first reports the PR.
		if (kind === "pr" && (!pr || (filtered && !lanes(pr).length))) continue
		const targets = kind === "pr" ? subscribers(pr!) : roles.filter(role => issues.get(role)?.has(`issue:${number}`))
		const rows = jsonLines<TimelineEvent>(take(file))
		if (!targets.length || !rows.length) continue
		if (kind === "pr") {
			for (const row of rows) {
				if (row.type !== "checks-failure") continue
				const line = handedOverFailure(records, number, row.sha)
				if (line) for (const role of targets) emit(role, line)
			}
		}
		for (const role of targets) {
			const own = new Set(read(join(state, "self-events", role + ".ids")).split("\n"))
			const visible = rows.filter(row => !row.id || !own.has(String(row.id)))
			emit(role, ...timelineLines(kind, number, visible, bot, join(cursors, "codex-" + number), role.startsWith("pm-cc-")))
		}
	}
	writeAtomic(positionPath, JSON.stringify(positions))

	const stamp = join(cursors, "codex-poll")
	if (Date.now() - Number(read(stamp)) < 60_000) return
	for (const [number, pr] of prs) {
		if (pr.state !== "OPEN" || pr.isDraft !== false || !pr.headOid) continue
		const targets = subscribers(pr)
		if (!targets.length) continue
		const lines = codexApproval(number, join(cursors, "codex-" + number))
		for (const role of targets) emit(role, ...lines)
	}
	writeFileSync(stamp, String(Date.now()))
}

if (import.meta.main) {
	const state = agentStateDir()
	if (process.argv.length !== 3 || process.argv[2] !== "--once" || !state) {
		console.error(`usage: bun route.ts --once
Process one gh-status batch and role inboxes for the launchd poller.
AGENT_STATE_DIR or state_dir in agent.env selects the state directory.
Reads .agent/lane-subscriptions.json from the main checkout and gh-status from state.
AGENT_WATCH_CHECKOUT selects the checkout (default cwd). launchd passes config.checkout
or an empty value to find a unique GH_REPO clone beside the resolved state directory.
Routing saves watch-cursors and appends events/<role>.
AGENT_RUNTIME_DIR selects worker records. AGENT_WATCH_LANE_BOT_LOGIN filters bot comments.
Use GH_REPO and GH_TOKEN outside a checkout, or run with bgh inside the target checkout.`)
		process.exit(2)
	}
	prepareWatcher(state)
	route(state)
}
