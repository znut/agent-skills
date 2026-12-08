import { PlanError, STATUSES, nextReady, waitingOn } from "./core.mjs"

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//.test(u) ? u : null)

const CSS = `body{font:13px/1.4 system-ui,sans-serif;margin:16px;color:#1b2733}a{color:#0b6bcb;text-decoration:none}
nav a{margin-right:10px}nav a.on{font-weight:600;color:#1b2733}
.board{display:grid;grid-template-columns:repeat(${STATUSES.length},minmax(160px,1fr));gap:8px;margin-top:12px}
.col h2{font-size:12px;text-transform:uppercase;color:#5b6b7a;margin:0 0 6px}
.card{border:1px solid #d5dde5;border-radius:4px;padding:6px;margin-bottom:6px;background:#fff}
.meta{color:#5b6b7a;font-size:11px}.wait{color:#b25e00}
pre{white-space:pre-wrap;background:#f5f7f9;padding:8px;border-radius:4px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px}dt{color:#5b6b7a}`

function page(title, body, status = 200) {
	return new Response(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
			"cache-control": "no-store",
		},
	})
}

function boardPage(tickets, lane) {
	const byId = new Map(tickets.map((t) => [t.id, t]))
	const lanes = [...new Set(tickets.map((t) => t.lane).filter(Boolean))].sort()
	const nav = [`<a href="/"${lane ? "" : ' class="on"'}>all</a>`, ...lanes.map((l) => `<a href="/?lane=${encodeURIComponent(l)}"${l === lane ? ' class="on"' : ""}>${esc(l)}</a>`)]
	const shown = tickets.filter((t) => !lane || t.lane === lane)
	const cols = STATUSES.map((status) => {
		const cards = shown
			.filter((t) => t.status === status)
			.map((t) => {
				const wait = waitingOn(t, byId)
				const meta = [t.lane, t.pr_number ? `PR #${t.pr_number}` : null].filter(Boolean).map(esc).join(" · ")
				return `<div class="card"><a href="/t/${t.id}">T-${t.id}</a> ${esc(t.title)}<div class="meta">${meta}${wait.length ? ` <span class="wait">waits on ${wait.map((w) => `T-${w}`).join(", ")}</span>` : ""}</div></div>`
			})
		return `<div class="col"><h2>${status} (${cards.length})</h2>${cards.join("")}</div>`
	})
	return page(lane ? `plan · ${lane}` : "plan", `<nav>${nav.join("")}</nav><div class="board">${cols.join("")}</div>`)
}

function ticketPage(t, tickets) {
	const byId = new Map(tickets.map((x) => [x.id, x]))
	const after = t.after_ids.map((a) => `<a href="/t/${a}">T-${a}</a>${byId.has(a) ? ` (${esc(byId.get(a).status)})` : ""}`).join(", ") || "none"
	const pr = safeUrl(t.pr_url) ? `<a href="${esc(t.pr_url)}">#${esc(t.pr_number ?? t.pr_url)}</a>` : esc(t.pr_number ?? "none")
	const rows = [
		["status", esc(t.status)],
		["lane", esc(t.lane ?? "none")],
		["class / size", `${esc(t.task_class ?? "-")} / ${esc(t.task_size ?? "-")}`],
		["priority", esc(t.priority ?? "-")],
		["after", after],
		["pr", pr],
		["source", esc(t.source)],
		["updated", esc(new Date(t.updated_ms).toISOString())],
	]
	return page(`T-${t.id} ${t.title}`, `<nav><a href="/">board</a></nav><h1>T-${t.id} ${esc(t.title)}</h1><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl><pre>${esc(t.body ?? "")}</pre>`)
}

const ticketId = (s) => (/^\d+$/.test(s) ? Number(s) : null)

async function route(request, store, scope) {
	const url = new URL(request.url)
	const path = url.pathname
	const method = request.method
	const lane = url.searchParams.get("lane") || undefined
	const write = () => {
		if (scope !== "write") throw new PlanError("read-only access", 403)
	}
	const body = async () => {
		try {
			return await request.json()
		} catch {
			throw new PlanError("body must be JSON")
		}
	}
	let m
	if (method === "GET" && path === "/") return boardPage(await store.list(), lane)
	if (method === "GET" && (m = path.match(/^\/t\/(\d+)$/))) {
		const t = await store.get(Number(m[1]))
		if (!t) throw new PlanError(`T-${m[1]} does not exist`, 404)
		return ticketPage(t, await store.list())
	}
	if (method === "GET" && path === "/api/tickets") return json(await store.list({ lane, status: url.searchParams.get("status") || undefined }))
	if (method === "GET" && path === "/api/next-ready") return json(nextReady(await store.list(), lane))
	if ((m = path.match(/^\/api\/tickets\/(T-)?(\w+)$/))) {
		const id = ticketId(m[2])
		if (!id) throw new PlanError("not found", 404)
		if (method === "GET") {
			const t = await store.get(id)
			if (!t) throw new PlanError(`T-${id} does not exist`, 404)
			return json(t)
		}
		if (method === "PATCH") {
			write()
			return json(await store.update(id, await body()))
		}
	}
	if (method === "POST" && path === "/api/tickets") {
		write()
		return json(await store.create(await body()), 201)
	}
	if (method === "POST" && path === "/api/import") {
		write()
		const { source, tickets } = await body()
		if (!Array.isArray(tickets)) throw new PlanError("tickets must be a list")
		return json(await store.importTickets(tickets, source))
	}
	throw new PlanError("not found", 404)
}

export async function handle(request, store, scope) {
	try {
		return await route(request, store, scope)
	} catch (error) {
		if (!(error instanceof PlanError)) throw error
		return new URL(request.url).pathname.startsWith("/api/") ? json({ error: error.message }, error.status) : page("plan", `<p>${esc(error.message)}</p>`, error.status)
	}
}
