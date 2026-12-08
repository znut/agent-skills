import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Several PM sessions redraw the same panes every minute; one machine-wide copy per input change serves them all.
const BUCKET_MS = 10 * 60 * 1000

export function paneCache(stateDir, name, inputs) {
	const stamp = inputs.map((file) => {
		try {
			const s = statSync(file)
			return `${s.mtimeMs}:${s.size}`
		} catch {
			return "-"
		}
	})
	const key = [...stamp, Math.floor(Date.now() / BUCKET_MS)].join("|")
	const file = join(stateDir, "pane-cache", `${name}.json`)
	try {
		const hit = JSON.parse(readFileSync(file, "utf8"))
		if (hit.key === key) return { hit: hit.output, save() {} }
	} catch {}
	return {
		hit: null,
		save(output) {
			mkdirSync(join(stateDir, "pane-cache"), { recursive: true })
			const tmp = `${file}.${process.pid}`
			writeFileSync(tmp, JSON.stringify({ key, output }))
			renameSync(tmp, file)
		},
	}
}
