import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { agentSetting, agentStateDir } from "../lib/config.mjs"
import {
	type DigestCard,
	type DigestDependencies,
	type DigestIo,
	type DigestPr,
	extractPrs,
	runDigest,
} from "./lib/daily-summary"

const state = agentStateDir()
const screenshotHost = agentSetting("AGENT_DAILY_SCREENSHOT_HOST")
if (!state || !screenshotHost) {
	console.error("daily-summary: configure state_dir and AGENT_DAILY_SCREENSHOT_HOST in agent.env")
	process.exit(2)
}
const root = agentSetting("AGENT_DAILY_REPO_DIR") ?? process.cwd()
const outputDir = agentSetting("AGENT_DAILY_OUTPUT_DIR") ?? join(state, "daily-summary")
const digestTitle = agentSetting("AGENT_DAILY_TITLE") ?? "Daily digest"
const larkKeychain = agentSetting("AGENT_LARK_KEYCHAIN_SERVICE") ?? "lark-app"
const llmTimeoutMs = 300 * 1000
const networkTimeoutMs = 30 * 1000
const wallClockCapMs = 600 * 1000
const model = "gpt-6.1-sol"

async function command(program: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string }> {
	const child = Bun.spawn([program, ...args], { cwd: root, stdout: "pipe", stderr: "ignore", stdin: "ignore" })
	let expired = false
	const timer = setTimeout(() => {
		expired = true
		child.kill("SIGKILL")
	}, timeoutMs)
	try {
		const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
		if (expired) throw new Error("timeout")
		return { code, stdout }
	} finally {
		clearTimeout(timer)
	}
}

const io: DigestIo = {
	async read(path) {
		try {
			return await readFile(path, "utf8")
		} catch {
			return null
		}
	},
	async write(path, value) {
		await mkdir(outputDir, { recursive: true })
		await writeFile(path, value)
	},
	async remove(path) {
		await rm(path, { force: true })
	},
}

async function listMergedPrs(start: string, end: string): Promise<DigestPr[]> {
	const result = await command(
		"bgh",
		[
			"pr",
			"list",
			"--state",
			"merged",
			"--limit",
			"500",
			"--search",
			`merged:${start}..${end}`,
			"--json",
			"number,title,body,labels",
		],
		wallClockCapMs,
	)
	if (result.code !== 0) return []
	try {
		return extractPrs(JSON.parse(result.stdout) as Array<Record<string, unknown>>, screenshotHost)
	} catch {
		return []
	}
}

const prompt = `You are writing short update bullets IN THAI for NON-TECHNICAL Thai dentist/clinic-owner stakeholders, describing a software team's merged changes this window, already grouped by app. Input is a JSON array of {service, prs:[{pr, title, tickets, summary, alts}]} — summary is an English excerpt of the PR description; alts are that PR's available screenshot captions (English, internal — pick among them, do not translate).

Output STRICT JSON ONLY: an array of {"service": "<echo the input service exactly>", "bullets": [{"text": "<one plain Thai release-note sentence stating the feature the user now has, from the covered prs; no Thai polite sentence-final particles, no filler, no PR numbers, no jargon, no emoji>", "prs": [<pr ids from the input this bullet covers>], "image_pr": <optional - a pr id from this bullet with a screenshot>, "image_alt": "<optional - copied verbatim from that pr's alts array>"}]}.

Rules: every input group appears exactly once in the output, in the same order. Write like a product release note: name the feature plainly. Only SIGNIFICANT user-facing features get a bullet — a new capability, a changed workflow, or a money/record rule a clinic would notice. Small polish (pagination, alignment, spacing, focus rings, search matching, file-size limits, input styling) gets NO bullet: leave those prs out so they are counted as minor improvements. An app may end with zero bullets. At most 5 bullets per app. A feature and its own follow-up fixes merge into ONE bullet. A fix to something that shipped BEFORE this window starts with "ปรับปรุง". Every pr id from the input appears in at most one bullet's prs array — a pr the bullets do not cover is left out, it becomes a leftover handled outside this call. At most one bullet per app carries image_pr + image_alt, chosen as the screenshot that best represents the app's change; image_alt MUST be copied verbatim from that pr's alts array. Output ONLY the JSON array, nothing else — no markdown fences, no commentary.`

async function draft(groups: Parameters<DigestDependencies["draft"]>[0]): Promise<string> {
	const result = await command(
		"codex",
		[
			"exec",
			"--ephemeral",
			"--skip-git-repo-check",
			"-s",
			"read-only",
			"-m",
			model,
			`${prompt}\n\nINPUT:\n${JSON.stringify(groups)}`,
		],
		llmTimeoutMs + 1000,
	)
	return result.stdout.trim()
}

async function send(card: DigestCard, request: <T>(work: Promise<T>) => Promise<T>): Promise<boolean> {
	if (process.env.AGENT_DAILY_POST_TO_LARK !== "1") return true
	const chatId = agentSetting("AGENT_DAILY_LARK_CHAT_ID")
	if (!chatId) {
		console.error("daily-summary: set AGENT_DAILY_LARK_CHAT_ID to post the digest")
		return false
	}
	const credential = async (account: "app_id" | "app_secret"): Promise<string | null> => {
		const item = await command("security", ["find-generic-password", "-s", larkKeychain, "-a", account, "-w"], 5000)
		const value = item.stdout.trim()
		if (item.code !== 0 || !value) {
			console.error(
				`Missing keychain item: ${larkKeychain}/${account}`,
			)
			return null
		}
		return value
	}
	const app_id = await credential("app_id")
	if (!app_id) return false
	const app_secret = await credential("app_secret")
	if (!app_secret) return false
	const config = { app_id, app_secret }
	const abort = () => AbortSignal.timeout(networkTimeoutMs)
	try {
		const { tokenJson } = await request(
			fetch("https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ app_id: config.app_id, app_secret: config.app_secret }),
				signal: abort(),
			}).then(async (response) => ({ tokenJson: (await response.json()) as { tenant_access_token?: string } })),
		)
		if (!tokenJson.tenant_access_token) return false
		const token = tokenJson.tenant_access_token
		const resolved: DigestCard = structuredClone(card)
		const elements = resolved.body.elements
		for (const panel of elements.filter((item) => item.tag === "collapsible_panel")) {
			const image = (panel.elements as Array<Record<string, unknown>> | undefined)?.[0]
			const url = image?.x_source_url
			if (!image || typeof url !== "string") continue
			try {
				const { downloaded, bytes } = await request(
					fetch(url, { signal: abort() }).then(async (response) => ({
						downloaded: response,
						bytes: response.ok ? await response.arrayBuffer() : null,
					})),
				)
				if (!downloaded.ok || !bytes) {
					console.error(`LARK IMAGE DOWNLOAD FAILED: ${url} (HTTP ${downloaded.status})`)
					elements.splice(elements.indexOf(panel), 1)
					continue
				}
				const form = new FormData()
				form.set("image_type", "message")
				form.set("image", new Blob([bytes]), "preview.png")
				const { uploadedJson } = await request(
					fetch("https://open.larksuite.com/open-apis/im/v1/images", {
						method: "POST",
						headers: { Authorization: `Bearer ${token}` },
						body: form,
						signal: abort(),
					}).then(async (response) => ({ uploadedJson: (await response.json()) as { data?: { image_key?: string } } })),
				)
				if (!uploadedJson.data?.image_key) {
					console.error(`LARK IMAGE UPLOAD FAILED: ${url}`)
					elements.splice(elements.indexOf(panel), 1)
				} else {
					image.img_key = uploadedJson.data.image_key
					delete image.x_source_url
				}
			} catch {
				console.error(`LARK IMAGE PROCESSING FAILED: ${url}`)
				elements.splice(elements.indexOf(panel), 1)
			}
		}
		const { sent, response } = await request(
			fetch("https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=chat_id", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					receive_id: chatId,
					msg_type: "interactive",
					content: JSON.stringify(resolved),
				}),
				signal: abort(),
			}).then(async (response) => ({
				sent: response,
				response: (await response.json()) as { code?: number; data?: { message_id?: string } },
			})),
		)
		if (sent.status === 200 && response.code === 0) {
			console.log(`(posted to Lark: message_id=${response.data?.message_id ?? "?"})`)
			return true
		}
		console.error(
			`LARK SEND FAILED: HTTP ${sent.status}, code=${response.code ?? "?"}, msg=${(response as { msg?: string }).msg ?? "?"}`,
		)
		return false
	} catch (error) {
		console.error(`LARK SEND FAILED: ${error instanceof Error ? error.message : String(error)}`)
		return false
	}
}

async function notify(message: string): Promise<void> {
	try {
		await command(
			"osascript",
			["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(digestTitle)}`],
			5000,
		)
	} catch {}
}

const deps: DigestDependencies = {
	now: () => new Date(),
	listMergedPrs,
	draft,
	send,
	notify,
	io,
	log: (message) => console.log(message),
	fail: (message) => console.error(message),
}
const result = await runDigest(
	{
		title: digestTitle,
		dateArg: Bun.argv[2],
		outputDir,
		llmTimeoutMs,
		networkTimeoutMs,
		wallClockCapMs,
	},
	deps,
)
if (result.exitCode !== 0) process.exitCode = result.exitCode
