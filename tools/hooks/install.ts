#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"

type Settings = Record<string, unknown>
type CommandHook = { type: "command"; command: string; timeout: number; statusMessage: string }
type HookGroup = { matcher?: string; hooks: CommandHook[] }
type Hooks = Record<string, HookGroup[]>

const tools = join(import.meta.dir, "..")
const home = homedir()
const piHome = process.env.PI_CODING_AGENT_DIR || join(home, ".pi/agent")
const managedCommands = new Set<string>()
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
function command(runner: string, path: string, statusMessage: string, timeout = 5, args = ""): CommandHook {
	const cmd = `${runner} ${quote(join(tools, path))}${args}`
	managedCommands.add(cmd)
	return { type: "command", command: cmd, timeout, statusMessage }
}
const bashGuard = (name: string) => command("bash", `hooks/${name}.sh`, name)
const modelRuns = (event: string, label = "model-runs") =>
	command("bash", "launchers/model-runs.sh", label, 5, ` ${event}`)
const claude: Hooks = {
	WorktreeCreate: [{ hooks: [command("bash", "launchers/worktree-create.sh", "Creating worktree outside repo", 120)] }],
	PreToolUse: [
		{ matcher: "Bash", hooks: ["reset-guard", "worker-bg-guard", "force-push-guard"].map(bashGuard) },
		{ matcher: "Agent", hooks: [modelRuns("native-prompt", "native-worker-prompt")] },
		{ matcher: "Monitor", hooks: [bashGuard("monitor-loop-guard")] },
	],
	SubagentStart: [{ matcher: "worker-low|worker-medium|worker-high|worker-xhigh", hooks: [modelRuns("subagent-start")] },
		{ matcher: "general-purpose", hooks: [modelRuns("subagent-start")] }],
	SubagentStop: [{ matcher: "worker-low|worker-medium|worker-high|worker-xhigh|reviewer", hooks: [modelRuns("subagent-stop")] },
		{ matcher: "general-purpose", hooks: [modelRuns("subagent-stop")] }],
}
const codexWatchGuard = command("bun --config=/dev/null --no-env-file", "hooks/codex-watch-guard.mjs", "watch-guard", 15)
const codex: Hooks = {
	PreToolUse: [{ matcher: "^Bash$", hooks: ["reset-guard", "force-push-guard"].map(bashGuard) }],
	SubagentStart: [{ hooks: [modelRuns("codex-start")] }],
	SubagentStop: [{ hooks: [modelRuns("codex-stop")] }],
	Stop: [{ hooks: [codexWatchGuard] }],
}
const retiredClaudeCommands = new Set([bashGuard("watch-guard").command, codexWatchGuard.command, modelRuns("session-end").command])

function mergeHooks(settings: Settings, additions: Hooks) {
	const events = settings.hooks ?? {}
	if (typeof events !== "object" || Array.isArray(events)) throw new Error("hooks must be an object")
	const hooks = events as Hooks
	for (const [event, groups] of Object.entries(additions)) {
		const existing = hooks[event] ?? []
		if (!Array.isArray(existing)) throw new Error(`${event} hooks must be an array`)
		for (const { matcher, hooks: commands } of groups) {
			const matching = existing.filter(group => (group.matcher ?? "") === (matcher ?? ""))
			const missing = commands.filter(command => !matching.some(group => group.hooks.some(h => h.command === command.command)))
			if (missing.length) existing.push({ ...(matcher === undefined ? {} : { matcher }), hooks: missing })
		}
		hooks[event] = existing
	}
	settings.hooks = hooks
}

function mergeClaude(settings: Settings) {
	mergeHooks(settings, claude)
	const hooks = settings.hooks as Hooks
	const retired = (group: HookGroup) => group?.hooks?.some(hook => retiredClaudeCommands.has(hook.command))
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups) || !groups.some(retired)) continue
		const kept = groups.flatMap(group => {
			if (!retired(group)) return [group]
			const commands = group.hooks.filter(hook => !retiredClaudeCommands.has(hook.command))
			return commands.length ? [{ ...group, hooks: commands }] : []
		})
		if (kept.length) hooks[event] = kept
		else delete hooks[event]
	}
}

const piWatcher = join(tools, "../pi/extensions/pr-watch/index.ts")

function mergePi(settings: Settings) {
	const extensions = settings.extensions ?? []
	if (!Array.isArray(extensions)) throw new Error("extensions must be an array")
	// An existing installation via Pi's auto-discovered directory already loads it.
	const discovered = join(piHome, "extensions/pr-watch/index.ts")
	try {
		if (realpathSync(discovered) === piWatcher) return
	} catch {}
	if (!extensions.includes(piWatcher)) settings.extensions = [...extensions, piWatcher]
}

function readSettings(path: string) {
	try {
		return readFileSync(path, "utf8")
	} catch (error) {
		if (error.code !== "ENOENT") throw error
		return undefined
	}
}

function diffView(settings: Settings) {
	const view: Settings = {}
	if (settings.hooks) {
		view.hooks = Object.fromEntries(Object.entries(settings.hooks).map(([event, groups]) => [
			event,
			Array.isArray(groups) ? groups.map((group: HookGroup) => {
				return group?.hooks?.some(hook => managedCommands.has(hook.command))
					? { matcher: group.matcher, hooks: group.hooks.map(hook => managedCommands.has(hook.command) ? hook : "[existing hook]") }
					: "[existing hook group]"
			}) : "[existing hook event]",
		]))
	}
	if (Array.isArray(settings.extensions))
		view.extensions = settings.extensions.map(path => path === piWatcher ? path : "[existing extension]")
	return JSON.stringify(view, null, 2) + "\n"
}

function prepare(path: string, merge: (settings: Settings) => void) {
	let mode = 0o600
	try {
		path = realpathSync(path)
		mode = statSync(path).mode & 0o777
	} catch (error) {
		if (error.code !== "ENOENT") throw error
	}
	const before = readSettings(path)
	let settings: Settings
	try {
		settings = before === undefined ? {} : JSON.parse(before)
	} catch {
		throw new Error(`${path}: invalid JSON`)
	}
	if (settings === null || typeof settings !== "object" || Array.isArray(settings))
		throw new Error(`${path}: expected a JSON object`)
	const original = JSON.stringify(settings)
	merge(settings)
	if (original === JSON.stringify(settings)) return
	return {
		path, before, mode,
		after: JSON.stringify(settings, null, 2) + "\n",
		oldView: diffView(JSON.parse(original)),
		newView: diffView(settings),
	}
}

const args = process.argv.slice(2)
const usage = "Usage: bun tools/hooks/install.ts [--apply]"
if (args.length === 1 && args[0] === "--help") {
	console.log(usage)
	process.exit(0)
}
if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
	console.error(usage)
	process.exit(2)
}
const apply = args[0] === "--apply"
const temporary = mkdtempSync(join(tmpdir(), "agent-hooks-"))
try {
	const files = [
		prepare(join(home, ".claude/settings.json"), mergeClaude),
		prepare(join(process.env.CODEX_HOME || join(home, ".codex"), "hooks.json"), settings => mergeHooks(settings, codex)),
		prepare(join(piHome, "settings.json"), mergePi),
	]
	for (const change of files) {
		if (!change) continue
		const { path, before, after, mode, oldView, newView } = change
		const oldFile = join(temporary, "before")
		const newFile = join(temporary, "after")
		writeFileSync(oldFile, oldView, { mode: 0o600 })
		writeFileSync(newFile, newView, { mode: 0o600 })
		const diff = spawnSync("diff", ["-U", "0", "-L", path, "-L", path, oldFile, newFile], { encoding: "utf8" })
		if (diff.status !== 1) throw new Error(diff.stderr || `diff failed for ${path}`)
		process.stdout.write(diff.stdout)
		if (apply) {
			const parent = dirname(path)
			mkdirSync(parent, { recursive: true })
			const staging = mkdtempSync(join(parent, ".agent-hooks-"))
			try {
				const file = join(staging, "settings.json")
				writeFileSync(file, after, { mode })
				if (readSettings(path) !== before) throw new Error(`${path}: settings changed during install`)
				renameSync(file, path)
			} finally {
				rmSync(staging, { recursive: true, force: true })
			}
		}
	}
} catch (error) {
	console.error(`install hooks: ${error.message}`)
	process.exitCode = 1
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
