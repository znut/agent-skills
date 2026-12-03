import { shiftDate, tzParts } from "../../lib/datetime.mjs"

export type DigestImage = { alt: string; url: string }
export type DigestPr = {
	number: number
	title: string
	labels: string[]
	images: DigestImage[]
	tickets: number[]
	summary: string
}
export type DigestCard = {
	schema: "2.0"
	header: { title: { tag: "plain_text"; content: string } }
	body: { elements: Record<string, unknown>[] }
}
export type DigestBullet = { text: string; prs: number[]; image_pr?: number | null; image_alt?: string | null }
export type DigestGroup = { service: string; bullets: DigestBullet[] }
export type DigestLlmGroup = {
	service: string
	prs: Array<{ pr: number; title: string; tickets: number[]; summary: string; alts: string[] }>
}

const SERVICES = ["practice", "emr", "hrm", "portal"]
const TYPE_RE = /^(chore|test|refactor|build|ci|docs)(\([^)]*\))?!?:/i
const THAI_MONTHS = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."]
const DISPLAY_NAMES: Record<string, string> = {
	practice: "Practice",
	emr: "EMR",
	hrm: "HRM",
	portal: "Portal",
	other: "อื่น ๆ",
}

export type DigestWindow = { start: string; end: string; updateStamp: boolean; stampAhead: boolean }
export type DigestIo = {
	read(path: string): Promise<string | null>
	write(path: string, value: string): Promise<void>
	remove(path: string): Promise<void>
}
export type DigestDependencies = {
	now(): Date
	listMergedPrs(start: string, end: string): Promise<DigestPr[]>
	draft(groups: DigestLlmGroup[]): Promise<string>
	send(card: DigestCard, request: <T>(work: Promise<T>) => Promise<T>): Promise<boolean>
	notify(message: string): Promise<void>
	io: DigestIo
	log(message: string): void
	fail(message: string): void
}
export type DigestConfig = {
	title?: string
	dateArg?: string
	outputDir: string
	llmTimeoutMs: number
	networkTimeoutMs: number
	wallClockCapMs: number
}
export type DigestResult = {
	exitCode: number
	status: "done" | "failed" | "capped"
	card?: DigestCard
	window?: DigestWindow
}

export function makeWindow(now: Date, stamp: string | null, dateArg?: string): DigestWindow {
	if (dateArg) return { start: dateArg, end: dateArg, updateStamp: false, stampAhead: false }
	const end = shiftDate(localIsoDate(now), -1)
	if (!stamp) return { start: end, end, updateStamp: true, stampAhead: false }
	let next: string
	try {
		next = shiftDate(stamp, 1)
	} catch {
		return { start: end, end, updateStamp: true, stampAhead: false }
	}
	return { start: next, end, updateStamp: true, stampAhead: next > end }
}

const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone

export function localIsoDate(date: Date): string {
	return tzParts(date.getTime(), LOCAL_TZ).localDate
}

export function inScheduleWindow(now: Date): boolean {
	const { minutesOfDay } = tzParts(now.getTime(), LOCAL_TZ)
	return minutesOfDay >= 450 && minutesOfDay <= 570
}

function localHhmm(now: Date): string {
	const { minutesOfDay } = tzParts(now.getTime(), LOCAL_TZ)
	return `${String(Math.floor(minutesOfDay / 60)).padStart(2, "0")}:${String(minutesOfDay % 60).padStart(2, "0")}`
}

export function rangeLabel(window: DigestWindow): string {
	return window.start === window.end ? window.start : `${window.start}..${window.end}`
}

export function makeTitle(now: Date, window: DigestWindow, title = "Daily digest"): string {
	const [year, month, day] = tzParts(now.getTime(), LOCAL_TZ).localDate.split("-").map(Number)
	const today = `${day} ${THAI_MONTHS[(month ?? 1) - 1]} ${year}`
	let suffix = ""
	if (window.start !== window.end) {
		const [, smPart, sdPart] = window.start.split("-")
		const [, emPart, edPart] = window.end.split("-")
		const sm = Number(smPart)
		const em = Number(emPart)
		const sd = Number(sdPart)
		const ed = Number(edPart)
		suffix =
			sm === em
				? ` (${sd}–${ed} ${THAI_MONTHS[em - 1]})`
				: ` (${sd} ${THAI_MONTHS[sm - 1]}–${ed} ${THAI_MONTHS[em - 1]})`
	}
	return `${title} · ${today} — มีอะไรใหม่${suffix}`
}

export function extractPrs(raw: Array<Record<string, unknown>>, screenshotHost?: string): DigestPr[] {
	return raw.map((row) => {
		const body = typeof row.body === "string" ? row.body : ""
		const images = [...body.matchAll(/!\[([^\]]*)\]\((https:\/\/[^)]+)\)/g)]
			.filter((match) => screenshotHost && URL.parse(match[2] ?? "")?.host === screenshotHost)
			.map((match) => ({ alt: match[1] ?? "", url: match[2] ?? "" }))
		const tickets = [...body.matchAll(/#([0-9]+)/g)]
			.map((match) => Number(match[1]))
			.filter((id, index, all) => all.indexOf(id) === index)
		const summary = body
			.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/^#+\s*/gm, "")
			.slice(0, 400)
		return {
			number: Number(row.number),
			title: String(row.title ?? ""),
			labels: Array.isArray(row.labels)
				? row.labels.map((label) =>
						typeof label === "string" ? label : String((label as { name?: unknown }).name ?? ""),
					)
				: [],
			images,
			tickets,
			summary,
		}
	})
}

export function filterPrs(prs: DigestPr[]): DigestPr[] {
	return prs.filter(
		(pr) =>
			pr.images.length > 0 &&
			pr.labels.some((label) => label.startsWith("product:")) &&
			!pr.labels.some((label) => label === "tech" || label === "pm") &&
			!TYPE_RE.test(pr.title),
	)
}

export function groupByService(prs: DigestPr[]): Array<{ service: string; prs: DigestPr[] }> {
	const groups = new Map<string, DigestPr[]>()
	for (const pr of prs) {
		const prefix = pr.title.match(/^\[(practice|emr|hrm|portal)\]/i)?.[1]?.toLowerCase()
		const service = prefix ?? SERVICES.find((name) => pr.labels.includes(`product:${name}`)) ?? "other"
		groups.set(service, [...(groups.get(service) ?? []), pr])
	}
	return [...SERVICES, "other"].flatMap((service) =>
		groups.has(service) ? [{ service, prs: groups.get(service) ?? [] }] : [],
	)
}

export function makeLlmInput(groups: Array<{ service: string; prs: DigestPr[] }>): DigestLlmGroup[] {
	return groups.map(({ service, prs }) => ({
		service,
		prs: prs.map((pr) => ({
			pr: pr.number,
			title: pr.title,
			tickets: pr.tickets,
			summary: pr.summary,
			alts: pr.images.map((image) => image.alt),
		})),
	}))
}

export function validLlmGroups(raw: string, groups: Array<{ service: string; prs: DigestPr[] }>): DigestGroup[] | null {
	try {
		const parsed: unknown = JSON.parse(raw.replace(/^```[^\n]*\n?|\n?```$/gm, ""))
		if (!Array.isArray(parsed) || !parsed.length) return null
		const services = groups.map(({ service }) => service).sort()
		if (
			!parsed.every(
				(group) =>
					group &&
					typeof group.service === "string" &&
					Array.isArray(group.bullets) &&
					group.bullets.every(
						(bullet: DigestBullet) =>
							typeof bullet.text === "string" &&
							Array.isArray(bullet.prs) &&
							bullet.prs.every((id: unknown) => typeof id === "number") &&
							(bullet.image_pr == null || typeof bullet.image_pr === "number") &&
							(bullet.image_alt == null || typeof bullet.image_alt === "string"),
					),
			)
		)
			return null
		if (JSON.stringify(parsed.map((group) => group.service).sort()) !== JSON.stringify(services)) return null
		for (const group of parsed as DigestGroup[]) {
			const allowed = groups.find((item) => item.service === group.service)?.prs.map((pr) => pr.number) ?? []
			if (
				group.bullets.some(
					(bullet) =>
						bullet.prs.some((id) => !allowed.includes(id)) ||
						(bullet.image_pr != null && !bullet.prs.includes(bullet.image_pr)),
				)
			)
				return null
		}
		return parsed as DigestGroup[]
	} catch {
		return null
	}
}

export function fallbackGroups(groups: Array<{ service: string; prs: DigestPr[] }>): DigestGroup[] {
	return groups.map(({ service, prs }) => {
		const grouped: Array<{ prs: DigestPr[]; tickets: number[] }> = []
		for (const pr of prs) {
			const matched = grouped.flatMap((group, index) =>
				group.tickets.some((ticket) => pr.tickets.includes(ticket)) ? [index] : [],
			)
			if (!matched.length) grouped.push({ prs: [pr], tickets: [...pr.tickets] })
			else {
				const keep = matched[0] ?? 0
				const merged = matched.flatMap((index) => grouped[index]?.prs ?? []).concat(pr)
				const tickets = [...new Set(matched.flatMap((index) => grouped[index]?.tickets ?? []).concat(pr.tickets))]
				for (const index of matched.slice().reverse()) grouped.splice(index, 1)
				grouped.splice(keep, 0, { prs: merged, tickets })
			}
		}
		return {
			service,
			bullets: grouped.map((group, index) => ({
				text: group.prs[0]?.title ?? "",
				prs: group.prs.map((pr) => pr.number),
				image_pr: index === 0 ? (group.prs[0]?.number ?? null) : null,
				image_alt: null,
			})),
		}
	})
}

export function finalizeGroups(
	source: DigestGroup[],
	serviceGroups: Array<{ service: string; prs: DigestPr[] }>,
): Array<{
	service: string
	bullets: Array<{ text: string; image?: DigestImage | null }>
	image?: DigestImage | null
}> {
	return source.flatMap((group) => {
		const prs = serviceGroups.find((item) => item.service === group.service)?.prs ?? []
		const allowed = prs.map((pr) => pr.number)
		const kept = group.bullets.slice(0, 5)
		if (!kept.length) return []
		const covered = kept.flatMap((bullet) => bullet.prs)
		const left = allowed.filter((id) => !covered.includes(id)).length
		let image: DigestImage | null = null
		const bullets = kept.map((bullet) => {
			let selected: DigestImage | null = null
			if (!image && bullet.image_pr != null) {
				const pr = prs.find((item) => item.number === bullet.image_pr)
				selected =
					pr?.images.find((item) => item.alt === bullet.image_alt) ??
					pr?.images.find((item) => !/warn|mid-|error/i.test(item.alt)) ??
					pr?.images[0] ??
					null
				image = selected
			}
			return { text: bullet.text, image: selected }
		})
		if (left) bullets.push({ text: `และปรับปรุงย่อยอีก ${left} รายการ`, image: null })
		return [{ service: group.service, bullets, image }]
	})
}

export function buildCard(title: string, groups: ReturnType<typeof finalizeGroups>): DigestCard {
	const elements = groups.flatMap((group) => [
		{ tag: "markdown", content: `**${DISPLAY_NAMES[group.service]}**` },
		{ tag: "markdown", content: group.bullets.map((bullet) => `• ${bullet.text}`).join("\n") },
		...(group.image
			? [
					{
						tag: "collapsible_panel",
						expanded: false,
						border: { color: "grey", corner_radius: "6px" },
						header: {
							title: { tag: "markdown", content: "ภาพตัวอย่าง" },
							vertical_align: "center",
							icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "14px 14px" },
							icon_position: "right",
							icon_expanded_angle: -180,
						},
						elements: [
							{
								tag: "img",
								img_key: "",
								alt: { tag: "plain_text", content: group.image.alt },
								x_source_url: group.image.url,
							},
						],
					},
				]
			: []),
	])
	return { schema: "2.0", header: { title: { tag: "plain_text", content: title } }, body: { elements } }
}

export function reportBody(groups: ReturnType<typeof finalizeGroups>): string {
	return groups
		.map(
			(group) =>
				`**${DISPLAY_NAMES[group.service]}**\n${group.bullets.map((bullet) => `• ${bullet.text}`).join("\n")}${group.image ? `\n\n![${group.image.alt}](${group.image.url})` : ""}\n`,
		)
		.join("")
}

function timeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			onTimeout?.()
			reject(new Error("timeout"))
		}, ms)
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(error) => {
				clearTimeout(timer)
				reject(error)
			},
		)
	})
}

function countElements(card: DigestCard): number {
	const count = (item: Record<string, unknown>): number =>
		1 +
		(Array.isArray(item.elements)
			? item.elements.reduce((sum: number, child: Record<string, unknown>) => sum + count(child), 0)
			: 0)
	return card.body.elements.reduce((sum, item) => sum + count(item), 0)
}

export async function runDigest(config: DigestConfig, deps: DigestDependencies): Promise<DigestResult> {
	const started = Date.now()
	const checkCap = () => {
		if (Date.now() - started >= config.wallClockCapMs) throw new Error("wall-clock cap")
	}
	const boundedRequest = <T>(work: Promise<T>) => {
		const remaining = config.wallClockCapMs - (Date.now() - started)
		if (remaining <= 0) return Promise.reject(new Error("wall-clock cap"))
		return timeout(work, Math.min(config.networkTimeoutMs, remaining))
	}
	const { outputDir } = config
	const stampPath = `${outputDir}/.last-run`
	const failurePath = `${outputDir}/.last-failure`
	const offSchedulePath = `${outputDir}/.last-off-schedule`
	try {
		await deps.io.remove(failurePath)
		const dateArg = config.dateArg
		if (!dateArg && !inScheduleWindow(deps.now())) {
			const time = localHhmm(deps.now())
			await deps.io.write(
				offSchedulePath,
				`daily-summary.sh: off-schedule run at ${time} local on ${localIsoDate(deps.now())} (expected 08:00+-30 min) -- launchd calendar trigger may be bound to a stale timezone; reinstall the daily-summary LaunchAgent (or reboot) to re-base\n`,
			)
			deps.log(`off-schedule run at ${time}`)
		} else await deps.io.remove(offSchedulePath)
		if (!dateArg) {
			deps.log(`run start ${localHhmm(deps.now())} local`)
		}
		const stampText = await deps.io.read(stampPath)
		const window = makeWindow(deps.now(), stampText?.trim() || null, dateArg)
		const title = makeTitle(deps.now(), window, config.title)
		const endPath = `${outputDir}/${window.end}`
		const nothingToPost = async () => {
			const report = `# ${title}\n\n_Window: ${rangeLabel(window)}_\n\n_No user-visible updates in ${rangeLabel(window)} — nothing posted._\n`
			await deps.io.write(`${endPath}.md`, report)
			if (window.updateStamp) await deps.io.write(stampPath, window.end)
			await deps.notify(`${rangeLabel(window)}: no user-visible changes`)
			deps.log(`wrote ${endPath}.md (nothing to post)`)
			deps.log(report)
			return { exitCode: 0 as const, status: "done" as const, window }
		}
		if (window.stampAhead) {
			const report = `# ${title}\n\n_Stamp already covers through ${window.end} — nothing new to post (no duplicate)._\n`
			await deps.io.write(`${endPath}.md`, report)
			await deps.notify(`already covered through ${window.end} — nothing to post`)
			deps.log(`wrote ${endPath}.md (stamp already ahead — nothing to post)`)
			deps.log(report)
			return { exitCode: 0, status: "done", window }
		}
		const prs = filterPrs(
			await timeout(deps.listMergedPrs(window.start, window.end), config.wallClockCapMs - (Date.now() - started)),
		)
		if (!prs.length) return nothingToPost()
		const serviceGroups = groupByService(prs)
		const input = makeLlmInput(serviceGroups)
		let drafted = ""
		try {
			drafted = await timeout(deps.draft(input), config.llmTimeoutMs)
		} catch {
			checkCap()
		}
		const llmGroups = validLlmGroups(drafted, serviceGroups)
		const groups = finalizeGroups(llmGroups ?? fallbackGroups(serviceGroups), serviceGroups)
		if (!groups.length) return nothingToPost()
		const card = buildCard(title, groups)
		if (countElements(card) > 200) throw new Error("card exceeds element limit")
		const report = `# ${title}\n\n_Window: ${rangeLabel(window)}_\n\n${reportBody(groups)}_Drafted by GPT-6.1 Sol._\n`
		await deps.io.write(`${endPath}.md`, report)
		await deps.io.write(`${endPath}.card.json`, `${JSON.stringify(card, null, 2)}\n`)
		deps.log(`wrote ${endPath}.md`)
		deps.log(report)
		let delivered = false
		try {
			delivered = await deps.send(card, boundedRequest)
		} catch {
			checkCap()
			delivered = false
		}
		checkCap()
		if (!delivered)
			throw new Error(
				`Lark send failed for window ${rangeLabel(window)} — stamp NOT advanced, window preserved for retry`,
			)
		if (window.updateStamp) await deps.io.write(stampPath, window.end)
		await deps.io.remove(failurePath)
		await deps.notify(`${rangeLabel(window)}: ${prs.length} user-visible PR(s) — review ${endPath}.md`)
		return { exitCode: 0, status: "done", card, window }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		const capped =
			message === "wall-clock cap" || (message === "timeout" && Date.now() - started >= config.wallClockCapMs)
		const detail = capped
			? `daily-summary.sh: WALL-CLOCK CAP (${Math.floor(config.wallClockCapMs / 1000)}s) exceeded — run killed`
			: `daily-summary.sh FAILED (exit=1): ${message}`
		await deps.io.write(failurePath, `${detail}\n`)
		deps.fail(`${detail} — see ${failurePath}`)
		await deps.notify(
			capped ? `wall-clock cap (${Math.floor(config.wallClockCapMs / 1000)}s) exceeded — run killed` : detail,
		)
		return { exitCode: capped ? 124 : 1, status: capped ? "capped" : "failed" }
	}
}
