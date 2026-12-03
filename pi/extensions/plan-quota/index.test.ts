import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import extension, {
	agyQuotaPath,
	formatAgyPool,
	parseAgyQuota,
	parseOpenAIHeaders,
	parseOpenAIUsage,
	readAgyQuota,
	roundPct,
} from "./index";

describe("plan quota parsing", () => {
	it("parses OpenAI usage endpoint windows", () => {
		const snapshot = parseOpenAIUsage({
			rate_limit: {
				primary_window: {
					used_percent: 78,
					limit_window_seconds: 18_000,
					reset_at: 1_788_037_911,
				},
				secondary_window: {
					used_percent: 19,
					limit_window_seconds: 604_800,
					reset_at: 1_788_452_665,
				},
			},
		});

		expect(snapshot?.windows.map(({ label, w }) => [label, w.used])).toEqual([
			["5h", 78],
			["wk", 19],
		]);
	});

	it("uses OpenAI response rate-limit headers when available", () => {
		const snapshot = parseOpenAIHeaders({
			"X-Codex-Primary-Used-Percent": "81",
			"X-Codex-Primary-Window-Minutes": "300",
			"X-Codex-Primary-Reset-At": "1788037911",
			"x-codex-secondary-used-percent": "20",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-at": "1788452665",
		});

		expect(snapshot?.windows.map(({ label, w }) => [label, w.used])).toEqual([
			["5h", 81],
			["wk", 20],
		]);
	});
});

describe("antigravity pools from the cache", () => {
	const now = 1_796_298_751;
	const later = now + 3600;

	it("reads the gemini and Claude+GPT pools in that order", () => {
		const pools = parseAgyQuota(
			{
				groups: {
					claude: { five: { used: 0, reset: null }, week: { used: 100, reset: later } },
					gemini: { five: { used: 85.8, reset: later }, week: { used: 47.2, reset: later } },
				},
				at: now,
			},
			now,
		);
		expect(pools).toEqual([
			{ label: "gem", five: { pct: 85.8, reset: later }, week: { pct: 47.2, reset: later } },
			{ label: "agy-c", five: { pct: 0 }, week: { pct: 100, reset: later } },
		]);
	});

	it("reads a cache without groups as the gemini pool", () => {
		expect(parseAgyQuota({ five: { used: 10, reset: later } }, now)).toEqual([
			{ label: "gem", five: { pct: 10, reset: later } },
		]);
		expect(parseAgyQuota({ groups: { claude: { week: { used: 5 } } } }, now)).toEqual([
			{ label: "agy-c", week: { pct: 5 } },
		]);
	});

	it("shows a window whose reset has passed as 0 with no reset", () => {
		expect(
			parseAgyQuota({ groups: { gemini: { five: { used: 90, reset: now - 1 }, week: { used: 40, reset: now } } } }, now),
		).toEqual([{ label: "gem", five: { pct: 0 }, week: { pct: 0 } }]);
	});

	it("skips pools and windows without a used number", () => {
		expect(parseAgyQuota({ groups: { gemini: { five: { reset: later } }, claude: {} } }, now)).toEqual([]);
		expect(parseAgyQuota(null, now)).toEqual([]);
		expect(parseAgyQuota({ groups: { gemini: { five: { used: 7, reset: 1e20 } } } }, now)).toEqual([
			{ label: "gem", five: { pct: 7 } },
		]);
		expect(parseAgyQuota([], now)).toEqual([]);
	});

	it("formats like statusline.sh: printf rounding, hour-only local resets", () => {
		const d = new Date(2026, 0, 3, 15, 30); // Sat 3:30pm local
		const reset = Math.floor(d.getTime() / 1000);
		expect(formatAgyPool({ label: "gem", five: { pct: 85.8, reset }, week: { pct: 47.5, reset } })).toBe(
			"gem 5h:86%(3pm) wk:48%(sat 3pm)",
		);
		expect(formatAgyPool({ label: "agy-c", five: { pct: 0 }, week: { pct: 100 } })).toBe("agy-c 5h:0% wk:100%");
		expect([84.5, 85.5, 2.5, 0.4].map(roundPct)).toEqual([84, 86, 2, 0]);
	});

	it("reads the cache under EZOPD_STATE_DIR and is quiet when it is missing or bad", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
		const file = agyQuotaPath({ EZOPD_STATE_DIR: dir });
		expect(file).toBe(path.join(dir, "providers", "agy-quota.json"));
		expect(readAgyQuota(file, now * 1000)).toEqual([]);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "{not json");
		expect(readAgyQuota(file, now * 1000)).toEqual([]);
		fs.writeFileSync(file, JSON.stringify({ groups: { gemini: { week: { used: 12 } } } }));
		expect(readAgyQuota(file, now * 1000)).toEqual([{ label: "gem", week: { pct: 12 } }]);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("plan-quota extension footer", () => {
	type Handler = (event: any, ctx: any) => unknown;

	function start(stateDir: string) {
		const handlers = new Map<string, Handler>();
		const statuses = new Map<string, string | undefined>();
		const ui = {
			setStatus: (key: string, text?: string) => statuses.set(key, text),
			theme: { fg: (_c: string, t: string) => t },
		};
		const prevDir = process.env.EZOPD_STATE_DIR;
		const prevPoll = process.env.QUOTA_POLL_SECONDS;
		const prevFetch = globalThis.fetch;
		process.env.EZOPD_STATE_DIR = stateDir;
		process.env.QUOTA_POLL_SECONDS = "0";
		globalThis.fetch = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
		extension({ on: (name: string, h: Handler) => handlers.set(name, h) } as any);
		handlers.get("session_start")!({ reason: "startup" }, { mode: "tui", ui });
		const stop = () => {
			handlers.get("session_shutdown")!({ reason: "quit" }, {});
			globalThis.fetch = prevFetch;
			if (prevDir === undefined) delete process.env.EZOPD_STATE_DIR;
			else process.env.EZOPD_STATE_DIR = prevDir;
			if (prevPoll === undefined) delete process.env.QUOTA_POLL_SECONDS;
			else process.env.QUOTA_POLL_SECONDS = prevPoll;
		};
		return { handlers, statuses, stop };
	}

	it("adds gem and agy-c segments from the cache and rereads it after a turn", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-"));
		fs.mkdirSync(path.join(dir, "providers"));
		const file = path.join(dir, "providers", "agy-quota.json");
		const reset = Math.floor(Date.now() / 1000) + 3600;
		fs.writeFileSync(
			file,
			JSON.stringify({ groups: { gemini: { five: { used: 85.8, reset: null } }, claude: { week: { used: 100, reset: null } } } }),
		);
		const { handlers, statuses, stop } = start(dir);
		try {
			expect(statuses.get("plan-quota-agy")).toBe("gem 5h:86% agy-c wk:100%");
			expect(statuses.get("plan-quota")).toBe("oai …");
			fs.writeFileSync(file, JSON.stringify({ groups: { gemini: { week: { used: 3, reset } } } }));
			handlers.get("agent_end")!({}, {});
			expect(statuses.get("plan-quota-agy")).toStartWith("gem wk:3%(");
			fs.rmSync(file);
			handlers.get("agent_end")!({}, {});
			expect(statuses.get("plan-quota-agy")).toBeUndefined();
		} finally {
			stop();
			fs.rmSync(dir, { recursive: true, force: true });
		}
		expect(statuses.get("plan-quota-agy")).toBeUndefined();
	});

	it("sets no agy segment when the cache is missing", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-"));
		const { statuses, stop } = start(dir);
		try {
			expect(statuses.get("plan-quota-agy")).toBeUndefined();
		} finally {
			stop();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
