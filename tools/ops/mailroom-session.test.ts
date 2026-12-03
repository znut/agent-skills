import { expect, test } from "bun:test"
import { parsePage } from "./mailroom-session"

test("mailroom accepts existing IDs and rejects a noncanonical message ID", () => {
	const id = "01K7Y000000000000000000001"
	const message = { id, sender: "fixture", text: "Ready", createdAt: 1 }
	const page = { cursor: "log:1", hasMore: false, postRequestId: id.toLowerCase(), messages: [message] }
	expect(parsePage(page)).toMatchObject(page)
	expect(() => parsePage({ ...page, messages: [{ ...message, id: id.toLowerCase() }] }))
		.toThrow("Invalid mailroom response")
})
