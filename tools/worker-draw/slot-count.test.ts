// Slot counting rule (README §Slots): reviewers never count; liveness = live pid + start time,
// or owner session alive + subagent not finished; marker files never keep a run alive.
import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = import.meta.dir;
const roots: string[] = [];
const sleepers: ChildProcess[] = [];
afterEach(() => {
	for (const child of sleepers.splice(0)) child.kill();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function world() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-count-"));
	roots.push(root);
	const claude = path.join(root, "claude");
	const runtime = path.join(root, "runtime");
	const records = path.join(runtime, "run-records");
	fs.mkdirSync(path.join(claude, "sessions"), { recursive: true });
	fs.mkdirSync(records, { recursive: true });
	fs.writeFileSync(path.join(root, "worker-caps.json"), JSON.stringify({ claude: 2, codex: 2, antigravity: 2, total: 4 }));
	const env = { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: claude, AGENT_TOOLS_HOME: root, AGENT_STATE_DIR: path.join(root, "state"), AGENT_RUNTIME_DIR: runtime };
	const sh = (script: string, ...args: string[]) =>
		spawnSync("bash", ["-c", `source "${here}/state-dir.sh" && source "${here}/worker-caps.sh" && ${script}`, "_", ...args], { env, cwd: root, encoding: "utf8", timeout: 20000 });
	// raw ps output, trailing spaces included: process_matches compares it byte for byte
	const lstart = (pid: number, tz?: string) =>
		spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: tz ? { ...env, TZ: tz } : env, encoding: "utf8" }).stdout;
	const record = (name: string, files: Record<string, string>, dir = records) => {
		const d = path.join(dir, name);
		fs.mkdirSync(d, { recursive: true });
		for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(d, file), body);
		return d;
	};
	const sleeper = () => {
		const child = spawn("sleep", ["60"], { stdio: "ignore" });
		sleepers.push(child);
		return child.pid!;
	};
	const pidRun = (name: string, agent: string, provider: string, pid = sleeper(), extra: Record<string, string> = {}) =>
		record(name, { pid: `${pid}\n`, "pid-start": lstart(pid), agent: `${agent}\n`, provider: `${provider}\n`, ...extra });
	const session = (id: string, alive: boolean) =>
		fs.writeFileSync(path.join(claude, "sessions", `${id}.json`), JSON.stringify({
			sessionId: id, pid: process.pid, procStart: alive ? lstart(process.pid, "UTC").trimEnd() : "Mon Jan  1 00:00:00 2001",
		}));
	const meta = (owner: string, id: string, finished: boolean) => {
		const dir = path.join(claude, "projects", "-repo", owner, "subagents");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: "worker-medium", ...(finished ? { finished: true } : {}) }));
	};
	const native = (name: string, owner: string, id?: string, extra: Record<string, string> = {}) =>
		record(name, { native: JSON.stringify({ agent: "worker-medium" }), "owner-session": `${owner}\n`, ...(id ? { "agent-id": `${id}\n` } : {}), ...extra });
	const live = () => sh(`count_workers && echo "$claude_live $codex_live $total_live"`).stdout.trim();
	return { root, records, sh, record, sleeper, pidRun, session, meta, native, live, lstart };
}

test("reviewers, done, dead, reused-pid, finished and orphaned runs never hold a slot", () => {
	const w = world();
	w.pidRun("claude-reviewer", "reviewer", "claude");
	w.pidRun("gpt-reviewer", "reviewer", "openai");
	// a review-panel child lives outside run-records and reaches the scan only through .external
	const panel = w.pidRun("panel-child", "reviewer", "claude");
	const outside = path.join(w.root, ".review-panel");
	fs.mkdirSync(outside);
	fs.renameSync(panel, path.join(outside, "panel-child"));
	fs.mkdirSync(path.join(w.records, ".external"));
	fs.symlinkSync(path.join(outside, "panel-child"), path.join(w.records, ".external", "panel"));
	w.pidRun("done-worker", "worker", "claude", undefined, { done: "" });
	const exited = spawnSync("true").pid!;
	const dead = w.pidRun("dead-worker", "worker", "openai", exited);
	const reused = w.pidRun("reused-pid", "worker", "claude", process.pid);
	fs.writeFileSync(path.join(reused, "pid-start"), "Mon Jan  1 00:00:00 2001\n");
	w.session("owner", true);
	w.session("ended", false);
	w.meta("owner", "fin", true);
	w.native("finished-native", "owner", "fin");
	w.native("orphan-native", "ended", "orphan");
	w.native("done-native", "owner", "unlinked", { done: "" });
	w.native("unknown-owner", "elsewhere");
	expect(w.live()).toBe("0 0 0");
	for (const d of [dead, reused]) {
		expect(fs.existsSync(path.join(d, "done"))).toBe(true);
		expect(fs.readFileSync(path.join(d, "exit-code"), "utf8")).toBe("137\n");
	}
});

test("live workers count: a pid worker, an unfinished resumed native and a native not yet linked", () => {
	const w = world();
	w.pidRun("gpt-worker", "worker", "openai");
	w.session("owner", true);
	w.meta("owner", "res", false);
	// resumed after a pause: no handback, Claude Code has not marked it finished, stale markers do not matter
	w.native("resumed-native", "owner", "res", { started: "" });
	w.native("just-admitted", "owner");
	expect(w.live()).toBe("2 1 3");
});

test("a queued worker is admitted once a native finishes and frees the slot", async () => {
	const w = world();
	fs.writeFileSync(path.join(w.root, "worker-caps.json"), JSON.stringify({ claude: 1, codex: 2, antigravity: 2, total: 4 }));
	w.session("owner", true);
	w.meta("owner", "busy", false);
	w.native("busy-native", "owner", "busy");
	expect(w.sh(`worker_capacity claude && echo "$busy"`).stdout.trim()).toBe("claude 1/1 busy (machine-wide)");

	w.meta("owner", "busy", true);
	const out = path.join(w.root, "queued");
	fs.mkdirSync(out);
	const script = path.join(w.root, "child.sh");
	const marker = path.join(w.root, "admitted");
	fs.writeFileSync(script, `echo "$1" > "${marker}"\n`);
	const queued = w.sh(`CHILD_OUT="$1"; echo $$ > "$CHILD_OUT/queue-pid"; queued_child_main "$2" claude`, out, script);
	expect(queued.status).toBe(0);
	for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await Bun.sleep(20);
	expect(fs.readFileSync(marker, "utf8")).toBe("_child\n");
	expect(fs.readFileSync(path.join(out, "admission"), "utf8")).toBe("claude 1/1 · total 1/4\n");
	expect(fs.existsSync(path.join(out, "queue-pid"))).toBe(false);
});

test("a native record frees for re-dispatch once its owner session ends, without any marker", () => {
	const w = world();
	w.session("ended", false);
	const d = w.native("orphan", "ended", "x");
	expect(w.sh(`require_free_record "$1"`, d).status).toBe(0);
	w.session("owner", true);
	const busy = w.native("running", "owner", "y");
	expect(w.sh(`require_free_record "$1"`, busy).status).toBe(1);
});

test("optional per-lane cap blocks only that lane and queues until a same-lane worker finishes", async () => {
	const w = world();
	fs.writeFileSync(path.join(w.root, "worker-caps.json"), JSON.stringify({
		claude: 4, codex: 4, antigravity: 2, total: 6, lanes: { platform: 1 },
	}));
	w.session("owner", true);
	w.meta("owner", "plat", false);
	w.native("plat-1", "owner", "plat", { lane: "platform\n" });
	expect(w.sh(`worker_capacity claude owner platform && echo "$busy"`).stdout.trim()).toBe("lane platform 1/1 busy");
	expect(w.sh(`worker_capacity claude owner opd && echo "$busy"`).stdout.trim()).toBe("");

	w.meta("owner", "plat", true);
	const out = path.join(w.root, "queued-plat");
	fs.mkdirSync(out);
	fs.writeFileSync(path.join(out, "lane"), "platform\n");
	const script = path.join(w.root, "child.sh");
	const marker = path.join(w.root, "admitted-plat");
	fs.writeFileSync(script, `echo "$1" > "${marker}"\n`);
	const queued = w.sh(`CHILD_OUT="$1"; echo $$ > "$CHILD_OUT/queue-pid"; queued_child_main "$2" claude`, out, script);
	expect(queued.status).toBe(0);
	for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await Bun.sleep(20);
	expect(fs.readFileSync(marker, "utf8")).toBe("_child\n");
});
