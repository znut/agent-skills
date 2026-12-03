#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process"
import {
	accessSync,
	constants,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const watcherScript = fileURLToPath(new URL("./watch-lane.sh", import.meta.url))
const stateScript = fileURLToPath(new URL("../worker-draw/state-dir.sh", import.meta.url))

const usage =
	"Usage: $CODEX_MCP_NODE_PATH \"$(command -v codex-watch-lane)\" <pm|tl-product|tl-platform> [PR numbers] [--probe] --mcp-server <absolute server.mjs>"
const args = process.argv.slice(2)
const role = args.shift()
const prs = []
let probe = false
let serverPath
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--probe" && !probe) probe = true
	else if (args[i] === "--mcp-server" && !serverPath) serverPath = args[++i]
	else if (/^[1-9][0-9]*$/.test(args[i])) prs.push(args[i])
	else {
		console.error(usage)
		process.exit(2)
	}
}
const threadId = process.env.CODEX_THREAD_ID
const nodePath = process.env.CODEX_MCP_NODE_PATH
let cwd
let stateRoot
let runtimeRoot
try {
	if (
		!["pm", "tl-product", "tl-platform"].includes(role) ||
		!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId ?? "") ||
		!serverPath ||
		!isAbsolute(serverPath) ||
		!nodePath ||
		!isAbsolute(nodePath) ||
		!process.env.CODEX_APP_TOOLS_PIPE_PATH
	)
		throw new Error(usage + "; requires the current Codex thread, MCP node and app-tools pipe environment")
	accessSync(serverPath, constants.R_OK)
	accessSync(nodePath, constants.X_OK)
	cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
	accessSync(watcherScript, constants.R_OK)
	const statePaths = execFileSync("bash", [
		"-c",
		`source "$1" && jq -cn --arg durable "$AGENT_STATE_DIR" --arg runtime "$AGENT_RUNTIME_DIR" '[$durable, $runtime]'`,
		"codex-watch-lane",
		stateScript,
	], { cwd, encoding: "utf8" })
	;[stateRoot, runtimeRoot] = JSON.parse(statePaths)
	if (![stateRoot, runtimeRoot].every(isAbsolute)) throw new Error("State paths must be absolute")
} catch (error) {
	console.error(`watch-lane: ${error.message}`)
	process.exit(2)
}
const stateDir = join(stateRoot, "codex-watch")
const runtimeDir = join(runtimeRoot, "codex-watch")
const lockDir = join(runtimeDir, `${threadId}.lock`)
const ownerFile = join(lockDir, `owner-${process.pid}`)
const eventFile = join(stateDir, `${threadId}.pending.json`)
let ownsLock = false

function claimLock() {
	mkdirSync(stateDir, { recursive: true })
	mkdirSync(runtimeDir, { recursive: true })
	try {
		mkdirSync(lockDir)
	} catch (error) {
		if (error.code !== "EEXIST") throw error
		const owners = readdirSync(lockDir)
		if (owners.length !== 1 || !/^owner-[1-9][0-9]*$/.test(owners[0]))
			throw new Error("Watcher lock is incomplete; inspect it before retrying")
		const pid = Number(owners[0].slice(6))
		try {
			process.kill(pid, 0)
			throw new Error(`Watcher already running with PID ${pid}`)
		} catch (check) {
			if (check.code !== "ESRCH") throw check
		}
		const children = JSON.parse(readFileSync(join(lockDir, owners[0]), "utf8"))
		for (const childPid of Object.values(children)) {
			if (!Number.isSafeInteger(childPid) || childPid < 1) throw new Error("Invalid child PID in stale watcher lock")
			try {
				process.kill(childPid, 0)
				throw new Error(`Previous watcher child PID ${childPid} is still alive; inspect before retrying`)
			} catch (check) {
				if (check.code !== "ESRCH") throw check
			}
		}
		unlinkSync(join(lockDir, owners[0]))
		rmdirSync(lockDir)
		mkdirSync(lockDir)
	}
	writeFileSync(ownerFile, "{}", { flag: "wx" })
	ownsLock = true
}

function validateEvent(raw) {
	const event = raw.trim()
	if (
		event ===
		"timeout: no event in 55m. Check open work (chains file, handoff note, unanswered asks, queued tickets) and continue it before re-arming"
	)
		return event
	if (event.split("\n").every((line) => /^(merged|activity|issue-activity):[1-9][0-9]*( [^\r]*)?$/.test(line))) return event
	if (event.split("\n").every((line) => /^main-red:[0-9a-f]+ [^\r]+$/.test(line))) return event
	if (event.split("\n").every((line) => /^ci:[a-z0-9-]+ run=\S+ branch=\S+$/.test(line))) return event
	if (/^worker:[a-z0-9-]+ (pass|blocked|awaiting_external|review_pending|stopped)$/.test(event)) return event
	const bus = /^bus:(.*?\.md)((?: (?:from|subject)=[^\r\n]*)?)$/.exec(event)
	if (bus) {
		const name = basename(bus[1])
		if (/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(name)) return `bus:${name}${bus[2]}`
	}
	throw new Error("Unrecognized watcher event; no message sent")
}

let watcher
let client
const pending = new Map()
function recordChildren() {
	if (ownsLock) writeFileSync(ownerFile, JSON.stringify({ watchPid: watcher?.pid, mcpPid: client?.pid }))
}
function rejectPending(error) {
	for (const { reject, timer } of pending.values()) {
		clearTimeout(timer)
		reject(error)
	}
	pending.clear()
}
let cleaning
function stopChild(child) {
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
	return new Promise((resolve) => {
		const timer = setTimeout(() => child.kill("SIGKILL"), 2000)
		child.once("exit", () => {
			clearTimeout(timer)
			resolve()
		})
		child.kill("SIGTERM")
	})
}
function cleanup() {
	return (cleaning ??= (async () => {
		await Promise.all([stopChild(watcher), stopChild(client)])
		if (ownsLock) {
			try {
				unlinkSync(ownerFile)
				rmdirSync(lockDir)
			} catch (error) {
				console.error(`watch-lane: could not release lock: ${error.message}`)
			}
			ownsLock = false
		}
	})())
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, async () => {
		await cleanup()
		process.exit(1)
	})
}

async function connect() {
	client = spawn(nodePath, [serverPath], { cwd, stdio: ["pipe", "pipe", "inherit"] })
	recordChildren()
	client.on("error", rejectPending)
	client.stdin.on("error", rejectPending)
	client.on("exit", (code, signal) => rejectPending(new Error(`MCP server exited (${code ?? signal})`)))
	const lines = createInterface({ input: client.stdout })
	lines.on("line", (line) => {
		try {
			const reply = JSON.parse(line)
			const request = pending.get(reply.id)
			if (!request) return
			clearTimeout(request.timer)
			pending.delete(reply.id)
			if (reply.error) request.reject(new Error(`MCP request failed: ${reply.error.message}`))
			else request.resolve(reply.result)
		} catch {
			rejectPending(new Error("Invalid MCP JSON response"))
		}
	})
	let id = 0
	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const requestId = ++id
			const timer = setTimeout(() => {
				pending.delete(requestId)
				reject(new Error(`MCP ${method} timed out after 30 seconds`))
			}, 30_000)
			pending.set(requestId, { resolve, reject, timer })
			client.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n")
		})
	await request("initialize", {
		protocolVersion: "2024-11-05",
		capabilities: {},
		clientInfo: { name: "codex-lane-watch", version: "0.1.0" },
	})
	client.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
	const catalog = await request("tools/list", {})
	const tool = catalog.tools?.find((tool) => tool.name === "send_message_to_thread")
	if (!tool) throw new Error("MCP server does not expose send_message_to_thread")
	return { request, toolName: tool.name }
}

function waitForEvent(env) {
	return new Promise((resolve, reject) => {
		watcher = spawn("bash", [watcherScript, role, ...prs], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "inherit"],
		})
		recordChildren()
		console.log(`monitor_pid=${process.pid} watch_pid=${watcher.pid}`)
		let output = ""
		watcher.stdout.on("data", (chunk) => {
			output += chunk
			if (output.length > 8192) {
				watcher.kill("SIGTERM")
				reject(new Error("Watcher output exceeded event limit"))
			}
		})
		watcher.on("error", reject)
		watcher.on("close", (code) => {
			if (code !== 0) return reject(new Error(`watch-lane exited ${code}`))
			try {
				resolve(validateEvent(output))
			} catch (error) {
				reject(error)
			}
		})
	})
}

try {
	if (probe) {
		await connect()
		console.log(`monitor_pid=${process.pid} probe=ok tool=send_message_to_thread`)
	} else {
		claimLock()
		let event
		try {
			const saved = JSON.parse(readFileSync(eventFile, "utf8"))
			if (saved.role !== role) throw new Error(`Pending event belongs to ${saved.role}; resume that role first`)
			event = validateEvent(saved.event)
			console.log(`monitor_pid=${process.pid} pending_event=${event}`)
		} catch (error) {
			if (error.code !== "ENOENT") throw error
		}
		if (!event) {
			const env = {
				...process.env,
				AGENT_WATCH_LANE_EXCLUDE_PM: "1",
				AGENT_WATCH_LANE_CURSOR_DIR: join(stateDir, `${threadId}.cursors`),
			}
			let botMode = false
			try {
				botMode = !!execFileSync("git", ["config", "--get-regexp", "^agent\\.bot-token-(file|item)$"], {
					cwd,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim()
			} catch (error) {
				if (error.status !== 1) throw error
			}
			if (!env.AGENT_WATCH_LANE_BOT_LOGIN && botMode) {
				env.AGENT_WATCH_LANE_BOT_LOGIN = execFileSync("bgh", ["api", "user", "--jq", ".login"], {
					cwd,
					encoding: "utf8",
					timeout: 30_000,
				}).trim()
				if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(env.AGENT_WATCH_LANE_BOT_LOGIN))
					throw new Error("bgh returned an invalid bot login")
			}
			event = await waitForEvent(env)
			const temporary = `${eventFile}.${process.pid}.tmp`
			writeFileSync(temporary, JSON.stringify({ role, event }) + "\n", { flag: "wx" })
			renameSync(temporary, eventFile)
		}
		const { request, toolName } = await connect()
		const result = await request("tools/call", {
			name: toolName,
			arguments: {
				threadId,
				prompt: `${role} monitor event: ${event}. Read the local status or inbox, assess the event, and continue the current task. Sweep the event before rearming the single-shot monitor.`,
			},
			_meta: { "openai/threadId": threadId },
		})
		if (result?.isError) throw new Error("send_message_to_thread returned an error; inspect the app tool response")
		unlinkSync(eventFile)
		console.log(`notified=${event}`)
	}
} catch (error) {
	console.error(`watch-lane: ${error.message}`)
	process.exitCode = 1
} finally {
	await cleanup()
}
