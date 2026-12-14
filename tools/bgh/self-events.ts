import { spawnSync } from "node:child_process"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { agentStateDir } from "../lib/config.mjs"

export type Write = { at: number; target: string; type: string; id?: number; repo?: string; verdict?: string; bare?: boolean }

function sessionRole() {
	const { CLAUDE_CODE_SESSION_ID: cc, PI_SESSION_ID: pi, CODEX_THREAD_ID: codex } = process.env
	const session = cc || pi || codex
	if (!session || session.includes("/") || session.includes("..")) return
	const harness = cc ? "cc" : pi ? "pi" : "codex"
	try {
		const role = readFileSync(`/tmp/${harness}-session-roles/${session}`, "utf8").trim()
		if (/^[a-z0-9-]+$/.test(role)) return role
	} catch {}
}

function query(command: string, args: string[]) {
	const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 })
	return result.status === 0 ? result.stdout.trim() : ""
}

function record(gh: string, source: string, action: string, ...args: string[]) {
	const at = Date.now()
	const role = sessionRole()
	const explicit = process.env.BGH_SELF_LOG
	if (!role && !explicit) return
	const state = agentStateDir()
	const legacy = state ? "" : query("git", ["config", "--get", "agent.self-events-dir"]).replace(/^~\//, () => process.env.HOME + "/")
	const dir = state ? join(state, "self-events") : legacy
	const output = readFileSync(0, "utf8")
	const ids = new Set([...output.matchAll(/(?:#issuecomment-|discussion_r)(\d+)|^(\d{6,})$/gm)].map(m => m[1] || m[2]))
	const jsonId = /"id": ?(\d+)/.exec(output)?.[1]
	if (jsonId) ids.add(jsonId)
	const idDir = source === "api" ? dir : legacy
	if (ids.size && (explicit || idDir)) {
		if (!explicit) mkdirSync(idDir, { recursive: true })
		appendFileSync(explicit || join(idDir, role + ".ids"), [...ids].join("\n") + "\n")
	}
	if (!role || !dir || source === "api") return

	let selector = "", repo = process.env.GH_REPO || "", comment = false
	let type = action
	let verdict: string | undefined
	let hasBody = false
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]
		if (arg === "-h" || arg === "--help" || arg === "--web" || arg === "-w" || arg === "--disable-auto" || (action === "merge" && arg === "--auto")) return
		if (arg === "-R" || arg === "--repo") repo = args[++i]
		else if (arg.startsWith("--repo=")) repo = arg.slice(7)
		else if (arg === "--undo" || arg === "--undo=true") type = "draft"
		else if (action === "review" && (arg === "--approve" || arg === "-a")) verdict = "approved"
		else if (action === "review" && (arg === "--request-changes" || arg === "-r")) verdict = "changes-requested"
		else if (arg === "--comment" || arg === "-c") {
			if (action === "close" || action === "reopen") { comment = true; i++ }
		} else if (arg.startsWith("--comment=") && action !== "review") comment = true
		else if (["-b", "-F", "--body", "--body-file"].includes(arg)) { hasBody = true; i++ }
		else if (/^(--body(-file)?=|-[bF].)/.test(arg)) hasBody = true
		else if (["--author-email", "--subject", "--match-head-commit"].includes(arg)) i++
		else if (action === "edit" && /^(-[Btm]|--(base|title|milestone|add-[a-z-]+|remove-[a-z-]+))$/.test(arg)) i++
		else if (!arg.startsWith("-")) selector = arg
	}
	const link = /https:\/\/[^/\s]+\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)/
	const url = link.exec(output) ?? link.exec(selector)
	if (url) repo = url[1]
	let number = url?.[3] ?? selector.replace(/^#/, "")
	if (!/^\d+$/.test(number) && source === "pr") {
		number = query(gh, ["pr", "view", ...(selector ? [selector] : []), ...(repo ? ["--repo", repo] : []), "--json", "number", "-q", ".number"])
	}
	if (!/^\d+$/.test(number)) return
	const target = `${url?.[2] === "pull" ? "pr" : source}:${number}`
	const base = { at, target, repo: /([\w.-]+\/[\w.-]+)$/.exec(repo)?.[1] }
	const bare = verdict === "approved" && !hasBody ? true : undefined
	const writes: Write[] = [{ ...base, type, verdict, bare, id: Number([...ids][0]) || undefined }]
	if (comment) writes.push({ ...base, type: "comment" })
	mkdirSync(dir, { recursive: true })
	appendFileSync(join(dir, role + ".writes"), writes.map(row => JSON.stringify(row) + "\n").join(""))
}

if (import.meta.main) {
	const [gh, source, action, ...args] = process.argv.slice(2)
	record(gh, source, action, ...args)
}
