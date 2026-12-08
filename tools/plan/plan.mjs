#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { agentToolsHome, loadConfig, readToken } from "../lib/config.mjs"
import { writeAtomic } from "../lib/fs-util.mjs"
import { handle } from "./app.mjs"
import { IMPORTED, PlanError, STATUSES, nextReady } from "./core.mjs"
import { HttpStore } from "./http-store.mjs"
import { fetchOpenIssues, mapIssue } from "./import-github.mjs"
import { sqliteSql } from "./sqlite.mjs"
import { PlanStore } from "./store.mjs"

const USAGE = `usage: plan [--db FILE] [--json] <command> [args]

commands:
  add <title> [--lane L] [--status S] [--class C] [--size S] [--priority N] [--after ID,ID] [--body TEXT | --body-file FILE]
  list [--lane L] [--status S]
  show <id>
  update <id> [--title T] [--lane L] [--status S] [--class C] [--size S] [--priority N] [--pr N] [--pr-url URL]
              [--feature ID] [--body TEXT | --body-file FILE]      an empty value clears the field
  dep add <id> <after-id>...      <id> waits until every after-id is done or closed
  dep rm <id> <after-id>...
  next-ready [--lane L]           ready tickets with nothing left to wait on, by priority then id
  import github (--config NAME | --repo OWNER/REPO [--project OWNER/NUMBER]) [--from-cache]
                                  one-way copy of the repo's open issues and that board's Status and Service
  serve [--port N]                read-only web UI and API on 127.0.0.1 (default port 8787), local store only

store, first match wins:
  PLAN_URL + PLAN_TOKEN           hosted Worker; the token is the Worker's read or write token
  --db FILE, or PLAN_DB           local SQLite file
  otherwise                       plan.db in the current repo's git common dir

ids take 123 or T-123. statuses: ${STATUSES.join(", ")}.
--config NAME reads $AGENT_TOOLS_HOME/config/NAME.json (org, repo, board, token); otherwise gh's own login is used.
import caches the GitHub answer at $AGENT_TOOLS_HOME/var/plan/github-<owner>-<repo>.json; --from-cache reads it with no network.
`

const OPTIONS = {
	db: { type: "string" },
	json: { type: "boolean" },
	help: { type: "boolean", short: "h" },
	lane: { type: "string" },
	status: { type: "string" },
	class: { type: "string" },
	size: { type: "string" },
	priority: { type: "string" },
	after: { type: "string" },
	body: { type: "string" },
	"body-file": { type: "string" },
	title: { type: "string" },
	pr: { type: "string" },
	"pr-url": { type: "string" },
	feature: { type: "string" },
	config: { type: "string" },
	repo: { type: "string" },
	project: { type: "string" },
	"from-cache": { type: "boolean" },
	port: { type: "string" },
}

const parseId = (s) => {
	const m = String(s ?? "").match(/^(?:T-)?(\d+)$/i)
	if (!m || Number(m[1]) === 0) throw new PlanError(`not a ticket id: ${s}`)
	return Number(m[1])
}
const parseInt0 = (name, s) => {
	if (s === undefined) return undefined
	if (s === "") return null
	if (!/^-?\d+$/.test(s)) throw new PlanError(`--${name} must be an integer`)
	return Number(s)
}

function fieldsFrom(v) {
	return {
		title: v.title,
		lane: v.lane,
		status: v.status,
		task_class: v.class,
		task_size: v.size,
		priority: parseInt0("priority", v.priority),
		pr_number: parseInt0("pr", v.pr),
		pr_url: v["pr-url"],
		feature_id: v.feature,
		body: v["body-file"] !== undefined ? readFileSync(v["body-file"], "utf8") : v.body,
		after_ids: v.after === undefined ? undefined : v.after.split(",").filter(Boolean).map(parseId),
	}
}

function openStore(v) {
	if (process.env.PLAN_URL) {
		if (!process.env.PLAN_TOKEN) throw new PlanError("PLAN_URL needs PLAN_TOKEN")
		return { store: new HttpStore(process.env.PLAN_URL, process.env.PLAN_TOKEN), local: false }
	}
	let path = v.db || process.env.PLAN_DB
	if (!path) {
		try {
			path = join(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(), "plan.db")
		} catch {
			throw new PlanError("not in a git repo: pass --db FILE or set PLAN_DB")
		}
	}
	return { store: new PlanStore(sqliteSql(path)), local: true }
}

const line = (t) => `T-${t.id}\t${t.status}\t${t.lane ?? "-"}\t${t.title}`

function show(t) {
	const rows = [
		`T-${t.id} ${t.title}`,
		`status: ${t.status}`,
		`lane: ${t.lane ?? "-"}`,
		`class/size: ${t.task_class ?? "-"} / ${t.task_size ?? "-"}`,
		`priority: ${t.priority ?? "-"}`,
		`after: ${t.after_ids.map((a) => `T-${a}`).join(", ") || "-"}`,
		`pr: ${t.pr_url ?? t.pr_number ?? "-"}`,
		`source: ${t.source}`,
	]
	return `${rows.join("\n")}${t.body ? `\n\n${t.body}` : ""}`
}

function importTarget(v) {
	if (v.config) {
		const config = loadConfig(v.config)
		if (!process.env.GH_TOKEN && !v["from-cache"] && (config.tokenItem || config.tokenFile)) process.env.GH_TOKEN = readToken(config)
		const project = config.board ? { owner: config.board.owner, number: config.board.projectNumber } : null
		return { owner: config.org, repo: config.repo, project }
	}
	const [owner, repo] = (v.repo ?? "").split("/")
	if (!owner || !repo) throw new PlanError("import github needs --config NAME or --repo OWNER/REPO")
	let project = null
	if (v.project) {
		const [powner, num] = v.project.split("/")
		if (!powner || !/^\d+$/.test(num ?? "")) throw new PlanError("--project takes OWNER/NUMBER")
		project = { owner: powner, number: Number(num) }
	}
	return { owner, repo, project }
}

async function importGithub(store, v) {
	const target = importTarget(v)
	const cachePath = join(agentToolsHome(), "var", "plan", `github-${target.owner}-${target.repo}.json`)
	let cache
	if (v["from-cache"]) {
		if (!existsSync(cachePath)) throw new PlanError(`no cache yet: ${cachePath}`)
		cache = JSON.parse(readFileSync(cachePath, "utf8"))
	} else {
		const { nodes, cost, remaining } = fetchOpenIssues(target)
		cache = { fetched_at: new Date().toISOString(), owner: target.owner, repo: target.repo, cost, remaining, nodes }
		writeAtomic(cachePath, JSON.stringify(cache))
	}
	const rows = cache.nodes.map((n) => mapIssue(n, target))
	const result = await store.importTickets(rows, "github")
	return { ...result, open_issues: rows.length, fetched_at: cache.fetched_at, graphql_cost: v["from-cache"] ? 0 : cache.cost, graphql_remaining: cache.remaining, cache: cachePath }
}

async function run(argv) {
	const { values: v, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
	json = Boolean(v.json)
	const [cmd, ...args] = positionals
	if (v.help || !cmd) return { text: USAGE }
	if (!["add", "list", "show", "update", "dep", "next-ready", "import", "serve"].includes(cmd)) throw new PlanError(`unknown command: ${cmd}\n\n${USAGE}`)
	const { store, local } = openStore(v)
	await store.init()
	if (cmd === "add") {
		const t = await store.create({ ...fieldsFrom(v), title: args.join(" ") })
		return { data: t, text: line(t) }
	}
	if (cmd === "list") {
		const list = await store.list({ lane: v.lane, status: v.status })
		return { data: list, text: list.map(line).join("\n") }
	}
	if (cmd === "show") {
		const t = await store.get(parseId(args[0]))
		if (!t) throw new PlanError(`T-${parseId(args[0])} does not exist`, 404)
		return { data: t, text: show(t) }
	}
	if (cmd === "update") {
		const id = parseId(args[0])
		const patch = Object.fromEntries(Object.entries(fieldsFrom(v)).filter(([, x]) => x !== undefined))
		const before = await store.get(id)
		const mirrored = Object.keys(patch).filter((k) => IMPORTED.includes(k))
		if (before && before.source !== "plan" && mirrored.length) console.error(`plan: T-${id} mirrors ${before.source}; the next import overwrites ${mirrored.join(", ")}`)
		const t = await store.update(id, patch)
		return { data: t, text: line(t) }
	}
	if (cmd === "dep") {
		const [op, idArg, ...rest] = args
		if (!["add", "rm"].includes(op) || !rest.length) throw new PlanError("usage: plan dep add|rm <id> <after-id>...")
		const id = parseId(idArg)
		const t = await store.get(id)
		if (!t) throw new PlanError(`T-${id} does not exist`, 404)
		const ids = rest.map(parseId)
		const after = op === "add" ? [...t.after_ids, ...ids] : t.after_ids.filter((a) => !ids.includes(a))
		const updated = await store.update(id, { after_ids: after })
		return { data: updated, text: `T-${id} after ${updated.after_ids.map((a) => `T-${a}`).join(", ") || "nothing"}` }
	}
	if (cmd === "next-ready") {
		const list = nextReady(await store.list(), v.lane)
		return { data: list, text: list.map(line).join("\n") }
	}
	if (cmd === "import") {
		if (args[0] !== "github") throw new PlanError("usage: plan import github ...")
		const r = await importGithub(store, v)
		return {
			data: r,
			text: `${r.open_issues} open issues: ${r.inserted} new, ${r.updated} changed, ${r.unchanged} unchanged, ${r.closed} closed; graphql cost ${r.graphql_cost}, ${r.graphql_remaining} left (as of ${r.fetched_at})`,
		}
	}
	if (!local) throw new PlanError("serve runs on a local store; the hosted UI is the Worker")
	const server = Bun.serve({ hostname: "127.0.0.1", port: parseInt0("port", v.port) ?? 8787, fetch: (req) => handle(req, store, "read") })
	console.error(`plan: serving http://127.0.0.1:${server.port}/`)
	return null
}

let json = false
try {
	const out = await run(process.argv.slice(2))
	if (out) console.log(json && out.data !== undefined ? JSON.stringify(out.data, null, 2) : out.text)
} catch (error) {
	if (!(error instanceof PlanError) && error?.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION" && error?.code !== "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") throw error
	console.error(`plan: ${error.message}`)
	process.exit(error.status === 404 ? 4 : 2)
}
