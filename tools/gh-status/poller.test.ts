import { describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appendCiEvents, checkRollupState, type CiRun, ciTransitions, conflictTransition, parseFreeGb, PRUNE_AFTER_MS, pruneOld } from "./poller.ts"

describe("checkRollupState", () => {
	const cancelled = { state: "CANCELLED", count: 1 }
	const success = { state: "SUCCESS", count: 1 }
	const zeroFailures = { state: "FAILURE", count: 0 }

	it("recognizes a failed rollup whose only adverse conclusion is cancellation", () => {
		expect(checkRollupState({
			state: "FAILURE",
			contexts: { checkRunCountsByState: [cancelled, success, zeroFailures], statusContextCountsByState: [] },
		})).toBe("CANCELLED")
	})

	it("preserves check failures and status errors when another check was cancelled", () => {
		expect(checkRollupState({
			state: "FAILURE",
			contexts: { checkRunCountsByState: [cancelled, { state: "TIMED_OUT", count: 1 }], statusContextCountsByState: [] },
		})).toBe("FAILURE")
		expect(checkRollupState({
			state: "ERROR",
			contexts: { checkRunCountsByState: [cancelled], statusContextCountsByState: [{ state: "ERROR", count: 1 }] },
		})).toBe("ERROR")
	})
})

const DAY_MS = 24 * 60 * 60 * 1000
const OLD = new Date(Date.now() - PRUNE_AFTER_MS - DAY_MS).toISOString()
const RECENT = new Date(Date.now() - DAY_MS).toISOString()

function dirs() {
	const root = mkdtempSync(join(tmpdir(), "poller-prune-"))
	const statusDir = join(root, "status")
	const eventsDir = join(root, "events")
	mkdirSync(statusDir)
	mkdirSync(eventsDir)
	return { statusDir, eventsDir }
}

function pr(statusDir: string, eventsDir: string, n: number, snap: Record<string, unknown>) {
	writeFileSync(join(statusDir, `pr-${n}.json`), JSON.stringify({ number: n, ...snap }))
	writeFileSync(join(eventsDir, `pr-${n}.log`), "{}\n")
	writeFileSync(join(eventsDir, `pr-${n}.merged`), "x")
	writeFileSync(join(eventsDir, `pr-${n}.comments.json`), "[]")
}

describe("pruneOld", () => {
	it("removes every file of a PR merged or closed past the cutoff and outside the window", async () => {
		const { statusDir, eventsDir } = dirs()
		pr(statusDir, eventsDir, 1, { state: "MERGED", mergedAt: OLD, updatedAt: OLD })
		pr(statusDir, eventsDir, 2, { state: "CLOSED", mergedAt: null, updatedAt: OLD })
		pr(statusDir, eventsDir, 10, { state: "MERGED", mergedAt: RECENT, updatedAt: RECENT })
		await pruneOld(statusDir, eventsDir, new Set())
		for (const n of [1, 2]) {
			expect(existsSync(join(statusDir, `pr-${n}.json`))).toBe(false)
			for (const suffix of ["log", "merged", "comments.json"]) expect(existsSync(join(eventsDir, `pr-${n}.${suffix}`))).toBe(false)
		}
		// pr-1 must not take pr-10 with it
		expect(existsSync(join(statusDir, "pr-10.json"))).toBe(true)
		expect(existsSync(join(eventsDir, "pr-10.log"))).toBe(true)
	})

	it("keeps open PRs, PRs in the window, and unreadable snapshots", async () => {
		const { statusDir, eventsDir } = dirs()
		pr(statusDir, eventsDir, 3, { state: "OPEN", mergedAt: null, updatedAt: OLD })
		pr(statusDir, eventsDir, 4, { state: "MERGED", mergedAt: OLD, updatedAt: OLD })
		writeFileSync(join(statusDir, "pr-5.json"), "not json")
		writeFileSync(join(eventsDir, "pr-5.log"), "{}\n")
		writeFileSync(join(statusDir, "state.json"), "{}")
		await pruneOld(statusDir, eventsDir, new Set([4]))
		for (const n of [3, 4, 5]) expect(existsSync(join(statusDir, `pr-${n}.json`))).toBe(true)
		expect(existsSync(join(eventsDir, "pr-5.log"))).toBe(true)
		expect(existsSync(join(statusDir, "state.json"))).toBe(true)
	})

	it("removes issue files whose log has been idle past the cutoff", async () => {
		const { statusDir, eventsDir } = dirs()
		for (const n of [7, 8]) {
			writeFileSync(join(eventsDir, `issue-${n}.log`), "{}\n")
			writeFileSync(join(eventsDir, `issue-${n}.comments.json`), "[]")
		}
		const past = (Date.now() - PRUNE_AFTER_MS - DAY_MS) / 1000
		utimesSync(join(eventsDir, "issue-7.log"), past, past)
		await pruneOld(statusDir, eventsDir, new Set())
		expect(existsSync(join(eventsDir, "issue-7.log"))).toBe(false)
		expect(existsSync(join(eventsDir, "issue-7.comments.json"))).toBe(false)
		expect(existsSync(join(eventsDir, "issue-8.log"))).toBe(true)
		expect(existsSync(join(eventsDir, "issue-8.comments.json"))).toBe(true)
	})
})

describe("conflictTransition", () => {
	it("fires once when CONFLICTING follows MERGEABLE", () => {
		const first = conflictTransition("MERGEABLE", "CONFLICTING")
		expect(first).toEqual({ mergeable: "CONFLICTING", fire: true })
		expect(conflictTransition(first.mergeable, "CONFLICTING").fire).toBe(false)
	})

	it("UNKNOWN or any unrecognised value fires nothing and keeps the stored state", () => {
		expect(conflictTransition("CONFLICTING", "UNKNOWN")).toEqual({ mergeable: "CONFLICTING", fire: false })
		expect(conflictTransition("MERGEABLE", "UNKNOWN")).toEqual({ mergeable: "MERGEABLE", fire: false })
		// any other value is treated like UNKNOWN
		expect(conflictTransition("MERGEABLE", "SOMETHING_NEW" as "UNKNOWN")).toEqual({ mergeable: "MERGEABLE", fire: false })
	})
})

describe("ciTransitions", () => {
	const NOW = Date.parse("2026-10-15T12:00:00Z")
	const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
	const run = (id: number, status: string, createdMin: number, extra: Partial<CiRun> = {}): CiRun => ({ id, head_branch: "feat", name: "ci", status, conclusion: null, created_at: ago(createdMin), ...extra })
	const calm = () => ({ load: 1, freeGb: 8 })
	const types = (runs: CiRun[], fired: object | null = {}, strain: string | null = null, host = calm) => ciTransitions(runs, NOW, "main", fired === null ? undefined : fired, strain, host)

	it("fires each type once per run on its transition, not before", () => {
		const runs = [
			run(1, "completed", 30, { head_branch: "main", conclusion: "failure" }),
			run(2, "completed", 30, { conclusion: "failure" }), // non-default branch
			run(3, "queued", 6),
			run(4, "queued", 4),
			run(5, "in_progress", 11),
			run(6, "in_progress", 9),
		]
		const r = types(runs)
		expect(r.events.map((e) => [e.type, e.run])).toEqual([
			["main-red", 1],
			["ci-queued", 3],
			["ci-slow", 5],
		])
		expect(r.events[1]?.minutes).toBe(6)
		// restart: persisted state round-tripped through JSON
		expect(types(runs, JSON.parse(JSON.stringify(r.fired))).events).toEqual([])
	})

	it("first sight (no persisted state) seeds without emitting", () => {
		const runs = [run(1, "completed", 30, { head_branch: "main", conclusion: "failure" }), run(2, "queued", 20)]
		const r = types(runs, null)
		expect(r.events).toEqual([])
		expect(types(runs, r.fired).events).toEqual([])
	})

	it("a later green run of the same workflow suppresses main-red", () => {
		const runs = [run(1, "completed", 30, { head_branch: "main", conclusion: "failure" }), run(2, "completed", 10, { head_branch: "main", conclusion: "success" })]
		expect(types(runs).events).toEqual([])
	})

	it("main-green fires once when a red workflow's newest main run passes, carrying its SHA", () => {
		const red = run(1, "completed", 30, { head_branch: "main", conclusion: "failure", head_sha: "a".repeat(40) })
		const first = types([red])
		expect(first.events.map((e) => [e.type, e.sha])).toEqual([["main-red", "a".repeat(40)]])
		expect(first.red).toEqual(["ci"])
		const green = run(2, "completed", 10, { head_branch: "main", conclusion: "success", head_sha: "b".repeat(40) })
		const second = ciTransitions([red, green], NOW, "main", first.fired, null, calm, first.red)
		expect(second.events.map((e) => [e.type, e.run, e.sha])).toEqual([["main-green", 2, "b".repeat(40)]])
		expect(ciTransitions([red, green], NOW, "main", second.fired, null, calm, second.red).events).toEqual([])
		expect(ciTransitions([red, green], NOW, "main", first.fired, null, calm).events.map((e) => e.type)).toEqual(["main-green"])
	})

	it("keeps each main CI failure through helper runs and a release recovery", () => {
		const failures = ["3921f8dc4", "ae42b12be", "e56eeb716"].map((head_sha, i) =>
			run(i + 1, "completed", 10 - i, { name: "CI", head_branch: "main", head_sha, event: "push", conclusion: "failure" }))
		const helper = { ...failures[0]!, id: 4, name: "Auto-merge", event: "workflow_run", conclusion: "success", created_at: ago(2) }
		const release = { ...helper, id: 5, name: "Release Worker bundles", event: "workflow_dispatch" }
		const runs = [...failures, helper, { ...helper, id: 6, name: "CI" }, { ...failures[0]!, id: 7, name: "Other" }, release]
		const first = ciTransitions(runs, NOW, "main", {}, null, calm, ["Auto-merge", release.name])
		expect(first.events.map(e => [e.type, e.run])).toEqual([["main-green", 5], ["main-red", 3], ["main-red", 2], ["main-red", 1]])
		expect(first.red).toEqual(["CI"])
		expect(ciTransitions(runs, NOW, "main", first.fired, null, calm, first.red).events).toEqual([])
		const green = { ...helper, id: 8, name: "CI", event: "push" }
		expect(ciTransitions([green, ...runs], NOW, "main", first.fired, null, calm, first.red).events.map(e => e.type)).toEqual(["main-green"])
	})

	it("ci-slow counts from the job start, not the time in the queue", () => {
		expect(types([run(1, "in_progress", 30, { updated_at: ago(5) })]).events).toEqual([])
		expect(types([run(1, "in_progress", 30, { updated_at: ago(12) })]).events.map((e) => e.type)).toEqual(["ci-slow"])
	})

	it("no memory reading skips the memory check and never throws", () => {
		expect(parseFreeGb("")).toBe(Number.POSITIVE_INFINITY)
		expect(parseFreeGb("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages inactive: 1000.")).toBeCloseTo(0.032768)
		const none = () => ({ load: 1, freeGb: parseFreeGb("") })
		expect(types([run(1, "in_progress", 1)], {}, null, none).events).toEqual([])
	})

	it("drops fired ids that left the window", () => {
		const r = types([run(9, "queued", 1)], { "ci-queued": [1, 9] })
		expect(r.fired["ci-queued"]).toEqual([9])
	})

	it("host-strain needs a running job and a strained host, once per 10 min", () => {
		const strained = () => ({ load: 20, freeGb: 8 })
		expect(types([run(1, "queued", 1)], {}, null, strained).events).toEqual([])
		expect(types([run(1, "in_progress", 1)], {}, null, calm).events).toEqual([])
		const first = types([run(1, "in_progress", 1)], {}, null, strained)
		expect(first.events.map((e) => e.type)).toEqual(["host-strain"])
		expect(types([run(1, "in_progress", 1)], {}, first.hostStrainAt, strained).events).toEqual([])
		const later = ciTransitions([run(1, "in_progress", 1)], NOW + 10 * 60_000, "main", {}, first.hostStrainAt, () => ({ load: 1, freeGb: 1 }))
		expect(later.events.filter((e) => e.type === "host-strain")).toHaveLength(1)
	})
})

describe("appendCiEvents", () => {
	it("rotates a log over the cap, then writes the new events to the fresh ci.log", () => {
		const { eventsDir } = dirs()
		writeFileSync(join(eventsDir, "ci.log"), "x".repeat(256 * 1024 + 1))
		const ev = { at: "t", type: "main-red" as const, run: 1, branch: "main", workflow: "ci" }
		appendCiEvents(eventsDir, [ev])
		expect(readFileSync(join(eventsDir, "ci.log.1"), "utf8")).toBe("x".repeat(256 * 1024 + 1))
		expect(readFileSync(join(eventsDir, "ci.log"), "utf8")).toBe(`${JSON.stringify(ev)}\n`)
	})
})
