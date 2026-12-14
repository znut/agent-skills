import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"

// The Stop hook checks this pid while the local reader waits or delivers.
export function codexDelivery(role: string, server: string) {
	const threadId = process.env.CODEX_THREAD_ID
	const node = process.env.CODEX_MCP_NODE_PATH
	if (!threadId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(threadId) ||
		!node || !isAbsolute(node) || !process.env.CODEX_APP_TOOLS_PIPE_PATH) {
		throw new Error("Missing Codex app environment")
	}
	const marker = join(process.env.AGENT_CODEX_ROLE_MARKER_DIR || "/tmp/codex-session-roles", threadId)
	if (readFileSync(marker, "utf8").trim() !== role) throw new Error("Reader role differs from this Codex session")
	const dir = join(process.env.AGENT_RUNTIME_DIR || join(tmpdir(), "agent-tools"), "codex-watch")
	mkdirSync(dir, { recursive: true })
	const lock = join(dir, `${threadId}.pid`)
	try {
		const pid = Number(readFileSync(lock, "utf8"))
		if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid reader pid")
		process.kill(pid, 0)
		throw new Error(`Reader already running for ${role}`)
	} catch (error) {
		if (error.code === "ESRCH") unlinkSync(lock)
		else if (error.code !== "ENOENT") throw error
	}
	writeFileSync(lock, String(process.pid), { flag: "wx" })
	return {
		close: () => unlinkSync(lock),
		async send(prompt: string) {
			const client = spawn(node, [server], { stdio: ["pipe", "pipe", "inherit"] })
			const replies = createInterface({ input: client.stdout })[Symbol.asyncIterator]()
			let id = 0
			const write = (message: object) => client.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
			async function request(method: string, params: object) {
				write({ id: ++id, method, params })
				const timer = setTimeout(() => client.kill("SIGKILL"), 30_000)
				try {
					while (true) {
						const line = await replies.next()
						if (line.done) throw new Error(`MCP server stopped during ${method}`)
						const response = JSON.parse(line.value)
						if (response.id !== id) continue
						if (response.error || response.result?.isError) throw new Error(`MCP ${method} failed`)
						return response.result
					}
				} finally {
					clearTimeout(timer)
				}
			}
			try {
				await request("initialize", {
					protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "watch-lane", version: "1" },
				})
				write({ method: "notifications/initialized" })
				const catalog = await request("tools/list", {})
				const name = "send_message_to_thread"
				if (!catalog.tools?.some(tool => tool.name === name)) throw new Error(`Missing MCP tool ${name}`)
				await request("tools/call", { name, arguments: { threadId, prompt }, _meta: { "openai/threadId": threadId } })
			} finally {
				client.kill()
			}
		},
	}
}
