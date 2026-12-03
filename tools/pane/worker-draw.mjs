import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const drawDir = fileURLToPath(new URL("../worker-draw", import.meta.url))
const config = join(
	process.env.AGENT_TOOLS_HOME ?? join(homedir(), ".config/agent-tools"),
	"config/worker-draw/models.json",
)
const registryPath = process.env.MODELS_JSON || config

export const bandit = await import(pathToFileURL(join(drawDir, "bandit.mjs")).href)
export const registry = JSON.parse(
	readFileSync(existsSync(registryPath) ? registryPath : join(drawDir, "models.example.json"), "utf8"),
)
