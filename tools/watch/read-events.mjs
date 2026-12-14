import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeAtomic } from "../lib/fs-util.mjs"

export const rolePattern = /^pm-[a-z0-9]+-[a-z0-9]+$/

export function acknowledge(state, role, position) {
	if (!rolePattern.test(role) || !/^\d+:\d+$/.test(position)) throw new Error("Invalid role or position")
	const [ino, offset] = position.split(":").map(Number)
	const file = statSync(join(state, "events", role))
	if (ino !== file.ino || offset > file.size) throw new Error("Role stream changed before acknowledgement")
	writeAtomic(join(state, "event-cursors", role), JSON.stringify({ ino, offset }))
}

// Only acknowledge complete lines, and only after the harness accepts the batch.
export function readEvents(state, role) {
	if (!rolePattern.test(role)) throw new Error("Invalid PM role")
	const cursor = join(state, "event-cursors", role)
	let fd
	try {
		fd = openSync(join(state, "events", role), "r")
	} catch (error) {
		if (error.code === "ENOENT") return
		throw error
	}
	try {
		const { ino, size } = fstatSync(fd)
		let start = 0
		try {
			const saved = JSON.parse(readFileSync(cursor, "utf8"))
			if (saved.ino === ino && saved.offset <= size) start = saved.offset
		} catch (error) {
			if (error.code !== "ENOENT") throw error
		}
		if (start === size) return
		const bytes = Buffer.alloc(size - start)
		const count = readSync(fd, bytes, 0, bytes.length, start)
		const end = bytes.subarray(0, count).lastIndexOf(10) + 1
		if (!end) return
		const position = `${ino}:${start + end}`
		return {
			text: bytes.toString("utf8", 0, end),
			position,
			ack: () => acknowledge(state, role, position),
		}
	} finally {
		closeSync(fd)
	}
}
