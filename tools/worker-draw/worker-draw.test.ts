import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = import.meta.dir;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worker-draw-"));

function env(state: string, runtime: string, extra: Record<string, string> = {}) {
	return { ...process.env, AGENT_STATE_DIR: state, EZOPD_STATE_DIR: "", EZOPD_RUNTIME_DIR: runtime, AGENT_TOOLS_HOME: runtime, ...extra };
}

const bash = (script: string, e: NodeJS.ProcessEnv, args: string[] = []) =>
	spawnSync("bash", [path.join(here, script), ...args], { env: e, cwd: os.tmpdir(), encoding: "utf-8" });

describe("draw.sh", () => {
	test("prints the cell on line 1 and the why on line 2, same for the same seed", () => {
		const state = tmp();
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const a = bash("draw.sh", e, ["--class", "backend", "--size", "m"]);
		expect(a.status).toBe(0);
		const lines = a.stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^(ant|oai):[^@\s]+@(low|medium|high|xhigh)$/);
		expect(lines[1]).toMatch(/^why class=backend size=m draw=flat /);
		expect(bash("draw.sh", e, ["--class", "backend", "--size", "m"]).stdout).toBe(a.stdout);
	});

	test("rejects a class it does not know", () => {
		const r = bash("draw.sh", env(tmp(), tmp()), ["--class", "nope", "--size", "m"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/--class must be/);
	});
});

describe("draw.sh --providers", () => {
	test("only listed providers are drawn", () => {
		const e = env(tmp(), tmp(), { AGENT_DRAW_SEED: "abc" });
		const a = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant"]);
		expect(a.status).toBe(0);
		expect(a.stdout.startsWith("ant:")).toBe(true);
		const o = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "oai"]);
		expect(o.stdout.startsWith("oai:")).toBe(true);
	});
});

describe("record.sh", () => {
	test("append writes one JSON row to model-runs.jsonl", () => {
		const state = tmp();
		const r = bash("record.sh", env(state, tmp()), ["append", '{"kind":"review","blocks":0}']);
		expect(r.status).toBe(0);
		expect(fs.readFileSync(path.join(state, "model-runs.jsonl"), "utf-8")).toBe('{"kind":"review","blocks":0}\n');
		expect(bash("record.sh", env(state, tmp()), ["append", "nope"]).status).not.toBe(0);
	});

	const live = (e: NodeJS.ProcessEnv) =>
		spawnSync("bash", ["-c", `source "${here}/state-dir.sh"; source "${here}/worker-caps.sh"; count_workers; echo "$claude_live"`], { env: e, cwd: os.tmpdir(), encoding: "utf-8" }).stdout.trim();

	test("start writes a record worker-caps counts; finish appends the row once and marks done", () => {
		const state = tmp();
		const e = env(state, tmp());
		const child = spawn("sleep", ["30"]);
		try {
			const dir = bash("record.sh", e, ["path", "t1"]).stdout.trim();
			const r = bash("record.sh", e, [dir, "--pid", String(child.pid), "--provider", "claude", "--agent", "worker", "--model", "m", "--effort", "high"]);
			expect(r.status).toBe(0);
			for (const f of ["pid", "pid-start", "provider", "agent", "start-epoch"]) expect(fs.existsSync(path.join(dir, f))).toBe(true);
			expect(fs.readFileSync(path.join(dir, "agent"), "utf-8")).toBe("worker\n");
			expect(live(e)).toBe("1");

			const row = '{"kind":"run","role":"worker","exit":0}';
			expect(bash("record.sh", e, ["finish", dir, row]).status).toBe(0);
			expect(bash("record.sh", e, ["finish", dir, row]).status).toBe(0);
			expect(fs.readFileSync(path.join(state, "model-runs.jsonl"), "utf-8")).toBe(`${row}\n`);
			expect(fs.existsSync(path.join(dir, "done"))).toBe(true);
			expect(live(e)).toBe("0");
		} finally {
			child.kill();
		}
	});

	test("a record whose pid is dead is released by worker-caps", () => {
		const e = env(tmp(), tmp());
		const dir = bash("record.sh", e, ["path", "t2"]).stdout.trim();
		const dead = spawnSync("true");
		expect(bash("record.sh", e, [dir, "--pid", String(999999), "--provider", "openai", "--agent", "worker"]).status).toBe(0);
		expect(dead.status).toBe(0);
		expect(live(e)).toBe("0");
		expect(fs.readFileSync(path.join(dir, "exit-code"), "utf-8")).toBe("137\n");
		expect(fs.existsSync(path.join(dir, "done"))).toBe(true);
	});

	test("rejects a bad provider", () => {
		const e = env(tmp(), tmp());
		const r = bash("record.sh", e, [path.join(tmp(), "x"), "--pid", "1", "--provider", "nope", "--agent", "worker"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/--provider must be/);
	});
});
