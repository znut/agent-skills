import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluateReview, loadJevKey } from "./jev-pr-gate.mjs"

const dir = mkdtempSync(join(tmpdir(), "jev-pr-gate-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("loadJevKey prefers env var over jev.env file", () => {
	const envFile = join(dir, "jev.env")
	writeFileSync(envFile, "JEV_API_KEY='file-key'\n")
	expect(loadJevKey({ JEV_ENV_FILE: envFile })).toBe("file-key")
	expect(loadJevKey({ JEV_API_KEY: "env-key", JEV_ENV_FILE: envFile })).toBe("env-key")
	expect(loadJevKey({ JEV_ENV_FILE: join(dir, "missing.env") })).toBeNull()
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

test("the CLI exits 2 when no review answer is available", () => {
	const bin = join(import.meta.dir, "jev-pr-gate.mjs")
	const r = spawnSync("bun", [bin, "--mode", "review", "--stdin"], {
		input: JSON.stringify({ title: "Fix", files: [] }),
		env: { ...process.env, JEV_API_KEY: "", JEV_ENV_FILE: join(dir, "none"), JEV_LOG_FILE: "" },
		encoding: "utf8",
	})
	expect(r.status).toBe(2)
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

test("evaluateReview respects custom threshold and caches separately", async () => {
	const env = { JEV_API_KEY: "k", JEV_LOG_FILE: join(dir, "review-threshold.jsonl") }
	const scores = [0.6, 0.6]
	const fetchImpl = (async () => Response.json({ answers: { code_risk: { noul: scores.shift() } } })) as unknown as typeof fetch
	const payload = { commits: "fix", files: [], diffExcerpt: "+x" }
	expect((await evaluateReview(payload, { env, fetchImpl })).needsReview).toBe(false)
	expect((await evaluateReview(payload, { env, fetchImpl, threshold: 0.5 })).needsReview).toBe(true)
	expect(scores).toEqual([])
})
