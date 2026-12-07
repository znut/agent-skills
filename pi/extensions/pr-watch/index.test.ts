import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import prWatch, { discover, findings } from "./index";

const types = new Set(["checks-failure", "changes-requested"]);
const line = (at: string, type: string, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ at, type, ...extra });

describe("pr-watch findings", () => {
	it("reports a wanted type after the session started", () => {
		const text = [
			line("2026-12-02T05:00:00.000Z", "checks-success"),
			line("2026-12-02T05:37:37.797Z", "checks-failure", { sha: "7248437" }),
		].join("\n");

		expect(findings("pr-8318.log", text, { types, since: Date.parse("2026-12-02T04:00:00Z") })).toEqual([
			{
				pr: 8318,
				type: "checks-failure",
				at: Date.parse("2026-12-02T05:37:37.797Z"),
				detail: "",
				key: "8318:checks-failure:7248437",
			},
		]);
	});

	it("ignores events from before the session and types not wanted", () => {
		const text = [
			line("2026-12-01T05:00:00.000Z", "checks-failure"),
			line("2026-12-02T06:00:00.000Z", "merged"),
		].join("\n");

		expect(findings("pr-8318.log", text, { types, since: Date.parse("2026-12-02T04:00:00Z") })).toEqual([]);
	});

	it("carries the actor and the first line of a review body", () => {
		const text = line("2026-12-02T06:10:00.000Z", "changes-requested", {
			actor: "reviewer",
			body: "Body is 17 lines; cap 15\nmore detail",
		});

		expect(findings("pr-99.log", text, { types, since: 0 })[0]?.detail).toBe("reviewer: Body is 17 lines; cap 15");
	});

	it("keeps only the PRs asked for, and skips files that are not PR logs", () => {
		const text = line("2026-12-02T06:10:00.000Z", "checks-failure");
		const only = new Set([8320]);

		expect(findings("pr-8318.log", text, { types, since: 0, only })).toEqual([]);
		expect(findings("pr-8320.log", text, { types, since: 0, only })).toHaveLength(1);
		expect(findings("ci.log", text, { types, since: 0 })).toEqual([]);
	});

	it("gives a repeated state one key so it reports once, and a new sha its own", () => {
		const text = [
			line("2026-12-02T06:00:00.000Z", "checks-failure", { sha: "aaa" }),
			line("2026-12-02T07:00:00.000Z", "checks-failure", { sha: "aaa" }),
			line("2026-12-02T08:00:00.000Z", "checks-failure", { sha: "bbb" }),
		].join("\n");

		expect([...new Set(findings("pr-8318.log", text, { types, since: 0 }).map((f) => f.key))]).toEqual([
			"8318:checks-failure:aaa",
			"8318:checks-failure:bbb",
		]);
	});

	it("skips malformed lines instead of failing", () => {
		const text = ["not json", "", line("2026-12-02T06:10:00.000Z", "checks-failure")].join("\n");

		expect(findings("pr-1.log", text, { types, since: 0 })).toHaveLength(1);
	});
});

it("discovers events from agent.env and honors environment overrides", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pr-watch-"));
	const prior = { AGENT_TOOLS_HOME: process.env.AGENT_TOOLS_HOME, AGENT_STATE_DIR: process.env.AGENT_STATE_DIR, PR_WATCH_DIR: process.env.PR_WATCH_DIR };
	try {
		process.env.AGENT_TOOLS_HOME = dir;
		delete process.env.AGENT_STATE_DIR;
		delete process.env.PR_WATCH_DIR;
		expect(await discover(dir)).toBeUndefined();

		const configured = join(dir, "configured=/gh-status/events");
		const overridden = join(dir, "override/gh-status/events");
		mkdirSync(configured, { recursive: true });
		mkdirSync(overridden, { recursive: true });
		writeFileSync(join(dir, "agent.env"), `# settings\r\nstate_dir=${join(dir, "configured=")}\r\n`);
		expect(await discover(dir)).toBe(configured);

		process.env.AGENT_STATE_DIR = join(dir, "override");
		expect(await discover(dir)).toBe(overridden);
		process.env.PR_WATCH_DIR = configured;
		expect(await discover(dir)).toBe(configured);
	} finally {
		for (const [key, value] of Object.entries(prior)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});


it("reports a timeline finding only to its owning Pi role", async () => {
	const events = mkdtempSync(join(tmpdir(), "pr-watch-owner-"));
	const markers = "/tmp/pi-session-roles";
	const priorDir = process.env.PR_WATCH_DIR;
	const roles = ["pm-cc-platform", "pm-pi-platform"];
	const cleanup: (() => Promise<void>)[] = [];
	const delivered: string[] = [];
	const queried = new Set<string>();
	try {
		process.env.PR_WATCH_DIR = events;
		mkdirSync(markers, { recursive: true });
		for (const role of roles) {
			const id = `${events.split("/").at(-1)}-${role}`;
			const marker = join(markers, id);
			writeFileSync(marker, role);
			const handlers = new Map<string, Function>();
			prWatch({
				on: (type: string, handler: Function) => handlers.set(type, handler),
				registerCommand: () => {},
				exec: async (command: string, args: string[]) => {
					expect([command, ...args]).toEqual(["bgh", "pr", "view", "21", "--json", "labels"]);
					queried.add(role);
					return { code: 0, stdout: '{"labels":[{"name":"role:pm-pi-platform"}]}' };
				},
				sendUserMessage: () => delivered.push(role),
			} as unknown as Parameters<typeof prWatch>[0]);
			cleanup.push(async () => {
				await handlers.get("session_shutdown")?.();
				rmSync(marker, { force: true });
			});
			await handlers.get("session_start")?.({}, { cwd: events, sessionManager: { getSessionId: () => id } });
		}
		writeFileSync(join(events, "pr-21.log"), line(new Date().toISOString(), "changes-requested"));
		for (let i = 0; i < 100 && (queried.size < roles.length || !delivered.length); i++) await Bun.sleep(10);
		expect([...queried].sort()).toEqual(roles);
		expect(delivered).toEqual(["pm-pi-platform"]);
	} finally {
		for (const close of cleanup) await close();
		rmSync(events, { recursive: true, force: true });
		if (priorDir === undefined) delete process.env.PR_WATCH_DIR;
		else process.env.PR_WATCH_DIR = priorDir;
	}
});
