import { PlanError } from "./core.mjs"

export class HttpStore {
	constructor(base, token, fetcher = fetch) {
		this.base = base.replace(/\/$/, "")
		this.token = token
		this.fetcher = fetcher
	}

	async call(method, path, body) {
		let res
		try {
			res = await this.fetcher(`${this.base}${path}`, {
				method,
				headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
				body: body ? JSON.stringify(body) : undefined,
			})
		} catch (error) {
			throw new PlanError(`${method} ${this.base}${path}: ${error.message}`, 503)
		}
		const text = await res.text()
		let data
		try {
			data = JSON.parse(text)
		} catch {
			throw new PlanError(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`, res.status)
		}
		if (!res.ok) throw new PlanError(data.error ?? `${method} ${path}: ${res.status}`, res.status)
		return data
	}

	async init() {}

	list({ lane, status } = {}) {
		const q = new URLSearchParams(Object.entries({ lane, status }).filter(([, v]) => v))
		return this.call("GET", `/api/tickets${q.size ? `?${q}` : ""}`)
	}

	async get(id) {
		try {
			return await this.call("GET", `/api/tickets/${id}`)
		} catch (error) {
			if (error.status === 404) return null
			throw error
		}
	}

	create(fields) {
		return this.call("POST", "/api/tickets", fields)
	}

	update(id, patch) {
		return this.call("PATCH", `/api/tickets/${id}`, patch)
	}

	importTickets(tickets, source) {
		return this.call("POST", "/api/import", { source, tickets })
	}
}
