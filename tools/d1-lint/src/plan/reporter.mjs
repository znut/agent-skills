import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"

const ENTRY_RE = /\.[0-9a-f]{40}\.txt$/

export const digestOf = (key) => createHash("sha1").update(key).digest("hex")
export const baselineFileOf = (key) => `${key.split(" ", 1)[0].replaceAll("/", "__").slice(-150)}.${digestOf(key)}.txt`

export function readBaseline(dir) {
	const names = existsSync(dir) ? readdirSync(dir) : []
	return new Map(
		names
			.filter((name) => ENTRY_RE.test(name))
			.map((name) => {
				const [key, ...owners] = readFileSync(join(dir, name), "utf8").trimEnd().split("\n")
				return [digestOf(key), { name, key, owners }]
			}),
	)
}

function writeEntry(path, key, owners) {
	writeFileSync(path, [key, ...owners, ""].join("\n"))
}

export function applyBaseline({ dir, found, recorded = new Map(), ran = new Set(), fullRun = false, mode = "check" }) {
	const baseline = readBaseline(dir)
	if (mode === "update" || mode === "prune") {
		mkdirSync(dir, { recursive: true })
		for (const key of found.keys()) {
			const digest = digestOf(key)
			if (!baseline.has(digest)) {
				writeEntry(join(dir, baselineFileOf(key)), key, [...(recorded.get(digest) ?? [])].sort())
			}
		}
		if (mode === "prune") {
			for (const [digest, { name, key, owners }] of baseline) {
				if (!owners.length && !fullRun) continue
				const remaining = new Set(fullRun ? [] : owners.filter((owner) => !ran.has(owner)))
				for (const owner of recorded.get(digest) ?? []) remaining.add(owner)
				const path = join(dir, name)
				const next = [...remaining].sort()
				if (!next.length) rmSync(path)
				else if (next.join("\n") !== owners.join("\n")) writeEntry(path, key, next)
			}
		}
		return { added: [], total: readBaseline(dir).size }
	}
	const added = [...found.keys()].filter((key) => !baseline.has(digestOf(key))).sort()
	return { added, total: baseline.size }
}

const ownerOf = ({ moduleId, project }) => JSON.stringify([project.name, relative(process.cwd(), moduleId)])

export default class D1ScanRatchet {
	constructor(options = {}) {
		this.baselineDir = options.baselineDir ?? ".d1-scan-baseline"
	}

	onInit(vitest) {
		this.vitest = vitest
	}

	async onTestRunStart(specifications) {
		if (process.env.D1_SCAN_UPDATE !== "prune") return
		const { config } = this.vitest
		const filtered = this.vitest.getGlobalTestNamePattern() || config.tagsFilter?.length
		this.wholeFiles = new Set(
			specifications
				.filter(
					(spec) =>
						!filtered &&
						!spec.project.config.testNamePattern &&
						!spec.project.config.tagsFilter?.length &&
						!spec.testNamePattern &&
						!spec.testTagsFilter?.length &&
						!spec.testLines?.length &&
						!spec.testIds?.length,
				)
				.map(ownerOf),
		)
		this.allFiles =
			!config.project.length && !config.cliExclude?.length
				? (await this.vitest.globTestSpecifications()).map(ownerOf)
				: []
	}

	onTestRunEnd(testModules, _errors, reason) {
		const update = process.env.D1_SCAN_UPDATE
		const limitViolations = [...new Set(testModules.flatMap((m) => m.meta().d1LimitViolations ?? []))].sort()
		if (limitViolations.length) {
			console.error(`\nd1-lint runtime limit violation(s):\n${limitViolations.map((v) => `  ${v}`).join("\n")}\n`)
			process.exitCode = 1
		}
		if (process.env.D1_PLAN_AUDIT === "1") {
			if (update) throw new Error("Run D1_PLAN_AUDIT separately from D1_SCAN_UPDATE")
			const risks = [...new Set(testModules.flatMap((m) => m.meta().d1PlanRisks ?? []))].sort()
			if (risks.length) {
				console.error(`d1-lint plan audit found ${risks.length} candidate(s):\n${risks.join("\n")}`)
				process.exitCode = 1
			}
		}

		const mode = update === "prune" ? "prune" : update ? "update" : "check"
		if (mode === "prune" && reason !== "passed") return

		const found = new Map()
		const recorded = new Map()
		const ran = new Set()
		for (const module of testModules) {
			const owner = ownerOf(module)
			if (mode === "prune" && this.wholeFiles?.has(owner) && module.state() === "passed") ran.add(owner)
			for (const { key, statement } of module.meta().d1Scans ?? []) {
				found.set(key, statement)
				if (mode !== "prune") continue
				const digest = digestOf(key)
				if (!recorded.has(digest)) recorded.set(digest, new Set())
				recorded.get(digest).add(owner)
			}
		}

		const dir = join(process.cwd(), this.baselineDir)
		const fullRun = mode === "prune" && this.allFiles?.length > 0 && this.allFiles.every((owner) => ran.has(owner))
		const { added, total } = applyBaseline({ dir, found, recorded, ran, fullRun, mode })
		if (mode !== "check") {
			console.log(`d1-lint ratchet: baseline written (${total} scans)`)
			return
		}
		if (!added.length) return
		console.error(
			`\nd1-lint ratchet: ${added.length} new scan(s), non-covering probe(s), or temporary B-tree(s).\n` +
				added.map((scan) => `  ${scan}\n    ${found.get(scan)}`).join("\n") +
				"\nFix: add a covering index matching the filter/order/group. If intentionally bounded, verify rows_read on match and miss, accept with D1_SCAN_UPDATE=1, and document the bound. Prune removed scans with D1_SCAN_UPDATE=prune.\n",
		)
		process.exitCode = 1
	}
}
