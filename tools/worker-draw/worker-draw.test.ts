import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = import.meta.dir;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worker-draw-"));

function env(state: string, runtime: string, extra: Record<string, string> = {}) {
	return { ...process.env, AGENT_STATE_DIR: state, AGENT_RUNTIME_DIR: runtime, AGENT_TOOLS_HOME: runtime, ...extra };
}

const bash = (script: string, e: NodeJS.ProcessEnv, args: string[] = []) =>
	spawnSync("bash", [path.join(here, script), ...args], { env: e, cwd: os.tmpdir(), encoding: "utf-8" });

const nowSec = () => Math.floor(Date.now() / 1000);

function writeStateFile(state: string, rel: string, content: string, mtimeSec?: number) {
	const file = path.join(state, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	if (mtimeSec !== undefined) fs.utimesSync(file, mtimeSec, mtimeSec);
	return file;
}

function seedAgyQuota(state: string, overrides: Record<string, unknown> = {}) {
	const now = nowSec();
	const payload = {
		at: now,
		groups: {
			gemini: { five: { used: 10, reset: now + 3600 }, week: { used: 20, reset: now + 86400 } },
			claude: { five: { used: 10, reset: now + 3600 }, week: { used: 20, reset: now + 86400 } },
		},
		...overrides,
	};
	return writeStateFile(state, "providers/agy-quota.json", JSON.stringify(payload));
}

describe("draw.sh", () => {
	test("prints the cell on line 1 and the why on line 2, same for the same seed", () => {
		const state = tmp();
		seedAgyQuota(state);
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const a = bash("draw.sh", e, ["--class", "backend", "--size", "m"]);
		expect(a.status).toBe(0);
		const lines = a.stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^(ant|oai|gem):[^@\s]+@(low|medium|high|xhigh)$/);
		expect(lines[1]).toMatch(/^why class=backend size=m draw=flat /);
		expect(bash("draw.sh", e, ["--class", "backend", "--size", "m"]).stdout).toBe(a.stdout);
	});

	test("reads state_dir from agent.env when AGENT_STATE_DIR is unset, and stops naming the file without it", () => {
		const home = tmp();
		const tools = tmp();
		seedAgyQuota(path.join(home, "state"));
		const e = env("", tools, { HOME: home, AGENT_DRAW_SEED: "abc" });
		const missing = bash("draw.sh", e, ["--class", "tooling", "--size", "s"]);
		expect(missing.status).not.toBe(0);
		expect(missing.stderr.trim()).toBe(`state-dir: set state_dir in ${tools}/agent.env (see tools/worker-draw/README.md §Env)`);
		fs.writeFileSync(path.join(tools, "agent.env"), "state_dir=~/state\n");
		const r = bash("draw.sh", e, ["--class", "tooling", "--size", "s"]);
		expect(r.status).toBe(0);
		expect(r.stdout.split("\n")[0]).toMatch(/^(ant|oai|gem):/);
	});

	test("rejects a class it does not know", () => {
		const r = bash("draw.sh", env(tmp(), tmp()), ["--class", "nope", "--size", "m"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/--class must be/);
	});
});

describe("draw.sh --providers", () => {
	test("only listed providers are drawn", () => {
		const state = tmp();
		seedAgyQuota(state);
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const a = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant"]);
		expect(a.status).toBe(0);
		expect(a.stdout.startsWith("ant:")).toBe(true);
		const o = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "oai"]);
		expect(o.status).toBe(0);
		expect(o.stdout.startsWith("oai:")).toBe(true);
		const g = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "gem"]);
		expect(g.status).toBe(0);
		expect(g.stdout.startsWith("gem:")).toBe(true);
		const noGem = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant,oai"]);
		expect(noGem.status).toBe(0);
		expect(noGem.stdout).toMatch(/^(ant|oai):/);
	});

	test("gem respects quota groups and cell skips", () => {
		const state = tmp();
		const now = nowSec();
		seedAgyQuota(state, {
			groups: {
				gemini: { five: { used: 10, reset: now + 3600 }, week: { used: 20, reset: now + 86400 } },
				claude: { five: { used: 0, reset: null }, week: { used: 100, reset: now + 3600 } },
			},
		});
		for (const effort of ["low", "medium", "high"]) {
			writeStateFile(state, `providers/cell-skips/gemini-4-hydrogen@${effort}`, String(now + 3600));
		}
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const r = bash("draw.sh", e, ["--class", "backend", "--size", "s", "--providers", "gem"]);
		expect(r.status).toBe(0);
		expect(r.stdout.split("\n")[0]).toBe("gem:gemini-4-hydrogen@xhigh");
	});
});

describe("quota recovery", () => {
	test("recovers an active stamp when a newer quota snapshot shows headroom", () => {
		const state = tmp();
		const now = nowSec();
		writeStateFile(state, "providers/native-unavailable.stamp", String(now + 3600), now - 120);
		writeStateFile(
			state,
			"providers/claude-quota.json",
			JSON.stringify({ at: now, five_hour: { used_percentage: 25, resets_at: now + 3600 }, seven_day: { used_percentage: 40, resets_at: now + 86400 } }),
		);
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const recovered = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant"]);
		expect(recovered.status).toBe(0);
		expect(recovered.stdout.startsWith("ant:")).toBe(true);

		writeStateFile(
			state,
			"providers/claude-quota.json",
			JSON.stringify({ at: now - 240, five_hour: { used_percentage: 25, resets_at: now + 3600 }, seven_day: { used_percentage: 40, resets_at: now + 86400 } }),
		);
		const stale = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant"]);
		expect(stale.status).not.toBe(0);
		expect(stale.stderr).toMatch(/no provider available/);
	});

	test("recovers agy stamp per group only when headroom is restored", () => {
		const state = tmp();
		const now = nowSec();
		writeStateFile(state, "providers/agy-unavailable.stamp", String(now + 3600), now - 120);
		seedAgyQuota(state, {
			at: now,
			groups: {
				gemini: { five: { used: 15, reset: now + 3600 }, week: { used: 30, reset: now + 86400 } },
				claude: { five: { used: 95, reset: now + 3600 }, week: { used: 50, reset: now + 86400 } },
			},
		});
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc" });
		const r = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "gem"]);
		expect(r.status).toBe(0);
		expect(r.stdout.split("\n")[0]).toMatch(/^gem:gemini-4-hydrogen@/);
	});
});

describe("provider-quota.mjs", () => {
	test("stores an unused agy pool with an epoch-0 reset as 0% and no reset", () => {
		const state = tmp();
		const bin = tmp();
		const bucket = (window: string, remaining: number, reset: string) => ({ window, remaining_fraction: remaining, reset_time: reset });
		const usage = {
			command: {
				data: {
					groups: [
						{ name: "Gemini Models", buckets: [bucket("5h", 0.5, "2099-01-01T00:00:00Z"), bucket("weekly", 0.8, "2099-01-02T00:00:00Z")] },
						{ name: "Claude and GPT models", buckets: [bucket("5h", 1, "1970-01-01T00:00:00Z"), bucket("weekly", 1, "1970-01-01T00:00:00Z")] },
					],
				},
			},
		};
		fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\ncat <<'J'\n${JSON.stringify(usage)}\nJ\n`, { mode: 0o755 });
		const r = spawnSync("bun", [path.join(here, "provider-quota.mjs"), "agy"], {
			env: env(state, tmp(), { PATH: `${bin}:${process.env.PATH}` }),
			cwd: os.tmpdir(),
			encoding: "utf-8",
		});
		expect(r.status).toBe(0);
		const cached = JSON.parse(fs.readFileSync(path.join(state, "providers/agy-quota.json"), "utf-8"));
		expect(cached.groups.claude).toEqual({ five: { used: 0, reset: null }, week: { used: 0, reset: null } });
		expect(cached.groups.gemini.five.used).toBe(50);
	});

	test("drops an agy pool whose reset_time cannot be read", () => {
		const state = tmp();
		const bin = tmp();
		const bucket = (window: string, reset: string) => ({ window, remaining_fraction: 0.5, reset_time: reset });
		const usage = {
			command: {
				data: {
					groups: [
						{ name: "Gemini Models", buckets: [bucket("5h", "2099-01-01T00:00:00Z"), bucket("weekly", "2099-01-02T00:00:00Z")] },
						{ name: "Claude and GPT models", buckets: [bucket("5h", "invalid"), bucket("weekly", "invalid")] },
					],
				},
			},
		};
		fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\ncat <<'J'\n${JSON.stringify(usage)}\nJ\n`, { mode: 0o755 });
		const r = spawnSync("bun", [path.join(here, "provider-quota.mjs"), "agy"], {
			env: env(state, tmp(), { PATH: `${bin}:${process.env.PATH}` }),
			cwd: os.tmpdir(),
			encoding: "utf-8",
		});
		expect(r.status).toBe(0);
		const cached = JSON.parse(fs.readFileSync(path.join(state, "providers/agy-quota.json"), "utf-8"));
		expect(cached.groups.claude).toBeUndefined();
		expect(cached.groups.gemini.five.used).toBe(50);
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

	test("append and finish add the repo of the cwd's GitHub origin to a row without one", () => {
		const state = tmp();
		const repo = tmp();
		spawnSync("git", ["init", "-q", repo]);
		spawnSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/widgets.git"]);
		const run = (args: string[]) => spawnSync("bash", [path.join(here, "record.sh"), ...args], { env: env(state, tmp()), cwd: repo, encoding: "utf-8" });
		expect(run(["append", '{"kind":"review"}']).status).toBe(0);
		expect(run(["append", '{"kind":"review","repo":"other"}']).status).toBe(0);
		const dir = path.join(tmp(), "r");
		fs.mkdirSync(dir);
		expect(run(["finish", dir, '{"kind":"run"}']).status).toBe(0);
		expect(fs.readFileSync(path.join(state, "model-runs.jsonl"), "utf-8")).toBe(
			'{"kind":"review","repo":"widgets"}\n{"kind":"review","repo":"other"}\n{"kind":"run","repo":"widgets"}\n',
		);
	});

	const live = (e: NodeJS.ProcessEnv) =>
		spawnSync("bash", ["-c", `source "${here}/state-dir.sh"; source "${here}/worker-caps.sh"; count_workers; echo "$claude_live"`], { env: e, cwd: os.tmpdir(), encoding: "utf-8" }).stdout.trim();

	test("record.sh uses the generic runtime default and accepts a runtime override", () => {
		const state = tmp();
		const runtime = tmp();
		const e = env(state, "", { TMPDIR: runtime + "/" });
		const run = (overrides: Record<string, string>) => bash("record.sh", { ...e, ...overrides }, ["path", "worker"]).stdout.trim();
		expect(run({})).toBe(path.join(runtime, "agent-tools/run-records/worker"));
		expect(run({ AGENT_RUNTIME_DIR: runtime })).toBe(path.join(runtime, "run-records/worker"));
	});

	test("state-dir exports the derived paths", () => {
		const state = tmp();
		const runtime = tmp();
		const result = spawnSync("bash", ["-euc", `
			source "$1"
			for suffix in STATE_DIR WORKTREES_DIR GH_STATUS_DIR RUNTIME_DIR SESSION_BUS_DIR SELF_EVENTS_DIR; do
				generic=AGENT_$suffix
				[ -n "\${!generic}" ] || exit 1
			done
			printf '%s\n' "$AGENT_WORKTREES_DIR"
		`, "bash", path.join(here, "state-dir.sh")], { env: env(state, runtime, { AGENT_WORKTREES_DIR: state }), encoding: "utf8" });
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe(state);
	});

	test("start writes a record worker-caps counts under a set runtime; finish appends the row once and marks done", () => {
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
