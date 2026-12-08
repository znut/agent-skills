import { describe, expect, it } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handle } from "./app.mjs"
import { nextReady } from "./core.mjs"
import { fetchOpenIssues, mapIssue } from "./import-github.mjs"
import { sqliteSql } from "./sqlite.mjs"
import { PlanStore } from "./store.mjs"

const PLAN = join(import.meta.dir, "plan.mjs")

async function memStore() {
	const store = new PlanStore(sqliteSql(":memory:"), () => 1000)
	await store.init()
	return store
}

function issue(number: number, extra: Record<string, unknown> = {}) {
	return {
		number,
		title: `Issue ${number}`,
		body: "",
		labels: { nodes: [] },
		blockedBy: { nodes: [] },
		closedByPullRequestsReferences: { nodes: [] },
		projectItems: { nodes: [] },
		...extra,
	}
}

const boardItem = (status: string | null, service: string | null, number = 1, owner = "acme") => ({
	project: { number, owner: { login: owner } },
	status: status ? { name: status } : null,
	service: service ? { name: service } : null,
})

const TARGET = { owner: "acme", repo: "app", project: { owner: "acme", number: 1 } }

describe("store", () => {
	it("allocates ids, keeps dependencies acyclic, and lists next-ready per lane", async () => {
		const s = await memStore()
		const a = await s.create({ title: "a", lane: "platform", status: "ready" })
		const b = await s.create({ title: "b", lane: "platform", status: "ready", after_ids: [a.id] })
		const c = await s.create({ title: "c", lane: "product", status: "ready", priority: 1 })
		expect([a.id, b.id, c.id]).toEqual([1, 2, 3])
		expect(nextReady(await s.list(), "platform").map((t) => t.id)).toEqual([1])
		await expect(s.update(a.id, { after_ids: [b.id] })).rejects.toThrow()
		await expect(s.update(a.id, { after_ids: [99] })).rejects.toThrow()
		await s.update(a.id, { status: "done" })
		expect(nextReady(await s.list(), "platform").map((t) => t.id)).toEqual([2])
		expect(nextReady(await s.list()).map((t) => t.id)).toEqual([3, 2])
		await expect(s.update(b.id, { status: "nope" })).rejects.toThrow()
	})
})

describe("github import", () => {
	it("maps board status and lane, and keeps only same-repo blockers", () => {
		const row = mapIssue(
			issue(5, {
				labels: { nodes: [{ name: "bug" }] },
				blockedBy: { nodes: [{ number: 3, repository: { nameWithOwner: "acme/app" } }, { number: 4, repository: { nameWithOwner: "acme/other" } }] },
				projectItems: { nodes: [boardItem("Done", "Platform", 2), boardItem("Ready", "EMR - Dental")] },
			}),
			TARGET,
		)
		expect(row).toMatchObject({ id: 5, status: "ready", lane: "emr-dental", after_ids: [3], body: null })
		const labelled = mapIssue(issue(6, { labels: { nodes: [{ name: "lane:platform" }] }, projectItems: { nodes: [boardItem("Ready", "Practice")] } }), TARGET)
		expect(labelled.lane).toBe("platform")
		const inPr = mapIssue(
			issue(7, { projectItems: { nodes: [boardItem("In Progress", null)] }, closedByPullRequestsReferences: { nodes: [{ number: 70, url: "https://github.com/acme/app/pull/70" }] } }),
			TARGET,
		)
		expect(inPr).toMatchObject({ status: "pr_open", pr_number: 70, lane: null })
		expect(mapIssue(issue(8, { projectItems: { nodes: [boardItem("Ready", "Shared", 1, "someone-else")] } }), TARGET).status).toBe("backlog")
	})

	it("follows pagination with one query per page", () => {
		const calls: string[][] = []
		const pages = [
			{ data: { rateLimit: { cost: 1, remaining: 10 }, repository: { issues: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [issue(1)] } } } },
			{ data: { rateLimit: { cost: 1, remaining: 9 }, repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issue(2)] } } } },
		]
		const out = fetchOpenIssues(TARGET, (args: string[]) => {
			calls.push(args)
			return JSON.stringify(pages[calls.length - 1])
		})
		expect(out.nodes.map((n) => n.number)).toEqual([1, 2])
		expect(out).toMatchObject({ cost: 2, remaining: 9 })
		expect(calls[1]).toContain("after=c1")
	})

	it("is idempotent, closes issues that left the open set, and keeps plan-owned fields and tickets", async () => {
		const s = await memStore()
		const native = await s.create({ title: "native" })
		const rows = [mapIssue(issue(10, { projectItems: { nodes: [boardItem("Ready", "Platform")] } }), TARGET), mapIssue(issue(11), TARGET)]
		expect(await s.importTickets(rows, "github")).toMatchObject({ inserted: 2, updated: 0, closed: 0 })
		expect(await s.importTickets(rows, "github")).toMatchObject({ inserted: 0, updated: 0, unchanged: 2 })
		await s.update(10, { task_class: "tooling", priority: 2 })
		await s.update(11, { status: "done" })
		await expect(s.importTickets([rows[0], { ...rows[1], id: native.id }], "github")).rejects.toThrow()
		expect(await s.get(native.id)).toMatchObject({ title: "native", source: "plan" })
		expect((await s.get(11))?.status).toBe("done")
		const { lane, ...noLane } = { ...rows[0], status: "active" }
		expect(lane).toBe("platform")
		expect(await s.importTickets([noLane], "github")).toMatchObject({ updated: 1, closed: 1 })
		expect(await s.importTickets([noLane], "github")).toMatchObject({ updated: 0, unchanged: 1 })
		expect(await s.get(10)).toMatchObject({ status: "active", lane: null, task_class: "tooling", priority: 2 })
		expect((await s.get(11))?.status).toBe("closed")
		await expect(s.importTickets([{ ...rows[0], task_class: "ui" }], "github")).rejects.toThrow()
	})
})

describe("import guards", () => {
	it("drops waits on a number a plan ticket holds", async () => {
		const s = await memStore()
		const native = await s.create({ title: "native" })
		const row = mapIssue(issue(2, { blockedBy: { nodes: [{ number: native.id, repository: { nameWithOwner: "acme/app" } }] }, projectItems: { nodes: [boardItem("Ready", "Platform")] } }), TARGET)
		await s.importTickets([row], "github")
		expect((await s.get(2))?.after_ids).toEqual([])
		expect(nextReady(await s.list(), "platform").map((t) => t.id)).toEqual([2])
	})

	it("rejects an API import that repeats an id", async () => {
		const s = await memStore()
		const row = mapIssue(issue(3), TARGET)
		const res = await handle(new Request("http://plan/api/import", { method: "POST", body: JSON.stringify({ source: "github", tickets: [row, row] }) }), s, "write")
		expect(res.status).toBe(400)
		expect((await res.json()).error).toContain("T-3")
		expect(await s.get(3)).toBeNull()
	})
})

describe("web app", () => {
	it("serves the board escaped and refuses writes on a read scope", async () => {
		const s = await memStore()
		await s.create({ title: "<script>x</script>", lane: "platform", status: "ready" })
		const board = await handle(new Request("http://plan/?lane=platform"), s, "read")
		expect(board.status).toBe(200)
		expect(await board.text()).not.toContain("<script>x")
		const write = await handle(new Request("http://plan/api/tickets", { method: "POST", body: JSON.stringify({ title: "y" }) }), s, "read")
		expect(write.status).toBe(403)
		const created = await handle(new Request("http://plan/api/tickets", { method: "POST", body: JSON.stringify({ title: "y" }) }), s, "write")
		expect(created.status).toBe(201)
		expect((await handle(new Request("http://plan/api/tickets/T-99"), s, "read")).status).toBe(404)
	})
})

describe("plan CLI", () => {
	it("adds, links, and lists next-ready, and imports from the cache with no network", () => {
		const dir = mkdtempSync(join(tmpdir(), "plan-cli-"))
		const home = join(dir, "tools-home")
		mkdirSync(join(home, "config"), { recursive: true })
		mkdirSync(join(home, "var", "plan"), { recursive: true })
		writeFileSync(join(home, "config", "acme.json"), JSON.stringify({ name: "acme", org: "acme", repo: "app", board: { owner: "acme", projectNumber: 1 } }))
		writeFileSync(
			join(home, "var", "plan", "github-acme-app.json"),
			JSON.stringify({ fetched_at: "2026-12-08T00:00:00Z", cost: 1, remaining: 9, nodes: [issue(500, { projectItems: { nodes: [boardItem("Ready", "Platform")] } })] }),
		)
		const env = { ...process.env, AGENT_TOOLS_HOME: home, PLAN_URL: "", GH_TOKEN: "" }
		const plan = (...args: string[]) => {
			const r = Bun.spawnSync(["bun", PLAN, "--db", join(dir, "plan.db"), ...args], { env, stdin: "ignore" })
			return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
		}
		expect(plan("import", "github", "--config", "acme", "--from-cache", "--json").code).toBe(0)
		expect(plan("add", "Second", "--lane", "platform", "--status", "ready").code).toBe(0)
		expect(plan("dep", "add", "T-501", "500").code).toBe(0)
		expect(JSON.parse(plan("next-ready", "--lane", "platform", "--json").out).map((t: { id: number }) => t.id)).toEqual([500])
		expect(plan("update", "500", "--status", "done").err).toContain("T-500")
		expect(JSON.parse(plan("next-ready", "--lane", "platform", "--json").out).map((t: { id: number }) => t.id)).toEqual([501])
		expect(plan("show", "T-999").code).toBe(4)
		expect(plan("update", "501", "--status", "bogus").code).toBe(2)
	})
})
