import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const PLATFORM = "pm-cc-platform"
const PRODUCT = "pm-cc-product"
const OPD = "pm-cd-opd"
const QA = "pm-cd-qa"
const HRM = "pm-cc-hrm"
const roles = [PLATFORM, PRODUCT, OPD, QA]
const sha = (letter: string) => letter.repeat(40)
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row) + "\n").join("")

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "role-routing-"))
	const state = join(root, "state")
	const runtime = join(root, "runtime")
	const status = join(state, "gh-status/status")
	const logs = join(state, "gh-status/events")
	const bin = join(root, "bin")
	for (const dir of [bin, status, logs, join(root, "config"), join(root, "var")]) mkdirSync(dir, { recursive: true })
	symlinkSync(state, join(root, "var/project"))
	const config = join(root, "config/project.json")
	const project = { name: "project", org: "org", repo: "app", watch: { platform: PLATFORM, qa: QA, qaTargets: ["demo"] } }
	for (const role of roles) mkdirSync(join(state, "session-bus", role + "-inbox"), { recursive: true })
	writeFileSync(config, JSON.stringify(project))
	const env = { ...process.env, AGENT_RUNTIME_DIR: runtime, AGENT_TOOLS_HOME: root, AGENT_STATE_DIR: state,
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, GH_REPO: "", GH_TOKEN: "" }
	const run = (args: string[], stderr = "") => {
		const r = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 8000 })
		if (r.status !== 0) throw new Error(r.stderr || String(r.error))
		expect(r.stderr).toBe(stderr)
		return r.stdout
	}
	const poll = (stderr = "") => run([join(import.meta.dir, "route.ts"), "--once"], stderr)
	const owner = (branch: string, role: string, project = state, time = 0) => {
		const path = join(runtime, "run-records", branch.split("/").at(-1)! + "-" + role)
		mkdirSync(path, { recursive: true })
		for (const [name, text] of Object.entries({ role, "dispatch-state": project, "dispatch-branch": branch, "dispatch-ms": String(time), done: "" })) {
			writeFileSync(join(path, name), text + "\n")
		}
	}
	const lines = (role: string) => {
		const file = join(state, "events", role)
		return existsSync(file) ? readFileSync(file, "utf8") : ""
	}
	const inbox = (role: string) => {
		const path = join(state, "session-bus", role + "-inbox")
		mkdirSync(path, { recursive: true })
		writeFileSync(join(path, "note.md"), "---\nfrom: pm-pi-hrm\nsubject: Question\n---\n")
	}
	const gh = (script: string) => {
		for (const name of ["gh", "bgh"]) writeFileSync(join(bin, name), `#!/bin/sh
			printf '%s\\n' "$*" >> "${root}/calls"
			${script}\n`, { mode: 0o755 })
	}
	gh("exit 1")
	const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n")
	return { root, state, status, logs, config, project, env, run, poll, owner, lines, inbox, gh, calls, close: () => rmSync(root, { recursive: true, force: true }) }
}

test("one launchd poll sends the merge and main red to the owner, and demo to QA only", () => {
	const w = fixture()
	try {
		const tokenFile = join(w.root, "token")
		const releaseModule = join(w.root, "release.mjs")
		writeFileSync(tokenFile, "fixture")
		writeFileSync(releaseModule, `export function pollRelease(config, prev) {
			return { events: prev.deployed ? [] : [
				{ type: "deploy-live", target: "demo", sha: "${sha("d")}" },
				{ type: "deploy-live", target: "other", sha: "${sha("e")}" },
			], state: { deployed: true } }
		}`)
		writeFileSync(w.config, JSON.stringify({ ...w.project, tokenFile, releaseModule }))
		writeFileSync(join(w.status, "state.json"), '{"ciFired":{}}')
		writeFileSync(join(w.logs, "ci.log"), jsonl({ type: "main-red", sha: sha("e") }))
		mkdirSync(join(w.state, "gh-status/watch"))
		writeFileSync(join(w.state, "gh-status/watch", OPD + ".list"), "issue:11\n")
		w.owner("feat/chart", OPD)
		w.owner("feat/chart", PLATFORM, join(w.root, "another-state"))
		w.inbox(QA)
		w.inbox(PRODUCT)
		w.gh(`[ "$GH_TOKEN" = fixture ] || exit 1
			case "$*" in
				*"repos/org/app/actions/runs/71/jobs?"*) echo '{"jobs":[{"id":91,"name":"tests","conclusion":"failure"}]}' ;;
				*"repos/org/app/actions/jobs/91/logs") echo '##[error]FAIL totals' ;;
				*) exit 1 ;;
			esac`)
		const head = "3921f8dc49dcbb0b33ff66efbd3f5699fdae26a6"
		const pr = {
			number: 10, state: "MERGED", headRefName: "feat/chart", merged: true, mergedAt: new Date().toISOString(),
			mergeCommit: { oid: head }, labels: { nodes: [{ name: "lane:portal" }, { name: "lane:emr" }] },
			comments: { nodes: [], totalCount: 0 }, reviews: { nodes: [], totalCount: 0 }, commits: { nodes: [] },
		}
		const run = { id: 71, name: "CI", event: "push", head_sha: head, head_branch: "main", status: "completed", conclusion: "failure" }
		const output = w.run(["-e", `
			import { poll } from ${JSON.stringify(join(import.meta.dir, "../gh-status/poller.ts"))}
			let graphql = 0, actions = 0
			globalThis.fetch = async url => {
				if (url.endsWith("/graphql")) {
					graphql++
					return Response.json({ data: { viewer: { login: "human" }, repository: { pullRequests: { nodes: [${JSON.stringify(pr)}] } } } })
				}
				if (url.includes("/actions/runs?")) {
					actions++
					const run = ${JSON.stringify(run)}
					const helpers = Array.from({length: 36}, (_, i) => ({ ...run, id: 100 + i, name: "Auto-merge", event: "workflow_run", conclusion: "success" }))
					return Response.json({ workflow_runs: [...helpers, run].slice(0, Number(new URL(url).searchParams.get("per_page"))) })
				}
				return Response.json([])
			}
			await poll()
			await Bun.write(${JSON.stringify(join(w.logs, "issue-11.log"))}, JSON.stringify({ type: "commented", actor: "human", body: "Hi" }) + "\\n")
			await poll()
			console.log(graphql, actions)
		`])
		expect(output.trim()).toBe("2 2")
		expect(w.calls()).toHaveLength(2)
		expect(roles.flatMap(role => w.lines(role).match(/^main:red .+$/gm) ?? [])).toEqual(['main:red 3921f8dc4 [tests "FAIL totals"]'])
		expect(w.lines(OPD)).toBe('main:red 3921f8dc4 [tests "FAIL totals"]\npr:10 merged 3921f8dc4\nissue:11 human comments ["Hi"]\n')
		expect(w.lines(PRODUCT)).toBe('bus:pm-pi-hrm note.md "Question"\n')
		expect(w.lines(PLATFORM)).toBe("")
		expect(w.lines(QA)).toBe('bus:pm-pi-hrm note.md "Question"\ndeploy:demo ddddddddd live\n')
	} finally {
		w.close()
	}
})

test("QA sees the tenants in each promotion cycle, including repeated SHAs", () => {
	const w = fixture()
	try {
		const log = join(w.logs, "ci.log")
		const promotion = { type: "release-promoted", channel: "alpha", sha: "37a7b4a95" + "a".repeat(31) }
		w.poll()
		appendFileSync(log, jsonl({ ...promotion, tenants: ["smilescape"] }))
		w.poll()
		expect(w.lines(QA)).toBe("release:alpha promoted 37a7b4a95 [smilescape]\n")

		appendFileSync(log, jsonl({ ...promotion, tenants: ["arunroj"] }))
		w.poll()
		expect(w.lines(QA)).toBe("release:alpha promoted 37a7b4a95 [smilescape]\nrelease:alpha promoted 37a7b4a95 [arunroj]\n")

		appendFileSync(log, jsonl(
			{ ...promotion, sha: sha("d"), tenants: ["arunroj", "smilescape"] },
			{ ...promotion, channel: "rc" },
		))
		w.poll()
		expect(w.lines(QA).trim().split("\n").slice(2)).toEqual([
			"release:alpha promoted ddddddddd [arunroj,smilescape]",
			"release:rc promoted 37a7b4a95",
		])
		expect([PRODUCT, OPD, PLATFORM].map(w.lines)).toEqual(["", "", ""])
	} finally {
		w.close()
	}
})

test("red routing prefers the branch owner, then latest owned merge in the affected lane, with infrastructure overrides", () => {
	const w = fixture()
	try {
		const merged = (number: number, branch: string, mergeSha: string, day: number, lane: string, role?: string) => {
			writeFileSync(join(w.status, `pr-${number}.json`), JSON.stringify({
				branch, labels: ["lane:" + lane], state: "MERGED", mergedAt: `2026-12-0${day}T12:00:00Z`, mergeSha,
			}))
			if (role) w.owner(branch, role)
		}
		merged(5, "fix/first", sha("a"), 1, "product", OPD)
		merged(1, "fix/last", sha("b"), 2, "product", PRODUCT)
		merged(4, "fix/unrelated", sha("c"), 3, "platform", PLATFORM)
		merged(8, "fix/manual", sha("d"), 4, "product")
		w.owner("fix/first", PLATFORM, w.state, Date.parse("2026-12-05T00:00:00Z"))
		w.gh(`case "$*" in
			*"runs/2/jobs?"*) echo '{"jobs":[{"id":22,"name":"Checks","conclusion":"failure"}]}' ;;
			*"jobs/22/logs") echo '##[error]Process completed with exit code 124.' ;;
			*) exit 1 ;;
		esac`)
		w.poll()
		appendFileSync(join(w.logs, "ci.log"), jsonl(
			{ type: "main-red", sha: sha("d") },
			{ type: "release-run", run: 1, outcome: "regression failed", sha: sha("a") },
			{ type: "release-red", channel: "rc", sha: sha("d"), reason: "regression" },
			{ type: "main-red", run: 2, sha: sha("a") },
			{ type: "release-run", run: 2, outcome: "release failed", sha: sha("a") },
			{ type: "release-red", channel: "rc", sha: sha("b"), reason: "The self-hosted runner lost communication with the server" },
		))
		w.poll()
		w.poll()
		expect(w.lines(OPD)).toBe("release:1 regression failed\n")
		expect(w.lines(PRODUCT)).toBe('main:red ddddddddd\nrelease:rc red ["regression"]\n')
		expect(w.lines(PLATFORM)).toBe('main:red aaaaaaaaa [Checks "killed at the step time limit (exit 124)"]\nrelease:2 release failed\nrelease:rc red ["The self-hosted runner lost communication with the server"]\n')
		expect(w.lines(QA)).toBe("")
		expect(w.calls().filter(call => call.includes("runs/2/jobs"))).toHaveLength(1)
	} finally {
		w.close()
	}
})

test("touching done again reports no second completion until the worker has a new start-epoch", () => {
	const w = fixture()
	try {
		w.poll()
		const record = join(w.env.AGENT_RUNTIME_DIR, "run-records", "chart")
		mkdirSync(record, { recursive: true })
		writeFileSync(join(record, "role"), PLATFORM)
		writeFileSync(join(record, "agent"), "worker")
		writeFileSync(join(record, "exit-code"), "0")
		writeFileSync(join(record, "last-message"), "status: pass\n")
		const start = join(record, "start-epoch")
		const done = join(record, "done")
		writeFileSync(start, "100\n")
		writeFileSync(done, "")
		w.poll()
		expect(w.lines(PLATFORM)).toBe("worker:chart done\n")

		const later = new Date(Date.now() + 60_000)
		utimesSync(done, later, later)
		w.poll()
		expect(w.lines(PLATFORM)).toBe("worker:chart done\n")

		rmSync(done)
		writeFileSync(start, "200\n")
		writeFileSync(done, "")
		w.poll()
		w.poll()
		expect(w.lines(PLATFORM)).toBe("worker:chart done\nworker:chart done\n")
	} finally {
		w.close()
	}
})

test("a worker sent to another repo reports to the PM that sent it, and a repo without a config gets its own results", () => {
	const w = fixture()
	try {
		const other = join(w.root, "var/repos/src-other")
		mkdirSync(join(other, "session-bus", PLATFORM + "-inbox"), { recursive: true })
		const tokenFile = join(w.root, "token")
		writeFileSync(tokenFile, "fixture")
		writeFileSync(w.config, JSON.stringify({ ...w.project, tokenFile }))
		const poll = () => w.run(["-e", `
			import { poll } from ${JSON.stringify(join(import.meta.dir, "../gh-status/poller.ts"))}
			globalThis.fetch = async url => Response.json(url.endsWith("/graphql")
				? { data: { viewer: { login: "human" }, repository: { pullRequests: { nodes: [] } } } }
				: url.includes("/actions/runs?") ? { workflow_runs: [] } : [])
			await poll()
		`])
		poll()
		const finish = (task: string, roleState: string) => {
			const record = join(w.env.AGENT_RUNTIME_DIR, "run-records", task)
			mkdirSync(record, { recursive: true })
			for (const [name, text] of Object.entries({
				role: PLATFORM, agent: "worker", "dispatch-state": other, "role-state": roleState,
				"exit-code": "0", "last-message": "status: pass", "start-epoch": "100", done: "",
			})) writeFileSync(join(record, name), text + "\n")
		}
		finish("sent", w.state)
		finish("local", other)
		poll()
		expect(w.lines(PLATFORM)).toBe("worker:sent done\n")
		expect(readFileSync(join(other, "events", PLATFORM), "utf8")).toBe("worker:local done\n")
	} finally {
		w.close()
	}
})

test("a queued native run gaining its native file tells only its owner once, and never after it starts", () => {
	const w = fixture()
	try {
		w.poll()
		const record = join(w.env.AGENT_RUNTIME_DIR, "run-records", "queued")
		mkdirSync(record, { recursive: true })
		writeFileSync(join(record, "role"), PLATFORM)
		writeFileSync(join(record, "prompt"), "prompt\n")
		writeFileSync(join(record, "start-epoch"), "100\n")
		writeFileSync(join(record, "native"), JSON.stringify({ agent: "worker-medium", model: "claude-sonnet", task: "queued" }))
		writeFileSync(join(record, "native-queued"), "")
		w.poll()
		const line = `worker:queued native-ready agent=worker-medium model=claude-sonnet prompt=${join(record, "prompt")}\n`
		expect(w.lines(PLATFORM)).toBe(line)
		expect(w.lines(PRODUCT)).toBe("")

		w.poll()
		expect(w.lines(PLATFORM)).toBe(line)

		writeFileSync(join(record, "started"), "")
		w.poll()
		expect(w.lines(PLATFORM)).toBe(line)
	} finally {
		w.close()
	}
})

test("a native run admitted at once, without queueing, gets no native-ready line", () => {
	const w = fixture()
	try {
		w.poll()
		const record = join(w.env.AGENT_RUNTIME_DIR, "run-records", "immediate")
		mkdirSync(record, { recursive: true })
		writeFileSync(join(record, "role"), PLATFORM)
		writeFileSync(join(record, "start-epoch"), "100\n")
		writeFileSync(join(record, "native"), JSON.stringify({ agent: "worker-medium", model: "claude-sonnet", task: "immediate" }))
		w.poll()
		expect(w.lines(PLATFORM)).toBe("")
	} finally {
		w.close()
	}
})

test("a platform worker's HRM-labeled PR sends events only to platform", () => {
	const w = fixture()
	try {
		writeFileSync(w.config, JSON.stringify({ ...w.project, lanes: { ...w.project.lanes, [HRM]: ["hrm"] } }))
		Object.assign(w.env, { GH_REPO: "org/app", GH_TOKEN: "fixture" })
		const head = sha("a")
		w.gh(`case "$*" in
			*"repos/org/app/pulls/8") echo '{"state":"open","draft":false,"head":{"sha":"${head}","ref":"feat/timing"}}' ;;
			*"repos/org/app/actions/runs?head_sha=${head}"*) echo '{"workflow_runs":[]}' ;;
			*) exit 1 ;;
		esac`)
		w.poll()
		mkdirSync(join(w.state, "self-events"))
		writeFileSync(join(w.state, "self-events", PLATFORM + ".ids"), "11\n")
		const log = join(w.logs, "pr-8.log")
		writeFileSync(log, jsonl(
			{ type: "commented", actor: "owner", id: 11, body: "ready" },
			{ type: "commented", actor: "reviewer", id: 12, body: "Please check" },
			{ type: "conflict" },
			{ type: "checks-failure", sha: head },
		))
		const path = join(w.status, "pr-8.json")
		const pr = { branch: "feat/timing", labels: ["lane:hrm"] }
		w.owner(pr.branch, PLATFORM)
		writeFileSync(path, JSON.stringify({ ...pr, state: "OPEN" }))
		w.poll()
		writeFileSync(path, JSON.stringify({ ...pr, state: "CLOSED" }))
		appendFileSync(log, jsonl({ type: "closed" }))
		w.poll()
		w.poll()
		expect(w.lines(PLATFORM)).toBe('pr:8 checks failed aaaaaaaaa\npr:8 reviewer comments ["Please check"]\t[{"quote":"Please check"}]\npr:8 conflict\npr:8 closed\n')
		expect([PRODUCT, OPD, QA, HRM].map(w.lines)).toEqual(["", "", "", ""])
	} finally {
		w.close()
	}
})

test("a PR with no run record goes to its role: label owner only, not its lane subscribers", () => {
	const w = fixture()
	try {
		Object.assign(w.env, { GH_REPO: "org/app", GH_TOKEN: "fixture" })
		w.gh("exit 1")
		w.poll()
		writeFileSync(join(w.status, "pr-10127.json"), JSON.stringify({ branch: "feat/9831-payee-manage", labels: ["role:pm-cc-hrm", "lane:opd"], state: "OPEN" }))
		writeFileSync(join(w.logs, "pr-10127.log"), jsonl({ type: "commented", actor: "reviewer", body: "Check payee" }))
		w.poll()
		expect(w.lines(HRM)).toBe('pr:10127 reviewer comments ["Check payee"]\t[{"quote":"Check payee"}]\n')
		expect(w.lines(OPD)).toBe("")
	} finally {
		w.close()
	}
})

test("a bgh-created PR goes to its creator before its lane; QA creations are ignored", () => {
	const w = fixture()
	try {
		Object.assign(w.env, { GH_REPO: "org/app", GH_TOKEN: "fixture" })
		w.gh("exit 1")
		w.poll()
		mkdirSync(join(w.state, "self-events"))
		writeFileSync(join(w.state, "self-events", "pm-pi-platform.writes"), jsonl({ at: Date.now(), target: "pr:10300", type: "create", repo: "org/app" }))
		writeFileSync(join(w.state, "self-events", QA + ".writes"), jsonl({ at: Date.now(), target: "pr:10301", type: "create", repo: "org/app" }))
		appendFileSync(join(w.state, "self-events", "pm-pi-platform.writes"), jsonl({ at: Date.now(), target: "pr:10300", type: "comment", repo: "org/app" }))
		writeFileSync(join(w.status, "pr-10300.json"), JSON.stringify({ branch: "chore/a", labels: ["lane:platform"], state: "OPEN" }))
		writeFileSync(join(w.status, "pr-10301.json"), JSON.stringify({ branch: "chore/b", labels: ["lane:platform"], state: "OPEN" }))
		writeFileSync(join(w.logs, "pr-10300.log"), jsonl({ type: "commented", actor: "reviewer", body: "Pin" }))
		writeFileSync(join(w.logs, "pr-10301.log"), jsonl({ type: "commented", actor: "reviewer", body: "Qa" }))
		w.poll()
		expect(w.lines("pm-pi-platform")).toBe("")
		expect(w.lines(PLATFORM)).toBe('pr:10301 reviewer comments ["Qa"]\t[{"quote":"Qa"}]\n')
	} finally {
		w.close()
	}
})

test("a PR the PM created with bgh goes to that PM before lane subscribers, and a role: label is only a fallback", () => {
	const w = fixture()
	try {
		Object.assign(w.env, { GH_REPO: "org/app", GH_TOKEN: "fixture" })
		w.gh("exit 1")
		w.poll()
		mkdirSync(join(w.state, "self-events"))
		writeFileSync(join(w.state, "self-events", PLATFORM + ".writes"), jsonl({ at: Date.now(), target: "pr:10125", type: "create", repo: "org/app" }))
		writeFileSync(join(w.status, "pr-10125.json"), JSON.stringify({ branch: "chore/ci-pin", labels: ["role:pm-cc-hrm", "lane:opd"], state: "OPEN" }))
		writeFileSync(join(w.logs, "pr-10125.log"), jsonl({ type: "commented", actor: "reviewer", body: "Pin it" }))
		w.poll()
		expect(w.lines(PLATFORM)).toBe('pr:10125 reviewer comments ["Pin it"]\t[{"quote":"Pin it"}]\n')
		expect([OPD, HRM].map(w.lines)).toEqual(["", ""])
	} finally {
		w.close()
	}
})

test("a lane sees only its own label, and main sees every PR and main failure", () => {
	const w = fixture()
	const MAIN = "pm-cc-main"
	try {
		mkdirSync(join(w.state, "session-bus", MAIN + "-inbox"))
		w.poll()
		w.owner("feat/owned", PLATFORM)
		for (const [number, branch, labels] of [[1, "feat/a", ["lane:opd"]], [2, "feat/b", ["lane:emr"]], [3, "feat/c", []], [4, "feat/owned", []]]) {
			writeFileSync(join(w.status, `pr-${number}.json`), JSON.stringify({ state: "OPEN", branch, labels }))
			writeFileSync(join(w.logs, `pr-${number}.log`), jsonl({ type: "conflict" }))
		}
		writeFileSync(join(w.logs, "ci.log"), jsonl({ type: "main-red", sha: sha("d") }))
		w.poll()
		expect(w.lines(OPD)).toBe("pr:1 conflict\n")
		expect(w.lines(PRODUCT)).toBe("")
		expect(w.lines(MAIN).trim().split("\n").sort()).toEqual(["main:red ddddddddd", "pr:1 conflict", "pr:2 conflict", "pr:3 conflict", "pr:4 conflict"])
	} finally {
		w.close()
	}
})

test("a repo with no config is polled with its own gh login once a session has booted there, and main takes its CI failures", () => {
	const w = fixture()
	try {
		const checkout = join(w.root, "chosen")
		const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: w.root }).status).toBe(0)
		git("init", "-q", checkout)
		git("-C", checkout, "remote", "add", "origin", "git@github.com:someone/chosen.git")
		const state = join(w.root, "var/repos/chosen")
		mkdirSync(join(state, "session-bus/pm-cc-main-inbox"), { recursive: true })
		writeFileSync(join(state, "checkout"), checkout + "\n")
		rmSync(w.config)
		w.gh(`[ "$1 $2" = "auth token" ] && pwd | grep -q /chosen$ && echo chosen-login`)
		const old = { number: 4, state: "MERGED", headRefName: "feat/old", merged: true, mergedAt: new Date().toISOString(), mergeCommit: { oid: sha("e") },
			labels: { nodes: [] }, comments: { nodes: [], totalCount: 0 }, reviews: { nodes: [], totalCount: 0 }, commits: { nodes: [] } }
		const pr = (labels: string[], mergeable: string) => ({
			number: 5, state: "OPEN", headRefName: "feat/x", merged: false, mergeable, labels: { nodes: labels.map(name => ({ name })) },
			comments: { nodes: [], totalCount: 0 }, reviews: { nodes: [], totalCount: 0 }, commits: { nodes: [] },
		})
		const output = w.run(["-e", `
			import { poll } from ${JSON.stringify(join(import.meta.dir, "../gh-status/poller.ts"))}
			const prs = ${JSON.stringify([pr([], "MERGEABLE"), pr([], "CONFLICTING")])}
			const seen = new Set()
			globalThis.fetch = async (url, init) => {
				seen.add(new Headers(init.headers).get("authorization").split(" ")[1])
				if (url.endsWith("/graphql")) {
					const { owner, name } = JSON.parse(init.body).variables
					seen.add(owner + "/" + name)
					return Response.json({ data: { viewer: { login: "human" }, repository: { pullRequests: { nodes: [prs.shift(), ${JSON.stringify(old)}] } } } })
				}
				return Response.json(url.includes("/actions/runs?") ? { workflow_runs: [] } : [])
			}
			await poll()
			await Bun.write(${JSON.stringify(join(state, "gh-status/events/ci.log"))}, JSON.stringify({ type: "ci-slow", branch: "main", run: 9 }) + "\\n")
			await poll()
			console.log([...seen].sort().join(" "))
		`])
		expect(output.trim()).toBe("chosen-login someone/chosen")
		expect(readFileSync(join(state, "events/pm-cc-main"), "utf8").trim().split("\n").sort()).toEqual(["ci:ci-slow main run 9", "pr:5 conflict"])
		expect(existsSync(join(state, "events", PLATFORM))).toBe(false)
	} finally {
		w.close()
	}
})

test("without watch roles in the config, main gets releases, deploys and unmatched failures", () => {
	const w = fixture()
	try {
		const MAIN = "pm-cc-main"
		writeFileSync(w.config, JSON.stringify({ ...w.project, watch: undefined }))
		mkdirSync(join(w.state, "session-bus", MAIN + "-inbox"))
		w.poll()
		writeFileSync(join(w.logs, "ci.log"), jsonl(
			{ type: "release-promoted", channel: "alpha", sha: sha("3") },
			{ type: "deploy-live", target: "demo", sha: sha("4") },
			{ type: "release-red", channel: "rc", reason: "broken" },
		))
		w.poll()
		expect(w.lines(MAIN)).toBe('release:alpha promoted 333333333\ndeploy:demo 444444444 live\nrelease:rc red ["broken"]\n')
		expect([PLATFORM, QA].map(w.lines)).toEqual(["", ""])
	} finally {
		w.close()
	}
})

test("a promoted release goes to QA only, not PMs", () => {
	const w = fixture()
	try {
		w.gh("exit 1")
		w.poll()
		writeFileSync(join(w.logs, "ci.log"), jsonl({ type: "release-promoted", channel: "alpha", sha: sha("3") }))
		w.poll()
		expect(w.lines(PLATFORM)).toBe("")
		expect(w.lines(QA)).toBe("release:alpha promoted 333333333\n")
		expect(w.lines(OPD)).toBe("")
	} finally {
		w.close()
	}
})

test("shared-only and accounting PRs reach their owners without broadcasting", () => {
	const w = fixture()
	const hrm = "pm-cc-hrm"
	try {
		w.poll()
		w.owner("feat/shared", PLATFORM)
		w.owner("feat/accounting-and-scripts", hrm)
		w.owner("feat/foreign", PLATFORM, w.root)
		for (const [number, branch, labels] of [
			[1, "feat/shared", []],
			[2, "feat/accounting-and-scripts", ["lane:accounting"]],
			[3, "feat/foreign", []],
		]) {
			writeFileSync(join(w.status, `pr-${number}.json`), JSON.stringify({ state: "OPEN", branch, labels }))
			writeFileSync(join(w.logs, `pr-${number}.log`), jsonl({ type: "conflict" }))
		}
		w.poll("pr:3 has no lane label or branch owner\n")
		w.poll()
		expect(roles.map(w.lines)).toEqual(["pr:1 conflict\n", "", "", ""])
		expect(w.lines(hrm)).toBe("pr:2 conflict\n")
	} finally {
		w.close()
	}
})

test("bare Codex approvals stay silent for all PM lanes without polling reactions", () => {
	const w = fixture()
	try {
		const lanes = [PLATFORM, "pm-cc-opd", OPD, HRM]
		for (const role of lanes) mkdirSync(join(w.state, "session-bus", role + "-inbox"), { recursive: true })
		Object.assign(w.env, { GH_REPO: "org/app", GH_TOKEN: "fixture" })
		w.gh("exit 1")
		w.owner("feat/timing", PLATFORM)
		for (const [number, branch, lane] of [[7, "feat/employees", "hrm"], [8, "feat/timing", "hrm"]]) {
			writeFileSync(join(w.status, `pr-${number}.json`), JSON.stringify({
				number, branch, state: "OPEN", isDraft: false, headOid: sha("a"), labels: [`lane:${lane}`],
			}))
			writeFileSync(join(w.logs, `pr-${number}.log`), jsonl({
				type: "commented", actor: "chatgpt-codex-connector[bot]",
				body: `<!-- codex-review-state {"code_review":{"commit_sha":"${sha("a")}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"}} -->`,
			}))
		}
		w.poll()
		expect(lanes.map(w.lines)).toEqual(["", "", "", ""])
	} finally {
		w.close()
	}
})

test("bgh writes suppress only the acting subscriber's matching events", () => {
	const w = fixture()
	const marker = join("/tmp/cc-session-roles", crypto.randomUUID())
	try {
		mkdirSync(dirname(marker), { recursive: true })
		writeFileSync(marker, PLATFORM)
		w.gh(`case "$1 $2" in
			"pr comment") echo https://github.com/o/r/pull/8#issuecomment-101 ;;
			"pr close") [ "$3" != 9 ] || exit 3 ;;
			"pr view") exit 1 ;;
		esac`)
		const bgh = (...args: string[]) => spawnSync(join(import.meta.dir, "../bgh/bgh"), args, {
			cwd: w.root, encoding: "utf8",
			env: { ...w.env, CLAUDE_CODE_SESSION_ID: marker.split("/").at(-1), BGH_SELF_LOG: "" },
		})
		w.poll()
		for (const number of [8, 9]) writeFileSync(join(w.status, `pr-${number}.json`), '{"labels":["lane:platform","lane:product","lane:opd"]}')
		mkdirSync(join(w.state, "gh-status/watch"))
		for (const role of [PLATFORM, PRODUCT]) writeFileSync(join(w.state, "gh-status/watch", role + ".list"), "issue:10\n")

		expect(bgh("pr", "close", "-R", "o/r", "https://github.com/o/r/pull/8").status).toBe(0)
		w.env.GH_TOKEN = "fixture"
		expect(bgh("pr", "comment", "8", "--body", "hello").stdout).toContain("#issuecomment-101")
		expect(bgh("issue", "comment", "10", "-b", "hello").status).toBe(0)
		expect(bgh("pr", "close", "9").status).toBe(3)
		expect(bgh("pr", "list", "--search", "pr close 9").status).toBe(0)
		const at = new Date().toISOString()
		const comment = { at, type: "commented", actor: "agent-bot", body: "hello" }
		writeFileSync(join(w.logs, "pr-8.log"), jsonl(
			{ at, type: "closed" }, { ...comment, id: 101 }, { ...comment, id: 102, body: "another lane" },
			{ at, type: "reopened" }, { at: new Date(Date.now() + 600_000).toISOString(), type: "closed" },
		))
		writeFileSync(join(w.logs, "pr-9.log"), jsonl({ at, type: "closed" }))
		writeFileSync(join(w.logs, "issue-10.log"), jsonl(comment))
		w.poll()
		const plain = (role: string) => w.lines(role).replace(/\t.*$/gm, "")
		const other = 'pr:8 agent-bot comments ["another lane"]\npr:8 reopened\npr:8 closed\npr:9 closed\n'
		expect(plain(PLATFORM)).toBe(other)
		expect(plain(PRODUCT)).toBe('issue:10 agent-bot comments ["hello"]\npr:8 closed\npr:8 agent-bot comments ["hello"]\n' + other)
		expect(plain(OPD)).toBe('pr:8 closed\npr:8 agent-bot comments ["hello"]\n' + other)

		for (const args of [["reopen"], ["ready"], ["ready", "--undo"], ["edit", "--title", "123"], ["review", "-r"], ["merge", "-s"]]) {
			expect(bgh("pr", ...args, "8").status).toBe(0)
		}
		appendFileSync(join(w.logs, "pr-8.log"), jsonl(...["reopened", "ready", "draft", "edited", "changes-requested", "merged"]
			.map(type => ({ type, at, actor: "agent-bot" }))))
		w.poll()
		expect(plain(PLATFORM)).toBe(other)
		expect(plain(PRODUCT)).toContain("pr:8 agent-bot requests-changes")
		writeFileSync(marker, PRODUCT)
		expect(bgh("pr", "close", "8").status).toBe(0)
		const before = plain(PRODUCT)
		appendFileSync(join(w.logs, "pr-8.log"), jsonl({ type: "closed", at: new Date().toISOString() }))
		w.poll()
		expect(plain(PRODUCT)).toBe(before)
		expect(plain(PLATFORM)).toBe(other + "pr:8 closed\n")

		expect(bgh("pr", "review", "9", "--comment", "-b", "note").status).toBe(0)
		appendFileSync(join(w.logs, "pr-9.log"), jsonl(
			{ ...comment, kind: "review", body: "note" },
			{ at, type: "changes-requested", actor: "reviewer", body: "revise" },
		))
		w.poll()
		expect(plain(PRODUCT)).toBe(before + 'pr:9 reviewer requests-changes ["revise"]\n')
		expect(plain(PLATFORM)).toContain('pr:9 agent-bot comments ["note"]')
	} finally {
		rmSync(marker, { force: true })
		w.close()
	}
})

test("a review GraphQL and REST both report is one line, whatever the bot login spelling", () => {
	const w = fixture()
	try {
		w.poll()
		const body = "Checked the totals."
		const at = new Date().toISOString()
		writeFileSync(join(w.status, "pr-10144.json"), JSON.stringify({ number: 10144, state: "OPEN", isDraft: false, branch: "feat/gate", labels: ["lane:platform"] }))
		writeFileSync(join(w.logs, "pr-10144.log"), jsonl(
			{ at, type: "approved", actor: "acme-auto", body: "Routine PR: CI and PR shape passed on this head." },
			{ at, type: "approved", actor: "acme-auto", body },
			{ at, type: "commented", id: 4144, actor: "acme-auto[bot]", kind: "review", body },
			{ at, type: "changes-requested", actor: "reviewer", body: "revise" },
			{ at, type: "commented", id: 4145, actor: "reviewer", kind: "review", body: "revise" },
		))
		w.poll()
		expect(w.lines(PLATFORM).replace(/\t.*$/gm, "")).toBe(
			`pr:10144 acme-auto comments [${JSON.stringify(body)}]\npr:10144 reviewer requests-changes ["revise"]\n`,
		)
	} finally {
		w.close()
	}
})

test("ci-queued and host-strain stay silent while ci-slow still reaches platform", () => {
	const w = fixture()
	try {
		w.poll()
		writeFileSync(join(w.logs, "ci.log"), jsonl(
			{ type: "ci-queued", branch: "feat/other", run: 101 },
			{ type: "host-strain", branch: "main", run: 102 },
			{ type: "ci-slow", branch: "main", run: 103 },
		))
		w.poll()
		expect(w.lines(PLATFORM)).toBe("ci:ci-slow main run 103\n")
		expect([PRODUCT, OPD, QA].map(w.lines)).toEqual(["", "", ""])
	} finally {
		w.close()
	}
})
