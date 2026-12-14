export const D1_MAX_BOUND_PARAMS = 100
export const D1_MAX_LIKE_BYTES = 50

const encoder = new TextEncoder()

export function* chunkForD1(items, maxBinds = D1_MAX_BOUND_PARAMS, reserve = 0) {
	const size = Math.max(1, maxBinds - reserve)
	for (let i = 0; i < items.length; i += size) {
		yield items.slice(i, i + size)
	}
}

export function likeContainsPattern(term, maxBytes = D1_MAX_LIKE_BYTES) {
	const budget = Math.max(0, maxBytes - 2)
	const escaped = String(term).replace(/[\\%_]/g, "\\$&")
	if (encoder.encode(escaped).length <= budget) return `%${escaped}%`
	let out = ""
	let used = 0
	for (const ch of escaped) {
		const bytes = encoder.encode(ch).length
		if (used + bytes > budget) break
		out += ch
		used += bytes
	}
	if (out.endsWith("\\") && !out.endsWith("\\\\")) out = out.slice(0, -1)
	return `%${out}%`
}
