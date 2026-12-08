import { FIELDS, IMPORTED, PlanError, SCHEMA, checkAfter, clean, diffImport } from "./core.mjs"

const COLUMNS = ["id", ...FIELDS, "source", "updated_ms"]

const toRow = (t) => (t ? { ...t, after_ids: JSON.parse(t.after_ids) } : null)
const toDb = (key, value) => (key === "after_ids" ? JSON.stringify(value ?? []) : (value ?? null))

export class PlanStore {
	constructor(sql, now = () => Date.now()) {
		this.sql = sql
		this.now = now
	}

	init() {
		return this.sql.exec(SCHEMA)
	}

	async list({ lane, status } = {}) {
		const filters = Object.entries({ lane, status }).filter(([, v]) => v)
		const where = filters.map(([k]) => `${k} = ?`)
		const params = filters.map(([, v]) => v)
		const rows = await this.sql.all(`SELECT * FROM tickets${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`, params)
		return rows.map(toRow)
	}

	async get(id) {
		return toRow((await this.sql.all("SELECT * FROM tickets WHERE id = ?", [id]))[0])
	}

	async create(fields) {
		const ticket = clean(fields, { creating: true })
		if (ticket.after_ids?.length) checkAfter(await this.list(), -1, ticket.after_ids)
		const keys = Object.keys(ticket)
		const rows = await this.sql.all(
			`INSERT INTO tickets (id, ${keys.join(", ")}, source, updated_ms) VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM tickets), ${keys.map(() => "?").join(", ")}, 'plan', ?) RETURNING *`,
			[...keys.map((k) => toDb(k, ticket[k])), this.now()],
		)
		return toRow(rows[0])
	}

	async update(id, patch) {
		const changes = clean(patch)
		const old = await this.get(id)
		if (!old) throw new PlanError(`T-${id} does not exist`, 404)
		if (changes.after_ids) checkAfter(await this.list(), id, changes.after_ids, old.after_ids)
		const keys = Object.keys(changes)
		if (!keys.length) return this.get(id)
		const rows = await this.sql.all(`UPDATE tickets SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_ms = ? WHERE id = ? RETURNING *`, [
			...keys.map((k) => toDb(k, changes[k])),
			this.now(),
			id,
		])
		return toRow(rows[0])
	}

	async importTickets(incoming, source) {
		if (!source || source === "plan") throw new PlanError("import needs a source other than plan")
		const rows = incoming.map(({ id, ...rest }) => {
			if (!Number.isInteger(id) || id <= 0) throw new PlanError(`import row id must be a ticket id: ${id}`)
			const extra = Object.keys(rest).find((k) => !IMPORTED.includes(k))
			if (extra) throw new PlanError(`import row T-${id} has a field the import does not own: ${extra}`)
			return { id, ...Object.fromEntries(IMPORTED.map((k) => [k, null])), status: "backlog", after_ids: [], ...clean(rest, { creating: true }) }
		})
		const ids = rows.map((r) => r.id)
		const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
		if (dupes.length) throw new PlanError(`import rows repeat T-${dupes.join(", T-")}`)
		const existing = await this.list()
		const foreign = new Set(existing.filter((t) => t.source !== source).map((t) => t.id))
		for (const row of rows) row.after_ids = row.after_ids.filter((a) => !foreign.has(a))
		const plan = diffImport(existing, rows, source)
		if (plan.taken.length) throw new PlanError(`import stopped, nothing written: plan tickets already hold T-${plan.taken.join(", T-")}`, 409)
		const now = this.now()
		const stmts = []
		for (const row of plan.insert) {
			const values = COLUMNS.map((k) => (k === "source" ? source : k === "updated_ms" ? now : toDb(k, row[k])))
			stmts.push([`INSERT INTO tickets (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`, values])
		}
		for (const row of plan.update) {
			const keys = Object.keys(row).filter((k) => k !== "id")
			stmts.push([`UPDATE tickets SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_ms = ? WHERE id = ? AND source = ?`, [...keys.map((k) => toDb(k, row[k])), now, row.id, source]])
		}
		for (const id of plan.close) stmts.push(["UPDATE tickets SET status = 'closed', updated_ms = ? WHERE id = ? AND source = ?", [now, id, source]])
		await this.sql.batch(stmts)
		return { inserted: plan.insert.length, updated: plan.update.length, closed: plan.close.length, unchanged: plan.unchanged }
	}
}
