/**
 * Bridge to tools/worker-draw (draw.sh, record.sh). Spawns those scripts; the
 * draw, the run records and model-runs.jsonl are theirs, not this extension's.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDrawOutput, type ModelSpec, type Size } from "./engine";

export const TASK_CLASSES = ["docs", "tooling", "ui", "backend", "schema"] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

/** `PI_SUBAGENT_WORKER_DRAW` overrides; else tools/worker-draw next to this repo's pi/ dir (symlinks resolved). */
export function workerDrawDir(): string {
	if (process.env.PI_SUBAGENT_WORKER_DRAW) return process.env.PI_SUBAGENT_WORKER_DRAW;
	const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
	return path.resolve(here, "..", "..", "..", "tools", "worker-draw");
}

function script(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	const r = spawnSync("bash", [path.join(workerDrawDir(), name), ...args], { cwd, env, encoding: "utf-8" });
	if (r.status !== 0) throw new Error(`${name} failed: ${(r.stderr || r.error?.message || "").trim()}`);
	return r.stdout;
}

/** Providers this pi can run, from its logins in ~/.pi/agent/auth.json (contents never printed). */
export function loginProviders(): string[] {
	let auth: Record<string, unknown> = {};
	try {
		auth = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "auth.json"), "utf-8"));
	} catch {}
	const out: string[] = [];
	if (auth.anthropic) out.push("ant");
	if (auth["openai-codex"]) out.push("oai");
	return out;
}

export function drawWorker(cwd: string, taskClass: TaskClass, size: Size): { spec: ModelSpec; why: string } {
	const seed = process.env.PI_SUBAGENT_SEED;
	const env = seed ? { ...process.env, AGENT_DRAW_SEED: seed } : process.env;
	return parseDrawOutput(script("draw.sh", ["--class", taskClass, "--size", size.toLowerCase(), "--providers", loginProviders().join(",")], cwd, env));
}

export function recordDir(cwd: string, name: string): string {
	return script("record.sh", ["path", name], cwd).trim();
}

export function recordStart(
	cwd: string,
	dir: string,
	o: { pid: number; provider: string; role: "worker" | "reviewer"; model: string; effort: string | null; worktree: string },
): void {
	const args = [dir, "--pid", String(o.pid), "--provider", o.provider, "--agent", o.role, "--model", o.model, "--cwd", o.worktree];
	if (o.effort) args.push("--effort", o.effort);
	script("record.sh", args, cwd);
}

export function recordFinish(cwd: string, dir: string, row: Record<string, unknown>): void {
	script("record.sh", ["finish", dir, JSON.stringify(row)], cwd);
}

/** Append one row (a kind:review row) to model-runs.jsonl through record.sh's copied `append`. */
export function recordRow(cwd: string, row: Record<string, unknown>): void {
	script("record.sh", ["append", JSON.stringify(row)], cwd);
}
