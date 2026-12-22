import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = import.meta.dir;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worker-draw-"));

function env(state: string, runtime: string, extra: Record<string, string> = {}) {
	return { ...process.env, AGENT_STATE_DIR: state, AGENT_PROVIDERS_DIR: "", AGENT_RUNTIME_DIR: runtime, AGENT_TOOLS_HOME: runtime, ...extra };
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
		expect(lines[1]).toMatch(/^why class=backend size=m tier=small draw=thompson /);
		expect(bash("draw.sh", e, ["--class", "backend", "--size", "m"]).stdout).toBe(a.stdout);
	});

	test("outside a checkout, uses state_dir from agent.env, else the machine default", () => {
		const home = tmp();
		const tools = tmp();
		seedAgyQuota(path.join(home, "state"));
		const e = env("", tools, { HOME: home, AGENT_DRAW_SEED: "abc" });
		const dbPath = () => spawnSync("bun", [path.join(here, "run-db.mjs"), "path"], { cwd: os.tmpdir(), env: e, encoding: "utf-8" }).stdout.trim();
		expect(dbPath()).toBe(path.join(tools, "var/default/worker-draw.db"));
		fs.writeFileSync(path.join(tools, "agent.env"), "state_dir=~/state\n");
		expect(dbPath()).toBe(path.join(home, "state/worker-draw.db"));
		const r = bash("draw.sh", e, ["--class", "tooling", "--size", "s"]);
		expect(r.status).toBe(0);
		expect(r.stdout.split("\n")[0]).toMatch(/^(ant|oai|gem):/);
	});

	test("each repo has its own state; its worktrees share it, a config names it, and quota stays with the machine", () => {
		const home = fs.realpathSync(tmp());
		const tools = path.join(home, "tools");
		fs.mkdirSync(path.join(tools, "config"), { recursive: true });
		fs.writeFileSync(path.join(tools, "agent.env"), "state_dir=~/machine\n");
		fs.writeFileSync(path.join(tools, "config/web.json"), JSON.stringify({ name: "web", org: "Acme", repo: "Website" }));
		const git = (cwd: string, ...args: string[]) =>
			expect(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd }).status).toBe(0);
		const repo = (name: string, origin?: string) => {
			const dir = path.join(home, "src", name);
			fs.mkdirSync(dir, { recursive: true });
			git(dir, "init", "-q");
			git(dir, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "base");
			if (origin) git(dir, "remote", "add", "origin", origin);
			return dir;
		};
		const paths = (cwd: string) => {
			const r = spawnSync("bash", ["-c", 'source "$1" && printf "%s %s" "$AGENT_STATE_DIR" "$AGENT_PROVIDERS_DIR"', "_", path.join(here, "state-dir.sh")], {
				cwd, encoding: "utf-8", env: env("", tmp(), { HOME: home, AGENT_TOOLS_HOME: tools }),
			});
			expect(r.status).toBe(0);
			return r.stdout.split(" ");
		};
		const [web, one, two] = [repo("services", "git@github.com:acme/website.git"), repo("one"), repo("two", "git@github.com:acme/two.git")];
		git(one, "worktree", "add", "-q", "--detach", path.join(home, "one-wt"));
		const quota = path.join(home, "machine/providers");
		expect(paths(web)).toEqual([path.join(tools, "var/web"), quota]);
		expect(paths(one)).toEqual([path.join(tools, "var/repos/src-one"), quota]);
		expect(paths(path.join(home, "one-wt"))).toEqual(paths(one));
		expect(paths(two)).toEqual([path.join(tools, "var/repos/src-two"), quota]);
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

	test("a no-provider draw with --providers ant does not probe agy", () => {
		const state = tmp();
		const shim = tmp();
		const marker = path.join(shim, "agy-ran");
		fs.writeFileSync(path.join(shim, "agy"), `#!/usr/bin/env bash\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
		writeStateFile(state, "providers/native-unavailable.stamp", String(nowSec() + 3600));
		const e = env(state, tmp(), { AGENT_DRAW_SEED: "abc", PATH: `${shim}:${process.env.PATH}` });
		const r = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "ant"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/^error: no provider available: native back at /);
		expect(fs.existsSync(marker)).toBe(false);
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

	test("provider-draw.json max: 0 blocks a provider even when it is the only one left and skips agy probe", () => {
		const state = tmp();
		const tools = tmp();
		const shim = tmp();
		const marker = path.join(shim, "agy-ran");
		fs.writeFileSync(path.join(shim, "agy"), `#!/usr/bin/env bash\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
		writeStateFile(tools, "config/worker-draw/provider-draw.json", JSON.stringify({ ant: {}, oai: { max: 0.5 }, gem: { max: 0 } }));
		const e = env(state, tools, { AGENT_DRAW_SEED: "abc", PATH: `${shim}:${process.env.PATH}` });

		// Single-provider draw for a max:0 provider must fail and never probe agy
		const solo = bash("draw.sh", e, ["--class", "backend", "--size", "m", "--providers", "gem"]);
		expect(solo.status).not.toBe(0);
		expect(solo.stderr).toMatch(/no provider available/);
		expect(fs.existsSync(marker)).toBe(false);

		// Multi-provider draw never picks gem and never probes agy
		const multi = bash("draw.sh", e, ["--class", "backend", "--size", "m"]);
		expect(multi.status).toBe(0);
		expect(multi.stdout).not.toMatch(/^gem:/);
		expect(fs.existsSync(marker)).toBe(false);

		// provider_draw_weights respects max:0 even with 1 provider argument
		const w = spawnSync("bash", ["-c", `source "${path.join(here, "provider-quota.sh")}"; provider_draw_weights agy`], { env: e, encoding: "utf-8" });
		expect(w.status).toBe(0);
		expect(JSON.parse(w.stdout)).toEqual({ gem: 0 });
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
		seedAgyQuota(state);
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

describe("bandit.mjs scores", () => {
	test("scores each branch once from the database and shrinks an unseen cell to Beta(1.5, 1.5)", () => {
		const state = tmp();
		const e = env(state, tmp());
		const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
		const cell = { provider: "ant", model: "m", effort: "high" };
		const run = (branch: string, extra: object = {}) => ({ kind: "run", ts: ago(30), role: "worker", ...cell, branch, task_class: "tooling", task_size: "s", status: "finished", wall_s: 600, cost_usd: 1, ...extra });
		const event = (kind: string, branch: string, extra: object = {}) => ({ kind, ts: ago(20), branch, ...extra });
		const rows = [
			run("pass"), event("review", "pass", { blocks: 0 }),
			run("one-block"), event("review", "one-block", { blocks: 1 }), event("codex_finding", "one-block", { severity: "P2" }),
			run("bounced"), event("review", "bounced", { blocks: 0 }), event("tl_return", "bounced", { reason: "bounce" }),
			run("merged"), event("pr_merged", "merged"), event("po_rework", "merged"),
			run("pending"),
			run("quota"), run("quota", { continues: "quota", reason: "quota", ts: ago(25) }), event("review", "quota", { blocks: 0 }),
			run("asked", { question: true }), event("review", "asked", { blocks: 0 }),
		];
		const append = spawnSync("bun", [path.join(here, "run-db.mjs"), "append"], { env: e, input: rows.map((r) => JSON.stringify(r)).join("\n") });
		expect(append.status).toBe(0);
		const r = spawnSync("bun", [path.join(here, "bandit.mjs"), "scores", "--class", "tooling", "--size", "m", "ant:m@high", "oai:new@low"], { env: e, encoding: "utf-8" });
		expect(r.status).toBe(0);
		const byCell = Object.fromEntries(r.stdout.trim().split("\n").map((line) => line.split("\t")).map(([c, level, count, a, b, relCost, relWall]) => [c, { level, count: Number(count), a: Number(a), b: Number(b), relCost, relWall }]));
		expect(byCell["ant:m@high"]).toMatchObject({ level: "bucket", count: 4, relCost: "1.00", relWall: "1.00" });
		expect(byCell["ant:m@high"].a).toBeCloseTo(3.5, 1);
		expect(byCell["ant:m@high"].b).toBeCloseTo(3.5, 1);
		expect(byCell["oai:new@low"]).toEqual({ level: "bucket", count: 0, a: 1.5, b: 1.5, relCost: "1.00", relWall: "1.00" });
	});

	test("penalizes recent wall-time spikes via 3d wall decay and scores unshipped runs after 4h", () => {
		const state = tmp();
		const e = env(state, tmp());
		const agoH = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
		const slow = { provider: "ant", model: "slow", effort: "medium" };
		const fast = { provider: "oai", model: "fast", effort: "high" };
		const rows = [
			{ kind: "run", ts: agoH(24 * 10), role: "worker", ...slow, branch: "old-fast", task_class: "backend", task_size: "m", status: "finished", wall_s: 600, cost_usd: 1 },
			{ kind: "review", ts: agoH(24 * 10 - 1), branch: "old-fast", blocks: 0 },
			{ kind: "run", ts: agoH(1), role: "worker", ...slow, branch: "recent-slow-pending", task_class: "backend", task_size: "m", status: "finished", wall_s: 3000, cost_usd: 1 },
			{ kind: "run", ts: agoH(6), role: "worker", ...slow, branch: "stalled-6h", task_class: "backend", task_size: "m", status: "finished", wall_s: 2400, cost_usd: 1 },
			{ kind: "run", ts: agoH(2), role: "worker", ...fast, branch: "fast-pass", task_class: "backend", task_size: "m", status: "finished", wall_s: 600, cost_usd: 1 },
			{ kind: "review", ts: agoH(1), branch: "fast-pass", blocks: 0 },
		];
		const append = spawnSync("bun", [path.join(here, "run-db.mjs"), "append"], { env: e, input: rows.map((r) => JSON.stringify(r)).join("\n") });
		expect(append.status).toBe(0);
		const r = spawnSync("bun", [path.join(here, "bandit.mjs"), "scores", "--class", "backend", "--size", "m", "ant:slow@medium", "oai:fast@high"], { env: e, encoding: "utf-8" });
		expect(r.status).toBe(0);
		const byCell = Object.fromEntries(r.stdout.trim().split("\n").map((line) => line.split("\t")).map(([c, , count, a, b, , relWall]) => [c, { count: Number(count), a: Number(a), b: Number(b), relWall: Number(relWall) }]));
		expect(byCell["ant:slow@medium"].count).toBe(2);
		expect(byCell["ant:slow@medium"].relWall).toBeGreaterThanOrEqual(4);
		expect(byCell["oai:fast@high"].relWall).toBeCloseTo(1, 1);
	});

	test("caps resumed same-run_id wall_s by elapsed ts_ms instead of double-counting deferred attachment timestamps", async () => {
		const { branchScore } = await import(path.join(here, "score.mjs"));
		const t0 = Date.now() - 60_000;
		const runs = [
			{ role: "worker", provider: "ant", model: "m", effort: "high", run_id: "r1", task_size: "m", status: "finished", wall_s: 2600, ts_ms: t0 },
			{ role: "worker", provider: "ant", model: "m", effort: "high", run_id: "r1", task_size: "m", status: "finished", wall_s: 3400, ts_ms: t0 + 15_000 },
		];
		const events = [{ kind: "review", blocks: 0, ts_ms: t0 + 20_000 }];
		const out = branchScore(runs, events, Date.now());
		expect(out.wall).toBe(2615);
		expect(out.y).toBe(1);
		expect(out.reason).toBe("pass");
	});
});

describe("sync-github.mjs", () => {
	test("parses Codex P0/P1/P2 badges and syncs merged PRs + findings idempotently", async () => {
		const { parseCodexSeverity, syncGithub } = await import(path.join(here, "sync-github.mjs"));
		expect(parseCodexSeverity("**![P1 Badge](https://img.shields.io/badge/P1-orange)** Fix bug")).toBe("P1");
		expect(parseCodexSeverity("**![P2 Badge](https://img.shields.io/badge/P2-yellow)** Edge case")).toBe("P2");
		expect(parseCodexSeverity("P0 critical data loss")).toBe("P0");
		expect(parseCodexSeverity("Looks good to me")).toBeNull();

		const state = tmp();
		const now = Date.now();
		const mergedPrs = [
			{ number: 101, merged_at: new Date(now - 60_000).toISOString(), head: { ref: "feat/999-a", sha: "aaa" } },
			{ number: 102, merged_at: null, head: { ref: "feat/unmerged", sha: "bbb" } },
		];
		const codexComments = [
			{
				id: 5001,
				created_at: new Date(now - 30_000).toISOString(),
				user: { login: "chatgpt-codex-connector[bot]" },
				pull_request_url: "https://api.github.com/repos/org/repo/pulls/101",
				original_commit_id: "aaa",
				body: "**![P2 Badge](x)** Minor bug",
			},
			{
				id: 5002,
				created_at: new Date(now - 20_000).toISOString(),
				user: { login: "human" },
				pull_request_url: "https://api.github.com/repos/org/repo/pulls/101",
				body: "P1 from human should be ignored",
			},
		];
		const first = syncGithub({
			stateDir: state,
			fullRepo: "org/repo",
			days: 7,
			now,
			fetchPrs: () => mergedPrs,
			fetchComments: () => codexComments,
		});
		expect(first).toEqual({ skipped: false, merged: 1, findings: 1 });

		const second = syncGithub({
			stateDir: state,
			fullRepo: "org/repo",
			days: 7,
			now: now + 1000,
			fetchPrs: () => mergedPrs,
			fetchComments: () => codexComments,
		});
		expect(second).toEqual({ skipped: false, merged: 0, findings: 0 });

		const throttled = syncGithub({
			stateDir: state,
			fullRepo: "org/repo",
			days: 7,
			minIntervalSec: 300,
			now: now + 10_000,
			fetchPrs: () => { throw new Error("should not fetch while throttled"); },
			fetchComments: () => [],
		});
		expect(throttled).toEqual({ skipped: true, merged: 0, findings: 0 });
	});
});

describe("run-db.mjs", () => {
	const { Database } = require("bun:sqlite");
	const query = (state: string, sql: string) => {
		const db = new Database(path.join(state, "worker-draw.db"), { readonly: true });
		try {
			return db.query(sql).all();
		} finally {
			db.close();
		}
	};
	const run = { kind: "run", ts: "2026-12-01T10:00:00.000Z", role: "worker", agent: "worker-high", provider: "ant", model: "m", effort: "high", run_id: "s1", branch: "feat/1-x", task: "1-x", task_class: "backend", task_size: "s", status: "finished", question: false, tokens_cache_write: 5, tokens_cache_write_1h: 2, draw_weights: { a: 1 } };

	test("record.sh append writes the row to the log and the database; a run_revision updates the run in both readers' terms", () => {
		const state = tmp();
		const e = env(state, tmp());
		const line = JSON.stringify(run);
		expect(bash("record.sh", e, ["append", line]).status).toBe(0);
		expect(bash("record.sh", e, ["append", "--handoffs", JSON.stringify({ ...run, run_id: "s2", continues: "feat/1-x", reason: "block" })]).status).toBe(0);
		expect(bash("record.sh", e, ["append", JSON.stringify({ kind: "review", ts: "2026-12-01T11:00:00Z", branch: "feat/1-x", sha: "abc", blocks: 1, rounds: 2, diff: { files: 1, insertions: 3, deletions: 4 } })]).status).toBe(0);
		const revision = JSON.stringify({ kind: "run_revision", task: "1-x", ts: run.ts, run_id: "s1", unscored: true });
		expect(bash("record.sh", e, ["append", revision]).status).toBe(0);
		expect(fs.readFileSync(path.join(state, "model-runs.jsonl"), "utf-8").split("\n").filter(Boolean)).toHaveLength(3);
		expect(query(state, "SELECT run_id, ts_ms, repo, branch, role, status, unscored, continues, handoff_reason, tokens_cache_w, draw_weights FROM runs ORDER BY id")).toEqual([
			{ run_id: "s1", ts_ms: Date.parse(run.ts), repo: "", branch: "feat/1-x", role: "worker", status: "finished", unscored: 1, continues: null, handoff_reason: null, tokens_cache_w: 7, draw_weights: '{"a":1}' },
			{ run_id: "s2", ts_ms: Date.parse(run.ts), repo: "", branch: "feat/1-x", role: "worker", status: "finished", unscored: 0, continues: "feat/1-x", handoff_reason: "block", tokens_cache_w: 7, draw_weights: '{"a":1}' },
		]);
		expect(query(state, "SELECT kind, sha, blocks, rounds, diff_ins, diff_del FROM branch_events")).toEqual([{ kind: "review", sha: "abc", blocks: 1, rounds: 2, diff_ins: 3, diff_del: 4 }]);
	});

	test("import rebuilds from both logs, gives the same rows when run again, and says what it left out", () => {
		const state = tmp();
		writeStateFile(state, "model-runs.jsonl", [
			JSON.stringify(run),
			JSON.stringify({ ...run, ts: "2026-12-01T10:05:00Z", task_class: "unknown" }),
			"{not json",
			JSON.stringify({ kind: "mystery", ts: run.ts }),
			JSON.stringify({ kind: "tl_return", ts: "2026-12-01T12:00:00Z", branch: "feat/1-x", reason: "bounce" }),
			JSON.stringify({ kind: "run_revision", task: "1-x", ts: run.ts, run_id: "s1", unscored: true }),
		].join("\n") + "\n");
		writeStateFile(state, "model-runs-handoffs.jsonl", JSON.stringify({ ...run, run_id: "s2" }) + "\n");
		const e = env(state, tmp());
		const imp = () => spawnSync("bun", [path.join(here, "run-db.mjs"), "import"], { env: e, encoding: "utf-8" });
		const first = imp();
		expect(first.status).toBe(0);
		const report = JSON.parse(first.stdout);
		expect(report).toMatchObject({ runs: 3, events: 1, revisions: 1, unmatched: 0, runRows: 3, eventRows: 1, skipped: { "bad JSON": 1, "kind mystery": 1 }, coerced: { "task_class unknown -> null": 1 } });
		expect(report.files["model-runs.jsonl"].lines).toBe(6);
		expect(JSON.parse(imp().stdout)).toEqual(report);
		expect(query(state, "SELECT run_id, task_class, unscored FROM runs ORDER BY id")).toEqual([
			{ run_id: "s1", task_class: "backend", unscored: 1 },
			{ run_id: "s1", task_class: null, unscored: 0 },
			{ run_id: "s2", task_class: "backend", unscored: 0 },
		]);
		expect(spawnSync("bun", [path.join(here, "run-db.mjs"), "append"], { env: e, input: JSON.stringify({ ...run, ts: "2027-01-01T00:00:00Z" }) }).status).toBe(0);
		fs.writeFileSync(path.join(state, "model-runs.jsonl"), "");
		const refused = imp();
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(/has rows newer than the logs/);
		expect(query(state, "SELECT COUNT(*) AS n FROM runs")).toEqual([{ n: 4 }]);
	});
});
