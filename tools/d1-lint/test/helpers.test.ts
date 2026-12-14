import { describe, expect, it } from "bun:test"
import { chunkForD1, D1_MAX_BOUND_PARAMS, D1_MAX_LIKE_BYTES, likeContainsPattern } from "../src/helpers.mjs"

describe("d1-lint helpers", () => {
	it("chunks arrays under the D1 100-param cap with optional reserve", () => {
		const ids = Array.from({ length: 205 }, (_, i) => i)
		const chunks = [...chunkForD1(ids)]
		expect(chunks.map((c) => c.length)).toEqual([100, 100, 5])
		expect(D1_MAX_BOUND_PARAMS).toBe(100)

		const reserved = [...chunkForD1(ids, 100, 5)]
		expect(reserved.map((c) => c.length)).toEqual([95, 95, 15])
	})

	it("bounds LIKE patterns within 50 UTF-8 bytes including multi-byte Thai and escapes wildcards", () => {
		expect(D1_MAX_LIKE_BYTES).toBe(50)
		expect(likeContainsPattern("50%_\\x")).toBe("%50\\%\\_\\\\x%")

		const longThai = "ก".repeat(30) // 90 UTF-8 bytes
		const pattern = likeContainsPattern(longThai)
		const bytes = new TextEncoder().encode(pattern).length
		expect(bytes).toBeLessThanOrEqual(50)
		expect(pattern.startsWith("%")).toBe(true)
		expect(pattern.endsWith("%")).toBe(true)
		// Never splits a UTF-8 codepoint (no U+FFFD replacement char)
		expect(pattern.includes("\uFFFD")).toBe(false)
	})
})
