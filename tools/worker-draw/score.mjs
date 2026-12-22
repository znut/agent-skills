import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { DB_FILE, importIfMissing } from "./run-db.mjs"

const HOUR_MS = 3600 * 1000
const PENDING_MS = 4 * HOUR_MS
const MTOK = 1e6
export const WALL_CAP_S = { s: 30 * 60, m: 60 * 60, l: 120 * 60, xl: 180 * 60 }
const PENALTY = { localBlock: 0.35, p0: 0.5, p1: 0.35, p2: 0.15, rework: 0.5 }
const FAILED_RETURNS = new Set(["bounce", "stop"])

export const cellOf = (r) => `${r.provider}:${r.model}@${r.effort}`

export const readRows = (stateDir, sinceMs = 0) => {
	const path = join(stateDir, DB_FILE)
	try {
		importIfMissing(stateDir)
	} catch (e) {
		console.error(`worker-draw: could not build ${DB_FILE} from the logs (${e.message})`)
	}
	if (!existsSync(path)) return { runs: [], events: [] }
	const read = (opts) => {
		const db = opts ? new Database(path, opts) : new Database(path)
		try {
			db.exec("PRAGMA busy_timeout = 5000")
			if (!opts) db.exec("PRAGMA query_only = ON")
			if (sinceMs > 0) {
				return {
					runs: db.query("SELECT * FROM runs WHERE ts_ms >= ? ORDER BY ts_ms, id").all(sinceMs),
					events: db.query("SELECT * FROM branch_events WHERE ts_ms >= ? ORDER BY ts_ms, id").all(sinceMs),
				}
			}
			return {
				runs: db.query("SELECT * FROM runs ORDER BY ts_ms, id").all(),
				events: db.query("SELECT * FROM branch_events ORDER BY ts_ms, id").all(),
			}
		} finally {
			db.close()
		}
	}
	try {
		return read({ readonly: true })
	} catch {
		return read()
	}
}

export const rowCost = (row, price) => {
	if (typeof row.cost_usd === "number") return row.cost_usd
	if (!price || row.tokens_in == null || row.tokens_out == null) return null
	const cached = row.tokens_cached ?? 0
	const written = row.tokens_cache_w ?? 0
	const parts = [
		[row.tokens_in - cached - written, price.in],
		[cached, price.cached_in],
		[written, price.cache_write ?? price.in],
		[row.tokens_out, price.out],
	]
	if (parts.some(([n, p]) => n > 0 && p == null)) return null
	return parts.reduce((total, [n, p]) => total + n * (p ?? 0), 0) / MTOK
}

const costOf = (runs, registry) => {
	const costs = runs.map((r) => rowCost(r, registry[r.provider]?.find((m) => m.id === r.model)?.usd_per_mtok))
	return costs.every((c) => c != null) ? costs.reduce((a, c) => a + c, 0) : null
}

const severityCount = (findings, level) =>
	findings.filter((e) => String(e.severity ?? "").toUpperCase() === level).length

const wallOf = (runs) => {
	const lastTs = new Map()
	let total = 0
	for (const r of runs) {
		const raw = Number.isFinite(r.wall_s) && r.wall_s > 0 ? r.wall_s : 0
		let add = raw
		if (r.run_id && Number.isFinite(r.ts_ms)) {
			const prev = lastTs.get(r.run_id)
			if (prev != null && r.ts_ms > prev) {
				add = Math.min(raw, Math.round((r.ts_ms - prev) / 1000))
			}
			lastTs.set(r.run_id, r.ts_ms)
		}
		total += add
	}
	return total
}

export const branchScore = (runs, events, now) => {
	const workers = runs.filter((r) => r.role === "worker")
	const real = workers.filter((r) => r.status !== "provider_fault")
	const first = real[0]
	const kinds = Map.groupBy(events, (e) => e.kind)
	const review = kinds.get("review")?.at(-1)
	const merged = kinds.has("pr_merged")
	const returns = kinds.get("tl_return") ?? []
	const reworks = kinds.get("po_rework")?.length ?? 0
	const findings = kinds.get("codex_finding") ?? []
	const endMs = Math.max(runs.at(-1)?.ts_ms ?? 0, events.at(-1)?.ts_ms ?? 0)
	const wall = wallOf(real)
	const verdict = (y, reason) => ({ y, reason, first, endMs, wall })
	if (!first) return verdict(null, workers.length ? "provider_fault" : "no worker")
	if (workers.some((r) => r.handoff_reason === "quota")) return verdict(null, "quota")
	if (workers.at(-1).status === "provider_fault") return verdict(null, "provider_fault")
	if (workers.some((r) => r.question) || returns.some((e) => e.reason === "question")) return verdict(null, "question")
	const last = real.at(-1)
	const status = last.status
	const committed = Boolean(last.end_rev && last.start_rev && last.end_rev !== last.start_rev)
	const settled = review || merged || returns.length || reworks
	if (
		!settled &&
		(status == null || status === "running" || status === "finished" || (status === "stopped" && committed)) &&
		now - endMs < PENDING_MS
	)
		return verdict(null, "pending")
	if (!review && !merged) return verdict(0, "unshipped")
	if (!real.every((r) => cellOf(r) === cellOf(first))) return verdict(0, "handoff")
	const failed = returns.findLast((e) => FAILED_RETURNS.has(e.reason))
	if (failed) return verdict(0, failed.reason)
	const blocks = review?.blocks ?? 0
	if (blocks >= 2) return verdict(0, "blocks")
	if (first.task_size && wall > WALL_CAP_S[first.task_size]) return verdict(0, "wall")
	const y =
		1 -
		PENALTY.localBlock * (blocks === 1 ? 1 : 0) -
		PENALTY.p0 * severityCount(findings, "P0") -
		PENALTY.p1 * severityCount(findings, "P1") -
		PENALTY.p2 * severityCount(findings, "P2") -
		PENALTY.rework * (reworks > 0 ? 1 : 0)
	return verdict(Math.min(1, Math.max(0, y)), y === 1 ? "pass" : "penalized")
}

const outcomeOf = (branch, repo, rows, branchEvents, registry, now) => {
	const outcome = branchScore(rows, branchEvents, now)
	const workers = rows.filter((r) => r.role === "worker" && r.status !== "provider_fault")
	return {
		...outcome,
		branch,
		repo,
		runs: rows,
		events: branchEvents,
		cell: outcome.first ? cellOf(outcome.first) : null,
		taskClass: outcome.first?.task_class ?? rows.find((r) => r.task_class)?.task_class ?? null,
		taskSize: outcome.first?.task_size ?? null,
		workerCost: costOf(workers, registry),
		reviewerCost: costOf(
			rows.filter((r) => r.role === "reviewer"),
			registry,
		),
	}
}

export const branchOutcomes = ({ runs, events }, registry, now) => {
	const scored = (r) => !r.unscored && r.branch
	const eventsOf = Map.groupBy(events.filter(scored), (e) => e.branch)
	return [...Map.groupBy(runs.filter(scored), (r) => r.branch)].flatMap(([branch, branchRuns]) => {
		const branchEvents = eventsOf.get(branch) ?? []
		const repos = [...new Set([...branchRuns, ...branchEvents].map((r) => r.repo).filter(Boolean))]
		const repoOf = (r) => r.repo || (repos.length === 1 ? repos[0] : "")
		const eventsByRepo = Map.groupBy(branchEvents, repoOf)
		return [...Map.groupBy(branchRuns, repoOf)].map(([repo, rows]) =>
			outcomeOf(branch, repo, rows, eventsByRepo.get(repo) ?? [], registry, now),
		)
	})
}
