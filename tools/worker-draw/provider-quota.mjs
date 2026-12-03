import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { stateDirFor } from "./bandit.mjs"

const MAX_AGE = 6 * 60 * 60

const validWindow = (window) =>
	window &&
	typeof window.used === "number" &&
	Number.isFinite(window.used) &&
	window.used >= 0 &&
	window.used <= 100 &&
	Number.isFinite(window.reset) &&
	window.reset > 0

const validSnapshot = (snapshot) => validWindow(snapshot?.week) && (!snapshot.five || validWindow(snapshot.five))

const fromClaude = (file) => {
	try {
		const data = JSON.parse(readFileSync(file, "utf8"))
		const age = Date.now() / 1000 - data.at
		if (!Number.isFinite(age) || age < 0 || age > MAX_AGE) return null
		const result = {
			at: data.at,
			five: { used: data.five_hour?.used_percentage, reset: data.five_hour?.resets_at },
			week: { used: data.seven_day?.used_percentage, reset: data.seven_day?.resets_at },
		}
		return validWindow(result.five) && validWindow(result.week) ? result : null
	} catch {
		return null
	}
}

const latestRateLimits = (file) => {
	try {
		const lines = readFileSync(file, "utf8").trimEnd().split("\n")
		for (let i = lines.length - 1; i >= 0; i--) {
			try {
				const row = JSON.parse(lines[i])
				const rateLimits = row.rate_limits ?? row.payload?.rate_limits
				if (rateLimits && typeof rateLimits === "object") {
					const timestamp = Date.parse(row.timestamp ?? row.payload?.timestamp)
					const age = (Date.now() - (Number.isFinite(timestamp) ? timestamp : statSync(file).mtimeMs)) / 1000
					if (age < 0 || age > MAX_AGE) return null
					const windows = [rateLimits.primary, rateLimits.secondary].filter(Boolean)
					const week = windows.find((w) => Number(w.window_minutes) >= 10080)
					const five = windows.find((w) => Number(w.window_minutes) === 300)
					const result = {
						at: Number.isFinite(timestamp) ? timestamp / 1000 : undefined,
						five: five ? { used: five.used_percent, reset: five.resets_at } : null,
						week: { used: week?.used_percent, reset: week?.resets_at },
					}
					return validSnapshot(result) ? result : null
				}
			} catch {}
		}
	} catch {
		return null
	}
	return null
}

const recentRollouts = (root) => {
	const cutoff = new Date(Date.now() - (MAX_AGE + 24 * 60 * 60) * 1000).toISOString().slice(0, 10)
	const directories = (path) => {
		try {
			return readdirSync(path, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort()
		} catch {
			return []
		}
	}
	const files = []
	for (const year of directories(root))
		for (const month of directories(join(root, year)))
			for (const day of directories(join(root, year, month))) {
				if (`${year}-${month}-${day}` < cutoff) continue
				const dir = join(root, year, month, day)
				try {
					for (const entry of readdirSync(dir, { withFileTypes: true })) {
						if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue
						const path = join(dir, entry.name)
						try {
							files.push({ path, mtime: statSync(path).mtimeMs })
						} catch {}
					}
				} catch {}
			}
	return files.sort((a, b) => b.mtime - a.mtime).map((file) => file.path)
}

const fromOpenAI = (root) => {
	for (const file of recentRollouts(root)) {
		const snapshot = latestRateLimits(file)
		if (snapshot) return snapshot
	}
	return null
}

const AGY_CACHE_AGE = 5 * 60
const AGY_GROUPS = {
	gemini: "Gemini Models",
	claude: "Claude and GPT models",
}

const validAgyWindow = (window) => (window?.reset === null ? validWindow({ ...window, reset: 1 }) : validWindow(window))

const validGroup = (group) => validAgyWindow(group?.five) && validAgyWindow(group?.week)

const validAgySnapshot = (snapshot) =>
	Boolean(
		snapshot?.groups &&
			typeof snapshot.groups === "object" &&
			Object.keys(snapshot.groups).length > 0 &&
			Object.values(snapshot.groups).every(validGroup),
	)

const fromAgyUsage = (envelope) => {
	const rawGroups = envelope?.command?.data?.groups
	if (!Array.isArray(rawGroups)) return null
	const groups = {}
	for (const [key, label] of Object.entries(AGY_GROUPS)) {
		const group = rawGroups.find((g) => g.name === label)
		const window = (name) => {
			const bucket = group?.buckets?.find((b) => b.window === name)
			if (typeof bucket?.remaining_fraction !== "number") return null
			const result = {
				used: 100 * (1 - bucket.remaining_fraction),
				reset: bucket.reset_time ? Math.floor(Date.parse(bucket.reset_time) / 1000) : null,
			}
			return validAgyWindow(result) ? result : null
		}
		const parsed = { five: window("5h"), week: window("weekly") }
		if (validGroup(parsed)) groups[key] = parsed
	}
	if (Object.keys(groups).length === 0) return null
	return { groups }
}

const afterQuotaStops = (snapshot, at, state) => {
	const groups = {}
	for (const [key, group] of Object.entries(snapshot.groups)) {
		let stopped = 0
		try {
			stopped = Number(readFileSync(join(state, "providers", `agy-${key}-unavailable.stamp.stopped`), "utf8"))
		} catch {}
		if (stopped < at) groups[key] = group
	}
	return { groups, at }
}

const fromAgy = (env) => {
	let state = env.AGENT_STATE_DIR || env.EZOPD_STATE_DIR
	if (!state) {
		try {
			state = stateDirFor(fileURLToPath(new URL("../..", import.meta.url)))
		} catch {}
	}
	const file = env.EZOPD_QUOTA_AGY_FILE ?? (state && join(state, "providers/agy-quota.json"))
	const at = Math.floor(Date.now() / 1000)
	try {
		const cached = JSON.parse(readFileSync(file ?? "", "utf8"))
		const age = Date.now() / 1000 - cached.at
		if (age >= 0 && age <= AGY_CACHE_AGE) {
			if (validAgySnapshot(cached)) return afterQuotaStops(cached, cached.at, state ?? "")
			if (validGroup(cached)) {
				return afterQuotaStops({ groups: { gemini: { five: cached.five, week: cached.week } } }, cached.at, state ?? "")
			}
		}
	} catch {}
	const run = spawnSync("agy", ["-p", "/usage", "--output-format", "json"], {
		cwd: env.TMPDIR ?? "/tmp",
		encoding: "utf8",
		input: "",
		timeout: 30_000,
		env: Object.fromEntries(Object.entries(env).filter(([k]) => k !== "GEMINI_API_KEY" && k !== "GOOGLE_API_KEY")),
	})
	if (run.status !== 0) return null
	try {
		const snapshot = fromAgyUsage(JSON.parse(run.stdout))
		if (!snapshot) return null
		if (file) {
			mkdirSync(dirname(file), { recursive: true })
			writeFileSync(file, JSON.stringify({ ...snapshot, at }))
		}
		return afterQuotaStops(snapshot, at, state ?? "")
	} catch {
		return null
	}
}

export const quotaSnapshot = (provider, env = process.env) => {
	if (provider === "native") {
		const file = env.EZOPD_QUOTA_CLAUDE_FILE ?? join(env.AGENT_STATE_DIR || env.EZOPD_STATE_DIR || "", "providers/claude-quota.json")
		return fromClaude(file)
	}
	if (provider === "gpt") return fromOpenAI(env.EZOPD_QUOTA_CODEX_DIR ?? join(env.HOME ?? "", ".codex/sessions"))
	if (provider === "agy") return fromAgy(env)
	return null
}

export const agyLine = (snapshot) => {
	const part = (label, w) =>
		`${label} ${Number((100 - w.used).toFixed(1))}% left${w.reset ? `, resets ${new Date(w.reset * 1000).toISOString().slice(5, 16).replace("T", " ")}Z` : ""}`
	const groups = snapshot.groups
	const parts = Object.entries(groups).map(([name, g]) => `${name} ${part("5h", g.five)} | ${part("wk", g.week)}`)
	return `agy ${parts.join(" ; ")}`
}

if (import.meta.main) {
	const [provider, flag] = process.argv.slice(2)
	const snapshot = quotaSnapshot(provider)
	if (!snapshot) process.exit(1)
	console.log(flag === "--line" && provider === "agy" ? agyLine(snapshot) : JSON.stringify(snapshot))
}
