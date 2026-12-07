/**
 * pi plan-quota extension
 *
 * Polls the OpenAI Codex plan-usage endpoint and shows one persistent footer
 * segment:
 *
 *   oai 5h:78%(1:32am) wk:19%(tue 12:04am)
 *
 * % = used, reset times in local tz. The segment turns warning-colored when a
 * window has <=15% left. Polls every QUOTA_POLL_SECONDS (default 60) plus a
 * throttled refresh after each agent turn.
 *
 * It also shows the Antigravity gemini and Claude+GPT pools from the draw's
 * cached snapshot, as ~/.claude/hooks/statusline.sh does, with no network:
 *
 *   gem 5h:86%(3pm) wk:47%(sat 3pm) agy-c wk:100%(sat 5am)
 *
 * The cache is <state dir>/providers/agy-quota.json: $AGENT_STATE_DIR, else
 * state_dir in agent.env, else ~/.local/state/agent-tools. A missing or
 * unreadable cache shows nothing.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentStateDir } from "../../../tools/lib/config.mjs";

const STATUS_KEY = "plan-quota";
const OPENAI_USAGES_URL = "https://chatgpt.com/backend-api/wham/usage";
const FETCH_TIMEOUT_MS = 10_000;
const TURN_REFRESH_MIN_MS = 20_000;
const AGY_STATUS_KEY = "plan-quota-agy";
const AGY_REREAD_MS = 30_000;

interface QuotaWindow {
	used: number;
	limit: number;
	resetTime?: string;
}

export interface QuotaSnapshot {
	windows: { label: string; w: QuotaWindow }[];
	fetchedAt: number;
}

interface OpenAICredential {
	access: string;
	accountId: string;
}

interface ProviderState {
	lastGood: QuotaSnapshot | null;
	failures: number;
}

function readAuth(): Record<string, unknown> | null {
	try {
		return JSON.parse(
			fs.readFileSync(
				path.join(os.homedir(), ".pi", "agent", "auth.json"),
				"utf-8",
			),
		) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function readOpenAICredential(): OpenAICredential | null {
	const auth = readAuth();
	const entry = auth?.["openai-codex"] as Record<string, unknown> | undefined;
	if (!entry) return null;
	const access = typeof entry.access === "string" ? entry.access.trim() : "";
	const accountId =
		typeof entry.accountId === "string" ? entry.accountId.trim() : "";
	return access && accountId ? { access, accountId } : null;
}

function toNum(v: unknown): number | null {
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

function windowLabel(minutes: number): string {
	if (minutes === 60 * 24 * 7) return "wk";
	if (minutes % (60 * 24 * 7) === 0) return `${minutes / (60 * 24 * 7)}wk`;
	if (minutes % (60 * 24) === 0) return `${minutes / (60 * 24)}d`;
	if (minutes % 60 === 0) return `${minutes / 60}h`;
	return `${minutes}m`;
}

function parseOpenAIWindow(
	value: unknown,
): { minutes: number; w: QuotaWindow } | null {
	if (typeof value !== "object" || value === null) return null;
	const row = value as Record<string, unknown>;
	const usedPercent = toNum(row.used_percent);
	const windowSeconds = toNum(row.limit_window_seconds);
	const resetAt = toNum(row.reset_at);
	const resetAfter = toNum(row.reset_after_seconds);
	if (usedPercent === null || !windowSeconds) return null;
	const resetDate =
		resetAt !== null
			? new Date(resetAt * 1000)
			: resetAfter !== null
				? new Date(Date.now() + resetAfter * 1000)
				: null;
	const resetTime =
		resetDate && !Number.isNaN(resetDate.getTime())
			? resetDate.toISOString()
			: undefined;
	return {
		minutes: windowSeconds / 60,
		w: { used: usedPercent, limit: 100, ...(resetTime ? { resetTime } : {}) },
	};
}

export function parseOpenAIUsage(payload: unknown): QuotaSnapshot | null {
	if (typeof payload !== "object" || payload === null) return null;
	const rateLimit = (payload as Record<string, unknown>).rate_limit;
	if (typeof rateLimit !== "object" || rateLimit === null) return null;
	const row = rateLimit as Record<string, unknown>;
	const windows: { label: string; w: QuotaWindow }[] = [];

	for (const key of ["primary_window", "secondary_window"] as const) {
		const parsed = parseOpenAIWindow(row[key]);
		if (!parsed) continue;
		windows.push({ label: windowLabel(parsed.minutes), w: parsed.w });
	}

	return windows.length > 0 ? { windows, fetchedAt: Date.now() } : null;
}

function headerValue(
	headers: Record<string, string>,
	name: string,
): string | undefined {
	const direct = headers[name];
	if (direct !== undefined) return direct;
	const entry = Object.entries(headers).find(
		([key]) => key.toLowerCase() === name,
	);
	return entry?.[1];
}

function parseOpenAIHeaderWindow(
	headers: Record<string, string>,
	window: "primary" | "secondary",
): { label: string; w: QuotaWindow } | null {
	const prefix = `x-codex-${window}`;
	const usedPercent = toNum(headerValue(headers, `${prefix}-used-percent`));
	const windowMinutes = toNum(headerValue(headers, `${prefix}-window-minutes`));
	const resetAt = toNum(headerValue(headers, `${prefix}-reset-at`));
	if (usedPercent === null || !windowMinutes) return null;
	const resetDate = resetAt !== null ? new Date(resetAt * 1000) : null;
	const resetTime =
		resetDate && !Number.isNaN(resetDate.getTime())
			? resetDate.toISOString()
			: undefined;
	return {
		label: windowLabel(windowMinutes),
		w: { used: usedPercent, limit: 100, ...(resetTime ? { resetTime } : {}) },
	};
}

export function parseOpenAIHeaders(
	headers: Record<string, string>,
): QuotaSnapshot | null {
	const windows = (["primary", "secondary"] as const)
		.map((window) => parseOpenAIHeaderWindow(headers, window))
		.filter(
			(window): window is { label: string; w: QuotaWindow } => window !== null,
		);
	return windows.length > 0 ? { windows, fetchedAt: Date.now() } : null;
}

function fmtTime(d: Date): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		hour: "numeric",
		hour12: true,
		minute: "2-digit",
	}).formatToParts(d);
	const h = parts.find((p) => p.type === "hour")?.value ?? "";
	const m = parts.find((p) => p.type === "minute")?.value ?? "";
	const ap = (
		parts.find((p) => p.type === "dayPeriod")?.value ?? ""
	).toLowerCase();
	return `${h}:${m}${ap}`;
}

function fmtReset(resetTime: string | undefined, withWeekday: boolean): string {
	if (!resetTime) return "?";
	const d = new Date(resetTime);
	if (Number.isNaN(d.getTime())) return "?";
	const t = fmtTime(d);
	if (!withWeekday) return t;
	const wd = new Intl.DateTimeFormat("en-US", { weekday: "short" })
		.format(d)
		.toLowerCase();
	return `${wd} ${t}`;
}

export function formatSegment(snap: QuotaSnapshot): string {
	return snap.windows
		.map(({ label, w }) => {
			const pct = w.limit > 0 ? Math.round((w.used / w.limit) * 100) : 0;
			const weekly = label === "wk" || label.endsWith("wk");
			return `${label}:${pct}%(${fmtReset(w.resetTime, weekly)})`;
		})
		.join(" ");
}

export function lowestRemainingPct(snap: QuotaSnapshot): number {
	let min = 100;
	for (const { w } of snap.windows) {
		if (w.limit <= 0) continue;
		min = Math.min(min, Math.round(((w.limit - w.used) / w.limit) * 100));
	}
	return min;
}

// --- Antigravity pools: the draw's cached snapshot, read like statusline.sh ---

export interface AgyWindow {
	pct: number;
	/** Reset as epoch seconds; absent when unknown or already past. */
	reset?: number;
}

export interface AgyPool {
	label: string;
	five?: AgyWindow;
	week?: AgyWindow;
}

const AGY_POOLS = [
	{ key: "gemini", label: "gem" },
	{ key: "claude", label: "agy-c" },
] as const;

export function agyQuotaPath(env: NodeJS.ProcessEnv = process.env): string {
	const stateDir =
		agentStateDir(env) || path.join(os.homedir(), ".local", "state", "agent-tools");
	return path.join(stateDir, "providers", "agy-quota.json");
}

function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteNum(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function parseAgyWindow(v: unknown, nowSec: number): AgyWindow | undefined {
	if (!isObject(v)) return undefined;
	const used = finiteNum(v.used);
	if (used === null) return undefined;
	const reset = finiteNum(v.reset);
	// A reset no Date can hold shows no time, as `date -r` prints nothing for it.
	const resetSec =
		reset === null || Number.isNaN(new Date(reset * 1000).getTime()) ? null : Math.trunc(reset);
	// A window that already reset reads 0, not the stale snapshot.
	if (resetSec !== null && resetSec <= nowSec) return { pct: 0 };
	return resetSec === null ? { pct: used } : { pct: used, reset: resetSec };
}

/** The gemini then Claude+GPT pools in the snapshot; a cache with no `groups` is the gemini pool alone. */
export function parseAgyQuota(payload: unknown, nowSec: number): AgyPool[] {
	if (!isObject(payload)) return [];
	const pools: AgyPool[] = [];
	for (const { key, label } of AGY_POOLS) {
		const group = isObject(payload.groups)
			? payload.groups[key]
			: payload.groups == null && key === "gemini"
				? payload
				: undefined;
		if (!isObject(group)) continue;
		const five = parseAgyWindow(group.five, nowSec);
		const week = parseAgyWindow(group.week, nowSec);
		if (!five && !week) continue;
		pools.push({ label, ...(five ? { five } : {}), ...(week ? { week } : {}) });
	}
	return pools;
}

export function readAgyQuota(file = agyQuotaPath(), nowMs = Date.now()): AgyPool[] {
	try {
		return parseAgyQuota(JSON.parse(fs.readFileSync(file, "utf-8")), Math.floor(nowMs / 1000));
	} catch {
		return [];
	}
}

/** statusline.sh's `date '+%-I%p'` (5h) and `'+%a %-I%p'` (weekly), lowercased, local tz. */
function fmtAgyReset(epochSec: number, withWeekday: boolean): string {
	const d = new Date(epochSec * 1000);
	const parts = new Intl.DateTimeFormat("en-US", {
		hour: "numeric",
		hour12: true,
		...(withWeekday ? { weekday: "short" as const } : {}),
	}).formatToParts(d);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	const time = `${get("hour")}${get("dayPeriod")}`.toLowerCase();
	return withWeekday ? `${get("weekday").toLowerCase()} ${time}` : time;
}

/** printf '%.0f': a tie rounds to the even integer. */
export function roundPct(v: number): number {
	const r = Math.round(v);
	return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function fmtAgyWindow(label: string, w: AgyWindow, withWeekday: boolean): string {
	const reset = w.reset === undefined ? "" : `(${fmtAgyReset(w.reset, withWeekday)})`;
	return `${label}:${roundPct(w.pct)}%${reset}`;
}

export function formatAgyPool(pool: AgyPool): string {
	const parts = [pool.label];
	if (pool.five) parts.push(fmtAgyWindow("5h", pool.five, false));
	if (pool.week) parts.push(fmtAgyWindow("wk", pool.week, true));
	return parts.join(" ");
}

function agyPoolHot(pool: AgyPool): boolean {
	return [pool.five, pool.week].some((w) => w !== undefined && roundPct(w.pct) >= 85);
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | null = null;
	let lastFetch = 0;
	let openaiFromHeaders = false;
	let refreshInFlight: Promise<void> | null = null;
	let ui: {
		setStatus: (key: string, text?: string) => void;
		theme: any;
	} | null = null;
	const openai: ProviderState = { lastGood: null, failures: 0 };

	const renderProvider = (label: string, state: ProviderState) => {
		if (!ui) return "";
		if (!state.lastGood) return ui.theme.fg("dim", `${label} …`);
		const text = `${label} ${formatSegment(state.lastGood)}${state.failures > 0 ? "?" : ""}`;
		return lowestRemainingPct(state.lastGood) <= 15
			? ui.theme.fg("warning", text)
			: text;
	};

	const render = () => {
		if (!ui) return;
		ui.setStatus(
			STATUS_KEY,
			renderProvider("oai", openai),
		);
	};

	let agyTimer: ReturnType<typeof setInterval> | null = null;
	const renderAgy = () => {
		if (!ui) return;
		const pools = readAgyQuota();
		ui.setStatus(
			AGY_STATUS_KEY,
			pools.length === 0
				? undefined
				: pools
						.map((pool) => {
							const text = formatAgyPool(pool);
							return agyPoolHot(pool) ? ui!.theme.fg("warning", text) : text;
						})
						.join(" "),
		);
	};

	const refreshProvider = async (
		state: ProviderState,
		url: string,
		headers: Record<string, string> | null,
		parse: (payload: unknown) => QuotaSnapshot | null,
	) => {
		if (!headers) {
			state.failures++;
			return;
		}
		try {
			const res = await fetch(url, {
				headers,
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			if (!res.ok) throw new Error(String(res.status));
			const snap = parse(await res.json());
			if (!snap) throw new Error("no windows");
			state.lastGood = snap;
			state.failures = 0;
		} catch {
			state.failures++;
		}
	};

	const refresh = () => {
		if (refreshInFlight) return refreshInFlight;
		lastFetch = Date.now();
		refreshInFlight = (async () => {
			const refreshes: Promise<void>[] = [];
			if (!openaiFromHeaders) {
				const openaiCredential = readOpenAICredential();
				refreshes.push(
					refreshProvider(
						openai,
						OPENAI_USAGES_URL,
						openaiCredential
							? {
									Authorization: `Bearer ${openaiCredential.access}`,
									"ChatGPT-Account-ID": openaiCredential.accountId,
								}
							: null,
						parseOpenAIUsage,
					),
				);
			}
			await Promise.all(refreshes);
			render();
		})().finally(() => {
			refreshInFlight = null;
		});
		return refreshInFlight;
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		render();
		void refresh();
		const configuredPollSeconds = process.env.QUOTA_POLL_SECONDS ?? 60;
		const pollSec = Math.max(0, Number(configuredPollSeconds) || 0);
		if (pollSec > 0) timer = setInterval(() => void refresh(), pollSec * 1000);
		renderAgy();
		agyTimer = setInterval(renderAgy, AGY_REREAD_MS);
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider !== "openai-codex") return;
		const snapshot = parseOpenAIHeaders(event.headers);
		if (!snapshot) return;
		openai.lastGood = snapshot;
		openai.failures = 0;
		openaiFromHeaders = true;
		render();
	});

	pi.on("agent_end", () => {
		renderAgy();
		if (!ui || Date.now() - lastFetch < TURN_REFRESH_MIN_MS) return;
		void refresh();
	});

	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		timer = null;
		if (agyTimer) clearInterval(agyTimer);
		agyTimer = null;
		if (ui) ui.setStatus(STATUS_KEY, undefined);
		if (ui) ui.setStatus(AGY_STATUS_KEY, undefined);
		ui = null;
	});
}
