import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	cleanBody,
	evaluatePo,
	evaluateReview,
	fallbackNeedsPo,
	loadJevKey,
	normalizeGhPrView,
	poDecision,
} from "./jev-pr-gate.mjs"

const dir = mkdtempSync(join(tmpdir(), "jev-pr-gate-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("cleanBody strips HTML comments and image tags/markdown", () => {
	const raw = "<!-- hidden -->\nResolves #10\n\n![shot](https://example.com/a.png)\n<img src=\"x\">\nReal summary."
	expect(cleanBody(raw)).toBe("Resolves #10 Real summary.")
})

test("fallbackNeedsPo holds new product pages and big UI mocks, skips prints and small tweaks", () => {
	expect(fallbackNeedsPo([{ status: "A", path: "apps/hrm/src/routes/(app)/attendance/summary/+page.svelte", add: 80 }]).hold).toBe(true)
	expect(fallbackNeedsPo([{ status: "A", path: "apps/hrm/src/routes/(app)/employees/print/+page.svelte", add: 80 }]).hold).toBe(false)
	expect(fallbackNeedsPo([{ status: "M", path: "apps/hrm/src/routes/(app)/employees/+page.svelte", add: 200 }]).hold).toBe(false)
	expect(fallbackNeedsPo([{ status: "A", path: "apps/mockups/src/routes/hrm/summary/+page.svelte", add: 40 }]).hold).toBe(true)
	expect(fallbackNeedsPo([{ status: "M", path: "apps/mockups/src/routes/hrm/summary/+page.svelte", add: 160 }]).hold).toBe(true)
	expect(fallbackNeedsPo([{ status: "M", path: "apps/mockups/src/routes/hrm/summary/+page.svelte", add: 40 }]).hold).toBe(false)
})

test("normalizeGhPrView skips already-labeled, already-approved, and non-default base PRs", () => {
	expect(normalizeGhPrView({ number: 1, labels: [{ name: "needs-po" }], baseRefName: "main" }).skip).toBe("already-needs-po")
	expect(normalizeGhPrView({ number: 1, labels: [], reviews: [{ state: "APPROVED" }], baseRefName: "main" }).skip).toBe("already-approved")
	expect(normalizeGhPrView({ number: 1, labels: [], reviews: [], baseRefName: "feat/stack" }).skip).toBe("non-default-base:feat/stack")

	const norm = normalizeGhPrView(
		{
			number: 42,
			title: "New page",
			body: "Summary",
			labels: [{ name: "lane:hrm" }],
			reviews: [],
			baseRefName: "main",
			files: [{ path: "apps/hrm/src/routes/(app)/foo/+page.svelte", additions: 50, deletions: 0 }],
		},
		"diff --git a/apps/hrm/src/routes/(app)/foo/+page.svelte b/apps/hrm/src/routes/(app)/foo/+page.svelte\nnew file mode 100644\n+<h1>hi</h1>\n",
	)
	expect(norm.skip).toBeNull()
	expect(norm.payload?.files[0]).toEqual({ status: "A", path: "apps/hrm/src/routes/(app)/foo/+page.svelte", add: 50, del: 0 })
})

test("loadJevKey prefers env var over jev.env file", () => {
	const envFile = join(dir, "jev.env")
	writeFileSync(envFile, "JEV_API_KEY='file-key'\n")
	expect(loadJevKey({ JEV_ENV_FILE: envFile })).toBe("file-key")
	expect(loadJevKey({ JEV_API_KEY: "env-key", JEV_ENV_FILE: envFile })).toBe("env-key")
	expect(loadJevKey({ JEV_ENV_FILE: join(dir, "missing.env") })).toBeNull()
})

test("evaluatePo holds/passes via Jev and falls back cleanly on 402 or missing key", async () => {
	const logFile = join(dir, "audit.jsonl")
	const mockFetch = async (_url: URL | string, init?: RequestInit) => {
		const req = JSON.parse(String(init?.body || "{}"))
		const state = JSON.parse(req.state)
		const hold = state.title.includes("0-baht")
		return Response.json({
			model: "jev-1.16.0",
			answers: {
				new_page_or_mock: { noul: 0.04 },
				product_direction: { noul: hold ? 0.82 : 0.12 },
			},
			usage: { input_tokens: 400, output_tokens: 20 },
		})
	}

	const held = await evaluatePo(
		{ pr: 10469, title: "Keep open after 0-baht checkout", files: [] },
		{ apiKey: "k", fetchImpl: mockFetch, env: { JEV_LOG_FILE: logFile } },
	)
	expect(held).toMatchObject({ source: "jev", hold: true, model: "jev-1.16.0" })

	const pass = await evaluatePo(
		{ pr: 10518, title: "Fix typo", files: [] },
		{ apiKey: "k", fetchImpl: mockFetch, env: { JEV_LOG_FILE: logFile } },
	)
	expect(pass).toMatchObject({ source: "jev", hold: false })

	// 402 fallback triggers deterministic new-page detection
	const failFetch = async () => new Response("payment required", { status: 402 })
	const fbHold = await evaluatePo(
		{ title: "New P&L", files: [{ status: "A", path: "apps/accounting/src/routes/(app)/pl/+page.svelte", add: 90, del: 0 }] },
		{ apiKey: "k", fetchImpl: failFetch, env: { JEV_LOG_FILE: logFile } },
	)
	expect(fbHold).toMatchObject({ source: "fallback", hold: true })

	// Missing key fallback passes routine diff
	const noKeyPass = await evaluatePo(
		{ title: "Routine fix", files: [{ status: "M", path: "apps/hrm/src/lib/x.ts", add: 10, del: 2 }] },
		{ apiKey: null, env: { JEV_LOG_FILE: logFile } },
	)
	expect(noKeyPass).toMatchObject({ source: "fallback", hold: false })

	const lines = readFileSync(logFile, "utf8").trim().split("\n")
	expect(lines).toHaveLength(4)
})

test("a quoted PO decision settles product direction, never a new page", async () => {
	expect(poDecision('## Goal\n> PO decided (21 Dec): "add it to the Inventory matrix"\n')).toContain("add it to the Inventory matrix")
	expect(poDecision("**PO decided (21 Dec):** “go”")).toContain("go")
	expect(poDecision("PO decided this already")).toBeNull()
	expect(poDecision('The PO decided "x"')).toBeNull()
	const scores = (ui: number) => async () =>
		Response.json({ model: "m", answers: { new_page_or_mock: { noul: ui }, product_direction: { noul: 0.9 } } })
	const body = 'PO decided (21 Dec): "go"'
	const run = (ui: number, text: string) =>
		evaluatePo({ title: "t", body: text, files: [] }, { apiKey: "k", fetchImpl: scores(ui), env: { JEV_LOG_FILE: "" } })
	expect(await run(0.1, body)).toMatchObject({ hold: false, decided: body })
	expect((await run(0.1, "no quote")).hold).toBe(true)
	expect((await run(0.9, body)).hold).toBe(true)
})

test("evaluateReview returns needsReview at threshold 0.80 and unavailable on error", async () => {
	const mockFetch = async (_url: URL | string, init?: RequestInit) => {
		const state = JSON.parse(JSON.parse(String(init?.body || "{}")).state)
		return Response.json({
			model: "jev-1.16.0",
			answers: { code_risk: { noul: state.title.includes("ledger") ? 0.94 : 0.21 } },
		})
	}
	const risky = await evaluateReview(
		{ title: "Fix ledger void calculation", files: [] },
		{ apiKey: "k", fetchImpl: mockFetch, env: { JEV_LOG_FILE: "" } },
	)
	expect(risky).toMatchObject({ source: "jev", needsReview: true })

	const safe = await evaluateReview(
		{ title: "Add route to auth/routes.ts", files: [] },
		{ apiKey: "k", fetchImpl: mockFetch, env: { JEV_LOG_FILE: "" } },
	)
	expect(safe).toMatchObject({ source: "jev", needsReview: false })

	const offline = await evaluateReview(
		{ title: "Anything", files: [] },
		{ apiKey: null, env: { JEV_LOG_FILE: "" } },
	)
	expect(offline).toMatchObject({ source: "unavailable", needsReview: null })
})

test("CLI exit codes: 10 on hold, 0 on pass, 2 on review unavailable", () => {
	const bin = join(import.meta.dir, "jev-pr-gate.mjs")
	const r1 = spawnSync("bun", [bin, "--mode", "po", "--stdin"], {
		input: JSON.stringify({
			title: "New page",
			files: [{ status: "A", path: "apps/hrm/src/routes/(app)/x/+page.svelte", add: 50, del: 0 }],
		}),
		env: { ...process.env, JEV_API_KEY: "", JEV_ENV_FILE: join(dir, "none"), JEV_LOG_FILE: "" },
		encoding: "utf8",
	})
	expect(r1.status).toBe(10)

	const r2 = spawnSync("bun", [bin, "--mode", "po", "--stdin"], {
		input: JSON.stringify({
			title: "Fix",
			files: [{ status: "M", path: "apps/hrm/src/lib/a.ts", add: 5, del: 1 }],
		}),
		env: { ...process.env, JEV_API_KEY: "", JEV_ENV_FILE: join(dir, "none"), JEV_LOG_FILE: "" },
		encoding: "utf8",
	})
	expect(r2.status).toBe(0)

	const r3 = spawnSync("bun", [bin, "--mode", "review", "--stdin"], {
		input: JSON.stringify({ title: "Fix", files: [] }),
		env: { ...process.env, JEV_API_KEY: "", JEV_ENV_FILE: join(dir, "none"), JEV_LOG_FILE: "" },
		encoding: "utf8",
	})
	expect(r3.status).toBe(2)
})

test("evaluateReview keeps the first answer for the same diff", async () => {
	const env = { JEV_API_KEY: "k", JEV_LOG_FILE: join(dir, "review.jsonl") }
	const scores = [0.8, 0.75, 0.7]
	const fetchImpl = (async () => Response.json({ answers: { code_risk: { noul: scores.shift() } } })) as unknown as typeof fetch
	const review = (diffExcerpt: string) => evaluateReview({ commits: "fix", files: [], diffExcerpt }, { env, fetchImpl })
	expect((await review("+a")).needsReview).toBe(true)
	expect((await review("+a")).needsReview).toBe(true)
	expect((await review("+b")).needsReview).toBe(false)
	expect(scores).toEqual([0.7])
})
