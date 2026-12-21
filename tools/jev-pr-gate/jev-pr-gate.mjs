#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const DEFAULT_BASE_URL = "https://api.typesafe.ai"
export const DEFAULT_MODEL = "jev-preview"
export const PO_UI_THRESHOLD = 0.5
export const PO_DIR_THRESHOLD = 0.5
export const REVIEW_THRESHOLD = 0.8

export const PO_QUESTIONS = {
	new_page_or_mock: {
		type: "noul",
		instructions:
			"Does this pull request introduce a completely new user-facing page/dashboard or a major standalone UI mockup (in `apps/mockups`) that needs design approval before merge? Answer false for incremental changes to existing screens, bug fixes, print/export routes, or small fixture updates.",
	},
	product_direction: {
		type: "noul",
		instructions:
			"Does this pull request change a non-obvious product, clinical, checkout, or HR business policy (such as locking/voiding rules, chart/treatment workflows, shift/leave rules, or role capabilities) that a Product Owner should verify BEFORE it lands on staging? Answer false for bug fixes, Polary sync/queue fixes, backend optimizations, refactors, exports, or straightforward UI tweaks.",
	},
}

export const REVIEW_QUESTIONS = {
	code_risk: {
		type: "noul",
		instructions:
			"Does this code diff carry real bug, security, money-loss, or data-integrity risk that warrants an extra fresh-context LLM code review before merge? Answer true for: payment/void/receipt/payroll/ledger/DF calculation logic, auth/JWT/RBAC/encryption logic (NOT merely adding a route entry to `auth/routes.ts`), Polary sync/queue state machines, cross-app write invariants, or risky D1 migrations/queries. Answer false for: pure UI/mockups/copy/layout, adding a route to `auth/routes.ts`, CSV/Excel/print exports, read-only display/filters, docs, or small single-app fixes.",
	},
}

// The PM quotes the PO in the PR body: PO decided (21 Dec): "their words". It settles
// product direction only; a new page or a big mock still waits for the PO.
export function poDecision(body) {
	return String(body || "").match(/^[>\s*]*PO decided\b[^\n"“]*["“][^"”\n]+["”]/im)?.[0].trim() ?? null
}

export function agentToolsHome(env = process.env) {
	return env.AGENT_TOOLS_HOME || join(homedir(), ".config/agent-tools")
}

export function loadJevKey(env = process.env) {
	const direct = (env.JEV_API_KEY || env.TYPESAFE_API_KEY || "").trim()
	if (direct) return direct
	const envFile = env.JEV_ENV_FILE || join(agentToolsHome(env), "jev.env")
	if (!existsSync(envFile)) return null
	try {
		const txt = readFileSync(envFile, "utf8")
		const m = txt.match(/^\s*(?:export\s+)?(?:JEV_API_KEY|TYPESAFE_API_KEY)\s*=\s*['"]?([^'"\n]+)['"]?/m)
		return m ? m[1].trim() : null
	} catch {
		return null
	}
}

export function cleanBody(body, maxLen = 1200) {
	if (!body) return ""
	return String(body)
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/<img\b[^>]*>/gi, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen)
}

export function fallbackNeedsPo(files) {
	let mockSrcAdds = 0
	for (const f of files || []) {
		const st = String(f.status || "").toUpperCase()
		const p = String(f.path || "")
		const isAdded = st === "A" || st === "ADDED"
		if (
			isAdded &&
			/^(apps|platform)\/[^/]+\/src\/routes\/.*\/\+page\.svelte$/.test(p) &&
			!p.startsWith("apps/mockups/") &&
			!/\/(print|export)\/\+page\.svelte$/.test(p)
		) {
			return { hold: true, reason: `new-page:${p}` }
		}
		if (isAdded && /^apps\/mockups\/src\/routes\/.*\/\+page\.svelte$/.test(p)) {
			return { hold: true, reason: `new-mock-page:${p}` }
		}
		if (/^apps\/mockups\/src\/.*\.(svelte|ts)$/.test(p)) {
			mockSrcAdds += Number(f.add || 0)
		}
	}
	if (mockSrcAdds >= 150) {
		return { hold: true, reason: `big-mock:+${mockSrcAdds}` }
	}
	return { hold: false, reason: "fallback-pass" }
}

function git(args, cwd) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || "").trim()}`)
	return r.stdout
}

export function readGitDiffPayload(base, tip, cwd = process.cwd()) {
	const range = `${base}...${tip}`
	const ns = git(["diff", "--name-status", "--no-renames", range, "--"], cwd)
	const numstat = git(["diff", "--numstat", "--no-renames", range, "--"], cwd)
	const counts = new Map()
	let additions = 0
	let deletions = 0
	for (const line of numstat.split("\n")) {
		const parts = line.split("\t")
		if (parts.length !== 3) continue
		const a = /^\d+$/.test(parts[0]) ? Number(parts[0]) : 0
		const d = /^\d+$/.test(parts[1]) ? Number(parts[1]) : 0
		additions += a
		deletions += d
		counts.set(parts[2], { add: a, del: d })
	}
	const files = []
	for (const line of ns.split("\n")) {
		const tab = line.indexOf("\t")
		if (tab < 1) continue
		const status = line.slice(0, tab).trim()
		const path = line.slice(tab + 1).trim()
		const c = counts.get(path) || { add: 0, del: 0 }
		files.push({ status, path, add: c.add, del: c.del })
	}
	const commits = git(["log", "--format=%s%n%b", `${base}..${tip}`], cwd).trim().slice(0, 1200)
	const diffExcerpt = git(
		[
			"diff",
			"-U1",
			"--no-renames",
			range,
			"--",
			":(exclude)apps/mockups/",
			":(exclude)*.test.*",
			":(exclude)*.spec.*",
			":(exclude)*messages/*.json",
			":(exclude)*.lock",
			":(exclude)*.lockb",
		],
		cwd,
	).slice(0, 3000)
	return { commits, additions, deletions, files, diffExcerpt }
}

export async function callJev({ baseUrl, apiKey, model, state, questions, timeoutMs, fetchImpl = fetch }) {
	const t0 = performance.now()
	const res = await fetchImpl(new URL("/v1/systemone", baseUrl), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ model, state: JSON.stringify(state), questions }),
		signal: AbortSignal.timeout(timeoutMs),
	})
	const ms = Math.round(performance.now() - t0)
	if (!res.ok) {
		const txt = await res.text().catch(() => "")
		throw new Error(`HTTP ${res.status}${txt ? `: ${txt.slice(0, 120)}` : ""}`)
	}
	const data = await res.json()
	return { data, ms }
}

function auditLogPath(env) {
	return env.JEV_LOG_FILE !== undefined ? env.JEV_LOG_FILE : join(agentToolsHome(env), "var/jev-pr-gate.jsonl")
}

// Scores vary between calls, so the first answer for the same diff stands.
function firstReview(key, env) {
	const logPath = auditLogPath(env)
	if (!logPath || !existsSync(logPath)) return null
	const line = readFileSync(logPath, "utf8")
		.split("\n")
		.find((l) => l.includes(key))
	try {
		return line ? JSON.parse(line) : null
	} catch {
		return null
	}
}

function appendAuditLog(record, env = process.env) {
	const logPath = auditLogPath(env)
	if (!logPath) return
	try {
		mkdirSync(dirname(logPath), { recursive: true })
		appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`)
	} catch {}
}

export async function evaluatePo(payload, opts = {}) {
	const env = opts.env || process.env
	const apiKey = opts.apiKey !== undefined ? opts.apiKey : loadJevKey(env)
	const baseUrl = opts.baseUrl || env.JEV_BASE_URL || DEFAULT_BASE_URL
	const model = opts.model || env.JEV_MODEL || DEFAULT_MODEL
	const timeoutMs = opts.timeoutMs ?? Number(env.JEV_TIMEOUT_MS || 6000)
	const files = payload.files || []
	const additions = payload.additions ?? files.reduce((s, f) => s + Number(f.add || 0), 0)
	const deletions = payload.deletions ?? files.reduce((s, f) => s + Number(f.del || 0), 0)
	const state = {
		title: payload.title || "",
		body: cleanBody(payload.body, 1200) || undefined,
		lanes: (payload.lanes || []).filter((l) => String(l).startsWith("lane:")),
		additions,
		deletions,
		total_files: payload.total_files ?? files.length,
		files: files.slice(0, 40).map((f) => `${f.status} ${f.path} (+${f.add || 0}/-${f.del || 0})`),
		diff_excerpt: payload.diffExcerpt ? String(payload.diffExcerpt).slice(0, 2500) : undefined,
	}

	if (!apiKey) {
		const fb = fallbackNeedsPo(files)
		const result = { mode: "po", source: "fallback", hold: fb.hold, reason: `no-key:${fb.reason}` }
		appendAuditLog({ ...result, repo: payload.repo, pr: payload.pr, title: state.title }, env)
		return result
	}

	try {
		const { data, ms } = await callJev({
			baseUrl,
			apiKey,
			model,
			state,
			questions: PO_QUESTIONS,
			timeoutMs,
			fetchImpl: opts.fetchImpl,
		})
		const ui = data?.answers?.new_page_or_mock?.noul
		const dir = data?.answers?.product_direction?.noul
		if (typeof ui !== "number" || typeof dir !== "number") {
			throw new Error("invalid Jev response")
		}
		const decided = poDecision(payload.body)
		const hold = ui >= PO_UI_THRESHOLD || (dir >= PO_DIR_THRESHOLD && !decided)
		const result = {
			mode: "po",
			source: "jev",
			model: data.model || model,
			hold,
			ui: Number(ui.toFixed(3)),
			dir: Number(dir.toFixed(3)),
			...(decided ? { decided } : {}),
			ms,
			usage: data.usage ?? null,
		}
		appendAuditLog({ ...result, repo: payload.repo, pr: payload.pr, title: state.title }, env)
		return result
	} catch (err) {
		const fb = fallbackNeedsPo(files)
		const result = {
			mode: "po",
			source: "fallback",
			hold: fb.hold,
			reason: fb.reason,
			error: err instanceof Error ? err.message : String(err),
		}
		appendAuditLog({ ...result, repo: payload.repo, pr: payload.pr, title: state.title }, env)
		return result
	}
}

export async function evaluateReview(payload, opts = {}) {
	const env = opts.env || process.env
	const apiKey = opts.apiKey !== undefined ? opts.apiKey : loadJevKey(env)
	const baseUrl = opts.baseUrl || env.JEV_BASE_URL || DEFAULT_BASE_URL
	const model = opts.model || env.JEV_MODEL || DEFAULT_MODEL
	const timeoutMs = opts.timeoutMs ?? Number(env.JEV_REVIEW_TIMEOUT_MS || 3500)
	if (!apiKey) {
		return { mode: "review", source: "unavailable", needsReview: null, error: "no-key" }
	}
	const files = payload.files || []
	const state = {
		title: payload.title || (payload.commits || "").split("\n")[0] || "",
		commits: payload.commits || undefined,
		additions: payload.additions ?? files.reduce((s, f) => s + Number(f.add || 0), 0),
		deletions: payload.deletions ?? files.reduce((s, f) => s + Number(f.del || 0), 0),
		total_files: files.length,
		files: files.slice(0, 40).map((f) => `${f.status} ${f.path} (+${f.add || 0}/-${f.del || 0})`),
		diff_excerpt: payload.diffExcerpt ? String(payload.diffExcerpt).slice(0, 3000) : undefined,
	}

	const key = createHash("sha256").update(JSON.stringify([state, REVIEW_QUESTIONS, REVIEW_THRESHOLD])).digest("hex")
	const first = firstReview(key, env)
	if (first) return first

	try {
		const { data, ms } = await callJev({
			baseUrl,
			apiKey,
			model,
			state,
			questions: REVIEW_QUESTIONS,
			timeoutMs,
			fetchImpl: opts.fetchImpl,
		})
		const rev = data?.answers?.code_risk?.noul
		if (typeof rev !== "number") throw new Error("invalid Jev response")
		const needsReview = rev >= REVIEW_THRESHOLD
		const result = {
			mode: "review",
			source: "jev",
			model: data.model || model,
			needsReview,
			rev: Number(rev.toFixed(3)),
			ms,
			usage: data.usage ?? null,
		}
		appendAuditLog({ key, ...result, repo: payload.repo, title: state.title }, env)
		return result
	} catch (err) {
		const result = {
			mode: "review",
			source: "unavailable",
			needsReview: null,
			error: err instanceof Error ? err.message : String(err),
		}
		appendAuditLog({ ...result, repo: payload.repo, title: state.title }, env)
		return result
	}
}

export function parseDiffForPo(diffText) {
	const added = new Set()
	const excerptParts = []
	let excerptLen = 0
	let curPath = ""
	let skipFile = false
	for (const line of String(diffText || "").split("\n")) {
		if (line.startsWith("diff --git ")) {
			const m = line.match(/^diff --git a\/.+ b\/(.+)$/)
			curPath = m ? m[1] : ""
			skipFile =
				!curPath ||
				curPath.startsWith("apps/mockups/") ||
				/\.(test|spec)\./.test(curPath) ||
				/messages\/[^/]+\.json$/.test(curPath) ||
				/\.lockb?$/.test(curPath)
		} else if (line.startsWith("new file mode ") && curPath) {
			added.add(curPath)
		}
		if (!skipFile && excerptLen < 2500) {
			excerptParts.push(line)
			excerptLen += line.length + 1
		}
	}
	return { added, diffExcerpt: excerptParts.join("\n").slice(0, 2500) }
}

export function normalizeGhPrView(ghJson, diffText = "") {
	const labels = (ghJson.labels || []).map((l) => (typeof l === "string" ? l : l?.name || "")).filter(Boolean)
	const reviews = ghJson.reviews || []
	const baseRef = ghJson.baseRefName || ""
	if (labels.includes("needs-po")) return { skip: "already-needs-po" }
	if (reviews.some((r) => String(r?.state || "").toUpperCase() === "APPROVED")) return { skip: "already-approved" }
	if (baseRef && baseRef !== "main" && baseRef !== "master") return { skip: `non-default-base:${baseRef}` }
	const { added, diffExcerpt } = parseDiffForPo(diffText)
	const files = (ghJson.files || []).map((f) => {
		const path = f.path || f.filename || ""
		const add = Number(f.additions ?? f.add ?? 0)
		const del = Number(f.deletions ?? f.del ?? 0)
		const status = f.status
			? String(f.status).toUpperCase().startsWith("A")
				? "A"
				: "M"
			: added.has(path)
				? "A"
				: "M"
		return { status, path, add, del }
	})
	return {
		skip: null,
		payload: {
			pr: ghJson.number,
			title: ghJson.title || "",
			body: ghJson.body || "",
			lanes: labels,
			files,
			diffExcerpt,
		},
	}
}

function parseArgs(argv) {
	const out = {}
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === "--stdin" || a === "--gh-pr-stdin" || a === "--json") {
			out[a.slice(2)] = true
		} else if (a.startsWith("--") && i + 1 < argv.length) {
			out[a.slice(2)] = argv[++i]
		}
	}
	return out
}

async function main() {
	const args = parseArgs(process.argv.slice(2))
	const mode = args.mode
	if (mode !== "po" && mode !== "review") {
		console.error("usage: jev-pr-gate --mode <po|review> [--stdin | --gh-pr-stdin | --base <ref> --tip <ref>] [--title <t>] [--body <text>|--body-file <f>] [--diff-file <f>] [--json]")
		process.exit(1)
	}

	let payload
	if (args["gh-pr-stdin"]) {
		const ghJson = JSON.parse(readFileSync(0, "utf8"))
		const diffText = args["diff-file"] && existsSync(args["diff-file"]) ? readFileSync(args["diff-file"], "utf8") : ""
		const norm = normalizeGhPrView(ghJson, diffText)
		if (norm.skip) {
			if (args.json) console.log(JSON.stringify({ mode, skipped: norm.skip, hold: false }))
			process.exit(0)
		}
		payload = norm.payload
		if (args.repo) payload.repo = args.repo
	} else if (args.stdin) {
		const raw = readFileSync(0, "utf8")
		payload = JSON.parse(raw)
	} else {
		const base = args.base || "origin/main"
		const tip = args.tip || args.head || "HEAD"
		payload = readGitDiffPayload(base, tip)
		if (args.title) payload.title = args.title
		if (args.body) payload.body = args.body
		else if (args["body-file"] && existsSync(args["body-file"])) {
			payload.body = readFileSync(args["body-file"], "utf8")
		}
		if (args.repo) payload.repo = args.repo
	}

	if (mode === "po") {
		const res = await evaluatePo(payload)
		if (args.json) console.log(JSON.stringify(res))
		if (res.source === "jev") {
			console.error(`jev-pr-gate[po]: ${res.hold ? "hold" : "pass"} (ui=${res.ui.toFixed(2)} dir=${res.dir.toFixed(2)}, ${res.model}, ${res.ms}ms)`)
		} else {
			console.error(`jev-pr-gate[po]: ${res.hold ? "hold" : "pass"} (fallback: ${res.reason}${res.error ? `; ${res.error}` : ""})`)
		}
		process.exit(res.hold ? 10 : 0)
	} else {
		const res = await evaluateReview(payload)
		if (args.json) console.log(JSON.stringify(res))
		if (res.source !== "jev") {
			console.error(`jev-pr-gate[review]: fallback (${res.error || "unavailable"})`)
			process.exit(2)
		}
		console.error(`jev-pr-gate[review]: ${res.needsReview ? "review" : "skip"} (rev=${res.rev.toFixed(2)}, ${res.model}, ${res.ms}ms)`)
		process.exit(res.needsReview ? 10 : 0)
	}
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(`jev-pr-gate: ${err instanceof Error ? err.message : String(err)}`)
		process.exit(2)
	})
}
