export const STATUSES = ["backlog", "ready", "active", "pr_open", "done", "closed"]
export const FINISHED = new Set(["done", "closed"])
export const FIELDS = ["lane", "title", "status", "task_class", "task_size", "priority", "body", "after_ids", "pr_number", "pr_url", "feature_id"]
export const IMPORTED = ["lane", "title", "status", "body", "after_ids", "pr_number", "pr_url"]

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  id          INTEGER PRIMARY KEY,
  lane        TEXT,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog','ready','active','pr_open','done','closed')),
  task_class  TEXT,
  task_size   TEXT,
  priority    INTEGER,
  body        TEXT,
  after_ids   TEXT NOT NULL DEFAULT '[]',
  pr_number   INTEGER,
  pr_url      TEXT,
  feature_id  TEXT,
  source      TEXT NOT NULL DEFAULT 'plan',
  updated_ms  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_lane_status ON tickets(lane, status);
CREATE TABLE IF NOT EXISTS decisions (
  id          TEXT PRIMARY KEY,
  area        TEXT,
  topic       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled','deferred')),
  decision    TEXT,
  prd_ref     TEXT,
  updated_ms  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS features (
  id             TEXT PRIMARY KEY,
  area           TEXT,
  name           TEXT NOT NULL,
  ref_state      TEXT,
  current_state  TEXT,
  status         TEXT NOT NULL DEFAULT 'gap' CHECK (status IN ('gap','in_progress','done','deferred')),
  decision_id    TEXT,
  updated_ms     INTEGER NOT NULL
);
`

export class PlanError extends Error {
	constructor(message, status = 400) {
		super(message)
		this.status = status
	}
}

const isId = (v) => Number.isInteger(v) && v > 0

export function clean(patch, { creating = false } = {}) {
	const out = {}
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue
		if (!FIELDS.includes(key)) throw new PlanError(`unknown field: ${key}`)
		if (key === "after_ids") {
			if (!Array.isArray(value) || !value.every(isId)) throw new PlanError("after_ids must be a list of ticket ids")
			out.after_ids = [...new Set(value)].sort((a, b) => a - b)
		} else if (key === "priority" || key === "pr_number") {
			if (value !== null && !Number.isInteger(value)) throw new PlanError(`${key} must be an integer`)
			out[key] = value
		} else if (key === "status") {
			if (!STATUSES.includes(value)) throw new PlanError(`status must be one of ${STATUSES.join(", ")}`)
			out.status = value
		} else if (key === "title") {
			if (typeof value !== "string" || !value.trim()) throw new PlanError("title must be a non-empty string")
			out.title = value.trim()
		} else {
			if (value !== null && typeof value !== "string") throw new PlanError(`${key} must be a string`)
			out[key] = value === "" ? null : value
		}
	}
	if (creating && !out.title) throw new PlanError("title is required")
	return out
}

export function checkAfter(tickets, id, afterIds, kept = []) {
	const byId = new Map(tickets.map((t) => [t.id, t]))
	for (const a of afterIds) {
		if (a === id) throw new PlanError(`T-${id} cannot wait on itself`)
		if (!byId.has(a) && !kept.includes(a)) throw new PlanError(`T-${a} does not exist`, 404)
	}
	const seen = new Set()
	const stack = [...afterIds]
	while (stack.length) {
		const next = stack.pop()
		if (next === id) throw new PlanError(`T-${id} would wait on itself through T-${afterIds.join(", T-")}`)
		if (seen.has(next)) continue
		seen.add(next)
		stack.push(...(byId.get(next)?.after_ids ?? []))
	}
}

export function waitingOn(ticket, byId) {
	return ticket.after_ids.filter((a) => byId.has(a) && !FINISHED.has(byId.get(a).status))
}

export function nextReady(tickets, lane) {
	const byId = new Map(tickets.map((t) => [t.id, t]))
	return tickets
		.filter((t) => t.status === "ready" && (!lane || t.lane === lane) && waitingOn(t, byId).length === 0)
		.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity) || a.id - b.id)
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

export function diffImport(existing, incoming, source) {
	const byId = new Map(existing.map((t) => [t.id, t]))
	const seen = new Set()
	const result = { insert: [], update: [], close: [], taken: [], unchanged: 0 }
	for (const row of incoming) {
		seen.add(row.id)
		const old = byId.get(row.id)
		if (!old) result.insert.push(row)
		else if (old.source !== source) result.taken.push(row.id)
		else if (IMPORTED.some((f) => !same(old[f], row[f]))) result.update.push(row)
		else result.unchanged++
	}
	for (const t of existing) if (t.source === source && !seen.has(t.id) && t.status !== "closed") result.close.push(t.id)
	return result
}
