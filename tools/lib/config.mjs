import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { expandHome } from "./fs-util.mjs"

// All config + tool output lives OUTSIDE the repo, under $AGENT_TOOLS_HOME
// (default ~/.config/agent-tools), so this repo can be published without
// leaking any operator's real project configs or local var/ output.
export function agentToolsHome() {
	return expandHome(process.env.AGENT_TOOLS_HOME || "~/.config/agent-tools")
}

export function agentEnvPath(env = process.env) {
	return join(env.AGENT_TOOLS_HOME || join(env.HOME || homedir(), ".config/agent-tools"), "agent.env")
}

export function agentSetting(name, env = process.env, key = name) {
	if (env[name]) return env[name]
	let text
	try {
		text = readFileSync(agentEnvPath(env), "utf8")
	} catch {
		return undefined
	}
	const value = text.split("\n").find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).replace(/\r$/, "")
	return value?.replace(/^~\//, () => `${env.HOME || homedir()}/`) || undefined
}

const git = (cwd, ...args) => {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
	} catch {
		return ""
	}
}

export function originRepo(cwd = process.cwd()) {
	return /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(git(cwd, "config", "--get", "remote.origin.url"))?.[1]
}

const toolsHome = env => dirname(agentEnvPath(env))

/** State folders of the repos no config names, under var/repos/. */
export function reposDir(env = process.env) {
	return join(toolsHome(env), "var/repos")
}

/**
 * Each repo has its own state: var/<name> when a config names the repo, else
 * var/repos/<path of its main checkout>. Worktrees share their repo's state.
 * AGENT_STATE_DIR overrides it. Outside a repo it is state_dir in agent.env,
 * else var/default.
 */
export function agentStateDir(env = process.env, cwd = process.cwd()) {
	if (env.AGENT_STATE_DIR) return env.AGENT_STATE_DIR
	const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if (!common) return agentSetting("AGENT_STATE_DIR", env, "state_dir") || join(toolsHome(env), "var/default")
	const primary = basename(common) === ".git" ? dirname(common) : common
	const repo = originRepo(cwd)?.toLowerCase()
	const config = repo && configsIn(join(toolsHome(env), "config")).find(c => `${c?.org}/${c?.repo}`.toLowerCase() === repo)
	const home = env.HOME || homedir()
	const path = primary.startsWith(`${home}/`) ? primary.slice(home.length + 1) : primary.slice(1)
	const state = config ? join(toolsHome(env), "var", config.name) : join(reposDir(env), path.replaceAll("/", "-"))
	try {
		return realpathSync(state)
	} catch {
		return state
	}
}

/** The config whose var/<name> is this state directory, if any. */
export function stateConfig(state) {
	const real = path => {
		try {
			return realpathSync(path)
		} catch {
			return path
		}
	}
	return configsIn(configDir()).find(c => real(varDir(c.name)) === real(state))
}

/** Provider quota belongs to the account, so every repo on the machine shares it. */
export function providersDir(env = process.env) {
	if (env.AGENT_PROVIDERS_DIR) return env.AGENT_PROVIDERS_DIR
	return join(env.AGENT_STATE_DIR || agentSetting("AGENT_STATE_DIR", env, "state_dir") || join(toolsHome(env), "var"), "providers")
}

export function configDir() {
	return join(agentToolsHome(), "config")
}

export function varDir(name) {
	return join(agentToolsHome(), "var", name)
}

export function loadConfig(name) {
	return JSON.parse(readFileSync(join(configDir(), `${name}.json`), "utf8"))
}

/** Every $AGENT_TOOLS_HOME/config/*.json, parsed. Used by the poller to poll every configured repo in one process. */
export function loadAllConfigs(dir = configDir()) {
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
}

function configsIn(dir) {
	try {
		return loadAllConfigs(dir)
	} catch (error) {
		if (error.code === "ENOENT") return []
		throw error
	}
}

function keychainItem(item) {
	return execFileSync("security", ["find-generic-password", "-s", item, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
}

/**
 * The GitHub token for a config. `tokenItem` (a macOS login-keychain service
 * name) wins over `tokenFile`, as in bgh. Throws a message naming the source,
 * never the token. `readItem` is injectable so tests never touch a keychain.
 */
export function readToken(config, readItem = keychainItem) {
	if (config.tokenItem) {
		let token = ""
		try {
			token = readItem(config.tokenItem).trim()
		} catch {}
		if (!token) {
			throw new Error(
				`keychain item not found: ${config.tokenItem} (store it: security add-generic-password -U -s ${config.tokenItem} -a "$USER" -w)`,
			)
		}
		return token
	}
	if (!config.tokenFile) throw new Error(`config ${config.name} sets neither tokenItem nor tokenFile`)
	let token = ""
	try {
		token = readFileSync(expandHome(config.tokenFile), "utf8").trim()
	} catch {}
	if (!token) throw new Error(`token file unreadable or empty: ${config.tokenFile}`)
	return token
}

// state-dir.sh sources these two paths.
if (import.meta.main) {
	console.log(agentStateDir())
	console.log(providersDir())
}
