/**
 * pi subagent extension
 *
 * Spawns isolated pi processes as workers/reviewers, captures their JSON-mode
 * output, and enables parent↔subagent signalling (status pings and steer
 * messages).
 *
 * Also provides a TUI widget listing live subagents (role, activity, elapsed,
 * tokens).
 *
 * `spawn_agent({ task, size })` runs the managed engine: draw a worker model,
 * create a git worktree, run the worker, hand its diff to a fresh reviewer on
 * the other provider, loop on BLOCK findings, then open a PR or leave the
 * branch ready, and log one row to the run log. Without `size`, spawn_agent is
 * the plain process spawner (explicit model, role, prompt template).
 *
 * Pure logic (config, draw, verdicts, naming) lives in engine.ts, git plumbing
 * in git.ts. The prompts that govern agent behavior live in the project using
 * the extension (AGENTS.md, `.pi/prompts/`).
 */

import { createHash, randomUUID } from "node:crypto";
import { spawn, execSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	addUsage,
	buildProcessRow,
	buildReviewRow,
	extractTicket,
	parseShortstat,
	recordProvider,
	afterPass,
	buildDeliveryPrompt,
	ensureCleanTree,
	buildFixPrompt,
	buildSteerPrompt,
	buildReviewPrompt,
	buildWorkerPrompt,
	describeStatus,
	findPrUrl,
	findReviewLinks,
	loadConfig,
	classifyFinish,
	findAgentDir,
	readAndDeleteMessages,
	waitForReply,
	messageNotDelivered,
	DEFAULT_REPLY_TIMEOUT_MS,
	resolvePingDir,
	writeMessage,
	type AgentMessage,
	scanAgentDirs,
	normalizeConfig,
	parseModelSpec,
	parseNeedsHelp,
	parseVerdict,
	resolveSkills,
	resolveWorktreesDir,
	resultMessage,
	reviewerFor,
	skillArgs,
	SIZES,
	type Config,
	type FirstReview,
	type ModelSpec,
	type Outcome,
	type Size,
	type Usage,
} from "./engine";
import { drawWorker, recordDir, recordFinish, recordRow, recordStart, TASK_CLASSES, type TaskClass } from "./worker-draw";
import { canOpenPr, commitCount, createWorktree, diffRange, dirtyFiles, git, headSha, repoRoot } from "./git";

// ---------------------------------------------------------------------------
// Defaults (can be overridden per repo or per spawn)
// ---------------------------------------------------------------------------

const DEFAULT_PROMPTS: Record<string, string> = {
	worker: process.env.PI_EXT_SUBAGENT_WORKER_PROMPT || "worker",
	reviewer: process.env.PI_EXT_SUBAGENT_REVIEWER_PROMPT || "reviewer",
};

const DEFAULT_AWAIT_TIMEOUT_MS = 600_000; // 10 min

const SUBAGENTS_ROOT = path.join(os.homedir(), ".pi", "agent", "subagents");

/** Finished agents stay visible in the widget for this long. */
const FINISHED_VISIBLE_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// State (per pi process)
// ---------------------------------------------------------------------------

interface AgentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cost: number;
	turns: number;
}

/** Resolve a model id to its catalog display name, if the registry knows it. */
function resolveModelName(ctx: any, modelId?: string): string | undefined {
	if (!modelId) return undefined;
	try {
		const hit = ctx.modelRegistry?.getAll?.().find((m: any) => m.id === modelId);
		return hit?.name;
	} catch {
		return undefined;
	}
}

interface AgentState {
	dir: string;
	process: ChildProcess;
	collected: boolean;
	lastStatus?: string;
	/** True once a terminal status (done/needs_help/error) was already reported via agent_ping. */
	terminalNotified?: boolean;
	watcher?: fs.FSWatcher;
	role: string;
	model?: string;
	modelName?: string;
	parentId?: string;
	/** Root parent session that owns this complete subagent tree. */
	ownerId: string;
	startedAt: number;
	activity: string;
	usage: AgentUsage;
	finishedAt?: number;
	/** Quiet agents (phases of a managed task) never notify the parent on their own. */
	quiet?: boolean;
	/** Called whenever live state changes (a managed task mirrors its running phase). */
	onUpdate?: () => void;
}

interface LiveFile {
	agent_id: string;
	role: string;
	model?: string;
	modelName?: string;
	parentId?: string;
	/** Root parent session that owns this complete subagent tree. */
	ownerId: string;
	startedAt: number;
	finishedAt?: number;
	activity: string;
	usage: AgentUsage;
	status: string;
}

const agents = new Map<string, AgentState>();

/**
 * Normalise any path inside a clone (main checkout or linked worktree) to
 * the main checkout, so every agent of the same repo shares one project id
 * regardless of which worktree spawned it.
 */
function primaryCheckout(cwd: string): string {
	try {
		const common = execSync("git rev-parse --git-common-dir", {
			cwd,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return path.dirname(path.resolve(cwd, common));
	} catch {
		return path.resolve(cwd);
	}
}

function projectId(cwd: string): string {
	return createHash("sha256").update(primaryCheckout(cwd)).digest("hex").slice(0, 16);
}

function projectRoot(cwd: string): string {
	return path.join(SUBAGENTS_ROOT, projectId(cwd));
}

function agentDir(cwd: string, agentId: string): string {
	return path.join(projectRoot(cwd), agentId);
}

/**
 * The root interactive Pi session owns every agent in its tree. Nested agents
 * inherit this id instead of claiming their own ephemeral JSON-mode session.
 */
function ownerId(ctx: any): string {
	return process.env.PI_EXT_SUBAGENT_OWNER_ID || ctx.sessionManager.getSessionId();
}

/** Return an on-disk agent directory only when it belongs to this Pi session. */
function ownedAgentDir(ctx: any, agentId: string): string | null {
	const state = agents.get(agentId);
	if (state) return state.ownerId === ownerId(ctx) ? state.dir : null;
	const dir = findAgentDir(SUBAGENTS_ROOT, agentId);
	return dir && readLive(dir)?.ownerId === ownerId(ctx) ? dir : null;
}

function ensureAgentDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
}

function writeResult(dir: string, result: unknown): void {
	fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2), "utf-8");
}

function writeStatus(dir: string, status: { status: string; message?: string }): void {
	const tmp = path.join(dir, `status.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(status, null, 2), "utf-8");
	fs.renameSync(tmp, path.join(dir, "status.json"));
}

function readStatus(dir: string): { status: string; message?: string } | null {
	const p = path.join(dir, "status.json");
	if (!fs.existsSync(p)) return null;
	return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function readResult(dir: string): unknown | null {
	const p = path.join(dir, "result.json");
	if (!fs.existsSync(p)) return null;
	return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function emptyUsage(): AgentUsage {
	return { input: 0, output: 0, cacheRead: 0, cost: 0, turns: 0 };
}

function writeLive(agentId: string, state: AgentState, status: string): void {
	const live: LiveFile = {
		agent_id: agentId,
		role: state.role,
		model: state.model,
		modelName: state.modelName,
		parentId: state.parentId,
		ownerId: state.ownerId,
		startedAt: state.startedAt,
		finishedAt: state.finishedAt,
		activity: state.activity,
		usage: state.usage,
		status,
	};
	try {
		fs.writeFileSync(path.join(state.dir, "live.json"), JSON.stringify(live, null, 2), "utf-8");
	} catch {
		/* ignore */
	}
	state.onUpdate?.();
}

function readLive(dir: string): LiveFile | null {
	const p = path.join(dir, "live.json");
	if (!fs.existsSync(p)) return null;
	try {
		return JSON.parse(fs.readFileSync(p, "utf-8")) as LiveFile;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Activity summaries + formatting
// ---------------------------------------------------------------------------

function truncate(s: string, n: number): string {
	const oneLine = s.replace(/\s+/g, " ").trim();
	return oneLine.length > n ? `${oneLine.slice(0, n - 1)}…` : oneLine;
}

function summarizeTool(toolName: string, args: any): string {
	const a = args ?? {};
	switch (toolName) {
		case "bash":
			return `bash: ${truncate(String(a.command ?? ""), 56)}`;
		case "read":
			return `read ${path.basename(String(a.path ?? ""))}`;
		case "write":
			return `write ${path.basename(String(a.path ?? ""))}`;
		case "edit":
			return `edit ${path.basename(String(a.path ?? ""))}`;
		case "spawn_agent":
			return `spawn ${a.role ?? "agent"}${a.model ? ` (${a.model})` : ""}`;
		case "await_agent":
			return "awaiting reviewer";
		case "agent_ping":
			return `ping ${a.status ?? ""}`;
		default:
			return toolName;
	}
}

function formatElapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
	return `${sec}s`;
}

function formatTokens(usage: AgentUsage): string {
	const total = usage.input + usage.output;
	if (total >= 1000) return `${(total / 1000).toFixed(1)}k tok`;
	return `${total} tok`;
}

// ---------------------------------------------------------------------------
// Steer watcher (subagent side)
// ---------------------------------------------------------------------------

function formatSteerMessage(message: AgentMessage): string {
	const prefix = message.type ? `[${message.type.toUpperCase()}] ` : "[STEER] ";
	const body = message.content ?? "";
	if (message.type === "stop") {
		return `${prefix}The parent session has cancelled this task. Stop working immediately, call agent_ping with status error, and exit.`;
	}
	if (message.type === "steer") {
		return `${prefix}Update to your task from the parent session that spawned you. It supersedes any conflicting earlier instruction, including any \"unless told otherwise\" default:\n${body}`;
	}
	return `${prefix}${body}`;
}

const STEER_POLL_MS = 1000;
// Local to the child: a blocked ping owns the mailbox until it takes one reply.
const waitingForReply = new Set<string>();

function startSteerWatcher(pi: ExtensionAPI, ctx: any): void {
	const ownId = process.env.PI_EXT_SUBAGENT_ID;
	const ownDir = process.env.PI_EXT_SUBAGENT_DIR || (ownId ? agentDir(ctx.cwd, ownId) : null);
	if (!ownDir) return;
	ensureAgentDir(ownDir);
	const consume = () => {
		if (waitingForReply.has(ownDir)) return;
		for (const message of readAndDeleteMessages(ownDir)) {
			const text = formatSteerMessage(message);
			try {
				// "steer" lands after the current tool call finishes, before the next model
				// request, so it can redirect work in flight; other messages wait for the
				// agent to finish its tools. sendUserMessage starts a turn when idle.
				pi.sendUserMessage(text, { deliverAs: message.type === "steer" || message.type === "stop" ? "steer" : "followUp" });
			} catch {
				/* ignore */
			}
		}
	};

	// Consume messages that arrived before the watcher started.
	consume();

	// fs.watch alone is unreliable in `pi -p` children (it never fired), so poll
	// too. Both paths are safe to run together: consume() claims each file once.
	try {
		fs.mkdirSync(path.join(ownDir, "messages"), { recursive: true });
		fs.watch(path.join(ownDir, "messages"), { persistent: false }, (_eventType, filename) => {
			if (filename && String(filename).endsWith(".json")) consume();
		});
		fs.watch(ownDir, { persistent: false }, (_eventType, filename) => {
			if (filename === "message.json") consume();
		});
	} catch {
		/* polling still covers it */
	}
	setInterval(consume, STEER_POLL_MS).unref();
}

// ---------------------------------------------------------------------------
// Agent lifecycle
// ---------------------------------------------------------------------------

function killAgent(state: AgentState): void {
	try {
		state.process.kill("SIGTERM");
		setTimeout(() => {
			if (!state.process.killed) state.process.kill("SIGKILL");
		}, 5000);
	} catch {
		/* ignore */
	}
	state.watcher?.close();
}

function cleanup(agentId: string): void {
	const state = agents.get(agentId);
	if (!state) return;
	state.watcher?.close();
	agents.delete(agentId);
}

function sendNotification(
	pi: ExtensionAPI,
	state: AgentState,
	agentId: string,
	status: { status: string; message?: string },
): void {
	if (state.collected || state.quiet) return;
	const text = status.message
		? `Subagent ${agentId} is ${status.status}: ${status.message}`
		: `Subagent ${agentId} is ${status.status}. Result: ${path.join(state.dir, "result.json")}`;
	// In TUI/RPC modes this wakes the parent session; in print/json it is a no-op,
	// and the parent is expected to call await_agent instead.
	try {
		pi.sendUserMessage(text, { deliverAs: "followUp" });
	} catch {
		/* non-TUI or idle: ignore */
	}
}

type AgentStatus = NonNullable<ReturnType<typeof readStatus>>;

function watchStatus(pi: ExtensionAPI, agentId: string, state: AgentState, onStatus?: (status: AgentStatus) => void): void {
	const terminalStatuses = new Set(["done", "needs_help", "error"]);
	const observe = () => {
		const status = readStatus(state.dir);
		if (!status || status.status === state.lastStatus) return;
		state.lastStatus = status.status;
		state.terminalNotified = terminalStatuses.has(status.status);
		onStatus?.(status);
		if (status.status !== "running") sendNotification(pi, state, agentId, status);
	};
	state.watcher = fs.watch(state.dir, (_eventType, filename) => {
		if (filename === "status.json") observe();
	});
	observe();
}

// ---------------------------------------------------------------------------
// Subagent runner
// ---------------------------------------------------------------------------

interface AgentResult {
	exitCode: number;
	output: string;
	stderr: string;
	stopReason?: string;
	errorMessage?: string;
	usage: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: number;
		turns?: number;
	};
}

async function finalizeAgent(pi: ExtensionAPI, agentId: string, state: AgentState, result: AgentResult): Promise<void> {
	const { status, emptyReturn, message } = classifyFinish(result);
	state.finishedAt = Date.now();
	// Stamp model identity + timings so result.json is a complete per-task cost
	// record (modelName = catalog-resolved version, model = the stable alias).
	writeResult(state.dir, {
		...result,
		role: state.role,
		model: state.model,
		modelName: state.modelName,
		startedAt: state.startedAt,
		finishedAt: state.finishedAt,
	});

	// Stop the status watcher before we write status.json ourselves; otherwise
	// a genuine crash-without-ping would be notified both by this watcher and
	// by finalizeAgent's own notification.
	state.watcher?.close();
	state.watcher = undefined;

	const existingStatus = readStatus(state.dir);
	if (!existingStatus || existingStatus.status === "running" || (emptyReturn && existingStatus.status !== "needs_help")) {
		writeStatus(state.dir, { status, message });
	}
	const reported = readStatus(state.dir);
	writeLive(agentId, state, reported?.status ?? status);
	// The subagent already reported its final status via agent_ping; don't
	// notify again when the process later exits. If empty output reclassifies a
	// prior terminal ping (e.g. done -> error), notify the new status.
	const overriddenTerminal = emptyReturn && state.terminalNotified;
	if (!state.terminalNotified || overriddenTerminal) {
		sendNotification(pi, state, agentId, reported!);
	}
}

// ---------------------------------------------------------------------------
// TUI widget
// ---------------------------------------------------------------------------

interface WidgetRow {
	id: string;
	status: string;
	role: string;
	model?: string;
	modelName?: string;
	parentId?: string;
	activity: string;
	elapsedMs: number;
	usage: AgentUsage;
	finishedAt?: number;
}

function collectRows(currentOwnerId: string): WidgetRow[] {
	const now = Date.now();
	const rows = new Map<string, WidgetRow>();
	// Agents are keyed by their own cwd (worktree workers differ from the manager's),
	// so scan every project root and filter by owner.
	for (const { id: entry, live } of scanAgentDirs<LiveFile>(SUBAGENTS_ROOT, currentOwnerId)) {
		const done = live.status !== "running";
		if (done && live.finishedAt && now - live.finishedAt > FINISHED_VISIBLE_MS) continue;
		rows.set(entry, {
			id: entry,
			status: live.status,
			role: live.role,
			model: live.model,
			modelName: live.modelName,
			parentId: live.parentId,
			activity: live.activity,
			elapsedMs: (live.finishedAt ?? now) - live.startedAt,
			usage: live.usage,
			finishedAt: live.finishedAt,
		});
	}
	// In-memory state wins (fresher than the last live.json flush).
	for (const [id, state] of agents) {
		if (state.ownerId !== currentOwnerId) continue;
		// Skip finished agents that already aged out of the widget.
		if (state.finishedAt && now - state.finishedAt > FINISHED_VISIBLE_MS) continue;
		rows.set(id, {
			id,
			status: state.finishedAt ? (readStatus(state.dir)?.status ?? "done") : "running",
			role: state.role,
			model: state.model,
			modelName: state.modelName,
			parentId: state.parentId,
			activity: state.activity,
			elapsedMs: (state.finishedAt ?? now) - state.startedAt,
			usage: state.usage,
			finishedAt: state.finishedAt,
		});
	}
	return [...rows.values()].sort((a, b) => {
		const ar = a.status === "running" ? 0 : 1;
		const br = b.status === "running" ? 0 : 1;
		if (ar !== br) return ar - br;
		return (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
	});
}

let widgetTimer: NodeJS.Timeout | null = null;

function shortModel(model?: string): string {
	if (!model) return "";
	return truncate(model, 12);
}

/** Compact a catalog display name for the widget: drop a leading vendor word, then truncate. */
function shortModelName(name?: string): string {
	if (!name) return "";
	const compact = name.replace(/^(claude|gpt|gemini)[\s-]+/i, "").trim();
	return truncate(compact || name, 12);
}

function updateWidget(pi: ExtensionAPI, ctx: any): void {
	if (ctx.mode !== "tui") return;
	const rows = collectRows(ownerId(ctx));
	if (rows.length === 0) {
		ctx.ui.setWidget("subagents", undefined);
		return;
	}
	ctx.ui.setWidget("subagents", (_tui: any, theme: any) => ({
		render: () => {
			const lines: string[] = [];
			const renderRow = (r: WidgetRow, indent: string) => {
				const icon =
					r.status === "running"
						? theme.fg("accent", "●")
						: r.status === "done"
							? theme.fg("success", "✓")
							: r.status === "needs_help"
								? theme.fg("warning", "?")
								: theme.fg("error", "✗");
				const name = theme.fg("muted", `${r.role}${r.modelName ? `·${shortModelName(r.modelName)}` : r.model ? `·${shortModel(r.model)}` : ""}`);
				const activity = r.status === "running" ? truncate(r.activity, 60) : theme.fg("dim", truncate(r.activity || r.status, 60));
				const right = theme.fg("dim", `${formatElapsed(r.elapsedMs)} · ${formatTokens(r.usage)}`);
				lines.push(`${indent}${icon} ${name}  ${activity}  ${right}`);
			};
			const byParent = new Map<string, WidgetRow[]>();
			const roots: WidgetRow[] = [];
			const ids = new Set(rows.map((r) => r.id));
			for (const r of rows) {
				if (r.parentId && ids.has(r.parentId)) {
					const list = byParent.get(r.parentId) ?? [];
					list.push(r);
					byParent.set(r.parentId, list);
				} else {
					roots.push(r);
				}
			}
			const renderTree = (r: WidgetRow, indent: string) => {
				renderRow(r, indent);
				for (const c of byParent.get(r.id) ?? []) renderTree(c, `${indent}  `);
			};
			for (const r of roots) renderTree(r, "");
			return lines;
		},
		invalidate: () => {},
	}));
}

// ---------------------------------------------------------------------------
// Process launcher (one pi child; shared by plain spawns and managed phases)
// ---------------------------------------------------------------------------

interface LaunchOptions {
	role: string;
	model?: string;
	cwd: string;
	/** pi flags between `--mode json` and `-p` (model, session, skills, tools, ...). */
	piArgs: string[];
	prompt: string;
	parentId?: string;
	quiet?: boolean;
	/** Aborting kills the child. */
	signal?: AbortSignal;
	onUpdate?: () => void;
}

interface Launched {
	agentId: string;
	dir: string;
	state: AgentState;
	promise: Promise<AgentResult>;
}

const KILL_GRACE_MS = 5000;

function launchAgent(ctx: any, o: LaunchOptions): Launched {
	const agentId = randomUUID();
	const dir = agentDir(o.cwd, agentId);
	ensureAgentDir(dir);
	// Remember which project this subagent belongs to.
	fs.writeFileSync(path.join(projectRoot(o.cwd), ".cwd"), o.cwd, "utf-8");

	const state: AgentState = {
		dir,
		process: null as unknown as ChildProcess,
		collected: false,
		role: o.role,
		model: o.model,
		modelName: resolveModelName(ctx, o.model),
		// Set when the spawning process is itself a subagent (worker → reviewer).
		parentId: o.parentId ?? process.env.PI_EXT_SUBAGENT_ID,
		ownerId: ownerId(ctx),
		startedAt: Date.now(),
		activity: "starting",
		usage: emptyUsage(),
		quiet: o.quiet,
		onUpdate: o.onUpdate,
	};
	agents.set(agentId, state);
	writeLive(agentId, state, "running");

	const taskFile = path.join(dir, "task.md");
	fs.writeFileSync(taskFile, o.prompt, "utf-8");
	const args = ["--mode", "json", ...o.piArgs, "-p", `@${taskFile}`];

	const proc = spawn("pi", args, {
		cwd: o.cwd,
		env: {
			...process.env,
			// Subagents are short-lived: 5m cache even when the parent runs with 1h.
			PI_CACHE_RETENTION: "short",
			PI_EXT_SUBAGENT_ID: agentId,
			PI_EXT_SUBAGENT_DIR: dir,
			PI_EXT_SUBAGENT_OWNER_ID: state.ownerId,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	state.process = proc;

	const promise = new Promise<AgentResult>((resolve) => {
		const result: AgentResult = { exitCode: 0, output: "", stderr: "", usage: {} };
		let buffer = "";
		proc.stdout.on("data", (data: Buffer) => {
			buffer += data.toString("utf-8");
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const event = JSON.parse(line) as any;
					if (event.type === "tool_execution_start") {
						state.activity = summarizeTool(event.toolName, event.args);
						writeLive(agentId, state, "running");
					} else if (event.type === "message_end" && event.message?.role === "assistant") {
						const msg = event.message as any;
						if (msg.stopReason) result.stopReason = msg.stopReason;
						if (msg.errorMessage) result.errorMessage = msg.errorMessage;
						const u = msg.usage;
						if (u) {
							result.usage.input = (result.usage.input || 0) + (u.input || 0);
							result.usage.output = (result.usage.output || 0) + (u.output || 0);
							result.usage.cacheRead = (result.usage.cacheRead || 0) + (u.cacheRead || 0);
							result.usage.cacheWrite = (result.usage.cacheWrite || 0) + (u.cacheWrite || 0);
							result.usage.cost = (result.usage.cost || 0) + (u.cost?.total || 0);
							result.usage.turns = (result.usage.turns || 0) + 1;
							state.usage.input += u.input || 0;
							state.usage.output += u.output || 0;
							state.usage.cacheRead += u.cacheRead || 0;
							state.usage.cost += u.cost?.total || 0;
							state.usage.turns += 1;
						}
						const textParts = (msg.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text);
						if (textParts.length) {
							result.output = textParts.join("\n");
							state.activity = truncate(textParts[textParts.length - 1], 60);
						}
						writeLive(agentId, state, "running");
					}
				} catch {
					/* ignore */
				}
			}
		});
		proc.stderr.on("data", (data: Buffer) => {
			result.stderr += data.toString("utf-8");
		});
		proc.on("close", (code) => {
			if (buffer.trim()) {
				try {
					const event = JSON.parse(buffer.trim()) as any;
					if (event.type === "message_end" && event.message?.role === "assistant") {
						const msg = event.message as any;
						const textParts = (msg.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text);
						if (textParts.length) result.output = textParts.join("\n");
						if (msg.stopReason) result.stopReason = msg.stopReason;
						if (msg.errorMessage) result.errorMessage = msg.errorMessage;
					}
				} catch {
					/* ignore */
				}
			}
			result.exitCode = code ?? 0;
			resolve(result);
		});
		proc.on("error", () => {
			result.exitCode = 1;
			resolve(result);
		});
		if (o.signal) {
			const kill = () => {
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (proc.exitCode === null) proc.kill("SIGKILL");
				}, KILL_GRACE_MS).unref();
			};
			if (o.signal.aborted) kill();
			else o.signal.addEventListener("abort", kill, { once: true });
		}
	});

	return { agentId, dir, state, promise };
}

// ---------------------------------------------------------------------------
// Managed task: worktree -> worker -> fresh review -> fix loop -> PR/branch
// ---------------------------------------------------------------------------

const REVIEWER_TOOLS = "read,bash,grep,find,ls";
/** The reviewer is a leaf: no spawning or signalling. */
const REVIEWER_EXCLUDED_TOOLS = "spawn_agent,await_agent,agent_ping,send_agent_message,agent_status,list_agents,stop_agent";

class WorkerNeedsHelp extends Error {}

class StoppedError extends Error {
	constructor() {
		super("stopped by parent");
	}
}

interface Task {
	id: string;
	dir: string;
	state: AgentState;
	abort: AbortController;
	phase: string;
	/** Usage of finished phases (the running phase is added on top for display). */
	finishedUsage: AgentUsage;
	child?: { id: string; dir: string; role: string; state: AgentState };
	/** Steer messages that arrived while no worker was running. */
	pending: string[];
	finished: boolean;
}

interface TaskEnd {
	status: "done" | "needs_help" | "error" | "stopped";
	message: string;
	outcome: Outcome;
}

const tasks = new Map<string, Task>();

function sumUsage(a: AgentUsage, b?: AgentUsage): AgentUsage {
	return {
		input: a.input + (b?.input ?? 0),
		output: a.output + (b?.output ?? 0),
		cacheRead: a.cacheRead + (b?.cacheRead ?? 0),
		cost: a.cost + (b?.cost ?? 0),
		turns: a.turns + (b?.turns ?? 0),
	};
}

function refreshTask(task: Task): void {
	task.state.activity = task.child ? `${task.phase} · ${task.child.state.activity}` : task.phase;
	task.state.usage = sumUsage(task.finishedUsage, task.child?.state.usage);
	writeLive(task.id, task.state, task.finished ? (readStatus(task.dir)?.status ?? "done") : "running");
}

function isRunning(id: string): boolean | null {
	const task = tasks.get(id);
	if (task) return !task.finished;
	const state = agents.get(id);
	return state ? processIsRunning(state) : null;
}

function processIsRunning(state: AgentState): boolean {
	const proc = state.process;
	return proc.pid !== undefined && !proc.killed && proc.exitCode === null && proc.signalCode === null;
}

function replyTimeout(cwd: string): number {
	try {
		return loadConfig(repoRoot(cwd) ?? cwd).reply_timeout_ms;
	} catch {
		return DEFAULT_REPLY_TIMEOUT_MS;
	}
}

function readDoc(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf-8");
	} catch {
		return null;
	}
}

function clipMessage(text: string, max = 1500): string {
	const t = text.trim();
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Skills for plain spawns: the role's list from config; any config problem means none. */
function plainSkillArgs(cwd: string, role: string): string[] {
	try {
		const root = repoRoot(cwd);
		const cfg = loadConfig(root);
		const list = role === "reviewer" ? cfg.skills.reviewer : cfg.skills.worker;
		return skillArgs(resolveSkills(list, { base: root }));
	} catch {
		return skillArgs([]);
	}
}

interface ManagedParams {
	task: string;
	size: Size;
	class?: TaskClass;
	model?: string;
	prompt_template?: string;
	tools?: string;
	cwd?: string;
}

interface ManagedStart {
	task: Task;
	done: Promise<TaskEnd>;
	summary: string;
}

/**
 * Validate, draw a model and create the worktree (all of which may throw back
 * to the caller), then run the pipeline in the background.
 */
function startManaged(pi: ExtensionAPI, ctx: any, params: ManagedParams): ManagedStart {
	const cwd = params.cwd || ctx.cwd;
	const root = repoRoot(cwd);
	const cfg: Config = loadConfig(root);

	const taskClass: TaskClass = params.class ?? "tooling";
	let spec: ModelSpec;
	let why: string;
	if (params.model) {
		spec = parseModelSpec(params.model);
		why = "explicit model";
	} else {
		({ spec, why } = drawWorker(root, taskClass, params.size));
	}
	const reviewerSpec = reviewerFor(spec, cfg);
	const workerSkills = skillArgs(resolveSkills(cfg.skills.worker, { base: root }));
	const reviewerSkills = skillArgs(resolveSkills(cfg.skills.reviewer, { base: root }));
	const wt = createWorktree(root, params.task, resolveWorktreesDir(cfg, root));

	const id = randomUUID();
	const dir = agentDir(root, id);
	ensureAgentDir(dir);
	fs.writeFileSync(path.join(projectRoot(root), ".cwd"), root, "utf-8");
	fs.writeFileSync(path.join(dir, "task.md"), params.task, "utf-8");
	const startedAt = Date.now();
	const task: Task = {
		id,
		dir,
		state: {
			dir,
			process: null as unknown as ChildProcess,
			collected: false,
			role: "worker",
			model: spec.model,
			modelName: resolveModelName(ctx, spec.model),
			parentId: process.env.PI_EXT_SUBAGENT_ID,
			ownerId: ownerId(ctx),
			startedAt,
			activity: "starting",
			usage: emptyUsage(),
		},
		abort: new AbortController(),
		phase: "starting",
		finishedUsage: emptyUsage(),
		pending: [],
		finished: false,
	};
	tasks.set(id, task);
	refreshTask(task);

	const sessionDir = path.join(dir, "session");
	const sessionId = randomUUID();
	const baseInfo = { task: params.task, branch: wt.branch, worktree: wt.dir, base: wt.base, default_branch: wt.baseRef };

	const phase = async (label: string, role: "worker" | "reviewer", prompt: string): Promise<AgentResult> => {
		task.phase = label;
		const piArgs =
			role === "worker"
				? [
						"--session-dir",
						sessionDir,
						"--session-id",
						sessionId,
						...workerSkills,
						"--model",
						spec.raw,
						...(params.prompt_template ? ["--prompt-template", params.prompt_template] : []),
						...(params.tools ? ["--tools", params.tools] : []),
					]
				: ["--no-session", ...reviewerSkills, "--model", reviewerSpec.raw, "--tools", REVIEWER_TOOLS, "--exclude-tools", REVIEWER_EXCLUDED_TOOLS];
		const launched = launchAgent(ctx, {
			role,
			model: role === "worker" ? spec.model : reviewerSpec.model,
			cwd: wt.dir,
			piArgs,
			prompt,
			parentId: id,
			quiet: true,
			signal: task.abort.signal,
			onUpdate: () => refreshTask(task),
		});
		task.child = { id: launched.agentId, dir: launched.dir, role, state: launched.state };
		if (role === "worker") {
			watchStatus(pi, launched.agentId, launched.state, (status) => {
				if (status.status === "needs_help" || status.status === "running") {
					writeStatus(task.dir, status);
					if (status.status === "needs_help") sendNotification(pi, task.state, task.id, status);
				}
			});
		}
		refreshTask(task);
		const procSpec = role === "worker" ? spec : reviewerSpec;
		const procStarted = Date.now();
		let record: string | null = null;
		try {
			const provider = recordProvider(procSpec, role);
			if (provider && launched.state.process.pid) {
				record = recordDir(root, `pi-${launched.agentId}`);
				recordStart(root, record, { pid: launched.state.process.pid, provider, role, model: procSpec.model, effort: procSpec.effort, worktree: wt.dir });
			}
		} catch {
			record = null; /* a record failure must not stop the task */
		}
		const result = await launched.promise;
		if (record) {
			try {
				const procRow = buildProcessRow({
					branch: wt.branch,
					task: params.task,
					size: params.size,
					taskClass,
					role,
					spec: procSpec,
					usage: result.usage,
					wallMs: Date.now() - procStarted,
					exit: task.abort.signal.aborted ? 143 : result.exitCode,
					why: role === "worker" ? why : "",
				});
				if (procRow) recordFinish(root, record, procRow);
			} catch {
				/* a log failure must not hide the result */
			}
		}
		await finalizeAgent(pi, launched.agentId, launched.state, result);
		launched.state.collected = true;
		cleanup(launched.agentId);
		task.finishedUsage = sumUsage(task.finishedUsage, launched.state.usage);
		totals = addUsage(totals, result.usage);
		task.child = undefined;
		if (task.abort.signal.aborted) throw new StoppedError();
		const status = readStatus(launched.dir);
		if (role === "worker" && status?.status === "needs_help") {
			throw new WorkerNeedsHelp(status.message ?? "Worker stopped while waiting for a parent reply");
		}
		return result;
	};

	let totals: Usage = {};
	let reviews = 0;
	let blocks = 0;
	let firstReview: FirstReview = null;
	const reviewedShas = new Map<string, boolean>(); // reviewed commit -> any BLOCK on it, as model-runs review counts rounds/blocks per commit
	let tip = wt.base;
	let prUrl: string | null = null;
	const reviewLog: { round: number; verdict: string | null; findings: string }[] = [];

	const withPending = (prompt: string): string => {
		if (task.pending.length === 0) return prompt;
		const notes = task.pending.splice(0).map((m) => `- ${m}`);
		return `Messages from the manager received since your last turn (treat as overrides):\n${notes.join("\n")}\n\n${prompt}`;
	};
	const workerFailure = (r: AgentResult): string | null =>
		r.exitCode !== 0 || r.errorMessage ? (resultMessage(r) ?? `worker exited with code ${r.exitCode}`) : null;

	const pipeline = async (): Promise<TaskEnd> => {
		let workerPrompt = buildWorkerPrompt({ task: params.task, branch: wt.branch, base: wt.base, defaultBranch: wt.baseRef });
		let workerLabel = "worker";
		for (;;) {
			const w = await phase(workerLabel, "worker", withPending(workerPrompt));
			const failure = workerFailure(w);
			if (failure) return { status: "error", outcome: "error", message: `worker failed: ${failure}` };
			const question = parseNeedsHelp(w.output);
			if (question) return { status: "needs_help", outcome: "stopped", message: `worker needs a decision: ${clipMessage(question)}` };
			const turnFailed: { end?: TaskEnd } = {};
			const stillDirty = await ensureCleanTree(
				() => dirtyFiles(wt.dir),
				async (prompt) => {
					const c = await phase("worker commit", "worker", withPending(prompt));
					const cf = workerFailure(c);
					if (cf) turnFailed.end = { status: "error", outcome: "error", message: `worker failed: ${cf}` };
				},
			);
			if (turnFailed.end) return turnFailed.end;
			if (stillDirty.length > 0) {
				return {
					status: "error",
					outcome: "error",
					message: `worktree ${wt.dir} still has uncommitted changes after asking the worker to commit or discard them; not reviewed or delivered:\n${stillDirty.slice(0, 30).join("\n")}${stillDirty.length > 30 ? `\n… (${stillDirty.length - 30} more)` : ""}`,
				};
			}
			tip = headSha(wt.dir);
			if (tip === wt.base) return { status: "error", outcome: "error", message: `worker made no commits on ${wt.branch}. ${resultMessage(w) ?? ""}`.trim() };

			const agentsMd = readDoc(path.join(wt.dir, "AGENTS.md")) ?? readDoc(path.join(wt.dir, "CLAUDE.md"));
			const linked = findReviewLinks(agentsMd ?? "").flatMap((rel) => {
				const abs = path.resolve(wt.dir, rel);
				const text = abs.startsWith(wt.dir + path.sep) ? readDoc(abs) : null;
				return text ? [{ path: rel, text }] : [];
			});
			const reviewPrompt = buildReviewPrompt({ task: params.task, base: wt.base, tip, diff: diffRange(wt.dir, wt.base, tip), agentsMd, linked });
			const r = await phase(`review ${reviews + 1}`, "reviewer", reviewPrompt);
			reviews++;
			const rFailure = workerFailure(r);
			if (rFailure) return { status: "error", outcome: "error", message: `reviewer failed: ${rFailure}` };
			const v = parseVerdict(r.output);
			reviewLog.push({ round: reviews, verdict: v.verdict, findings: v.findings });
			if (!v.verdict) return { status: "error", outcome: "error", message: `reviewer returned no VERDICT line: ${clipMessage(r.output, 500)}` };
			firstReview ??= v.verdict;
			reviewedShas.set(tip, (reviewedShas.get(tip) ?? false) || v.verdict === "block");
			try {
				// the row model-runs review writes: rounds = reviewed commits, blocks = BLOCK verdicts among them
				recordRow(
					root,
					buildReviewRow({
						task: path.basename(wt.dir),
						branch: wt.branch,
						sha: tip,
						taskClass,
						size: params.size,
						ticket: extractTicket(params.task),
						rounds: reviewedShas.size,
						blocks: [...reviewedShas.values()].filter(Boolean).length,
						diff: parseShortstat(git(wt.dir, ["diff", "--shortstat", wt.base, tip])),
					}),
				);
			} catch {
				/* a log failure must not hide the verdict */
			}
			if (v.verdict === "pass") {
				// Steering that arrived during the review was never reviewed: apply it, then review again.
				if (afterPass(task.pending.length) === "deliver") break;
				workerPrompt = buildSteerPrompt();
				workerLabel = "worker steer";
				continue;
			}
			blocks++;
			if (blocks >= cfg.max_review_rounds) {
				return {
					status: "needs_help",
					outcome: "block",
					message: `reviewer BLOCKed ${blocks}x (max_review_rounds=${cfg.max_review_rounds}); branch ${wt.branch} in ${wt.dir}. Latest findings:\n${clipMessage(v.findings)}`,
				};
			}
			workerPrompt = buildFixPrompt({ findings: v.findings, round: blocks, max: cfg.max_review_rounds });
			workerLabel = `worker fix ${blocks}`;
		}

		const n = commitCount(wt.dir, wt.base, tip);
		const summary = `review PASS after ${reviews} round(s), first review ${firstReview}; ${n} commit(s) on ${wt.branch}`;
		if (!canOpenPr(wt.dir)) {
			return { status: "done", outcome: "pass", message: `${summary}. No GitHub remote/gh here: branch ready in ${wt.dir}, not pushed.` };
		}
		const d = await phase("deliver", "worker", buildDeliveryPrompt({ branch: wt.branch, defaultBranch: wt.baseRef, task: params.task }));
		prUrl = findPrUrl(d.output);
		const dFailure = workerFailure(d);
		if (prUrl) return { status: "done", outcome: "pass", message: `${summary}. PR: ${prUrl}` };
		return {
			status: "needs_help",
			outcome: "pass",
			message: `${summary}, but no PR URL came back${dFailure ? ` (${dFailure})` : ""}. Branch ${wt.branch} in ${wt.dir}; check push/gh. Worker said: ${clipMessage(d.output, 400)}`,
		};
	};

	const done = (async (): Promise<TaskEnd> => {
		let end: TaskEnd;
		try {
			end = await pipeline();
		} catch (e) {
			end =
				e instanceof StoppedError || task.abort.signal.aborted
					? { status: "stopped", outcome: "stopped", message: "stopped by parent" }
					: e instanceof WorkerNeedsHelp
						? { status: "needs_help", outcome: "stopped", message: e.message }
						: { status: "error", outcome: "error", message: `engine error: ${(e as Error).message}` };
		}
		task.finished = true;
		task.state.finishedAt = Date.now();
		writeResult(dir, {
			...end,
			...baseInfo,
			tip,
			pr_url: prUrl,
			worker: spec.raw,
			reviewer: reviewerSpec.raw,
			reviews: reviewLog,
			usage: totals,
			output: end.message,
		});
		writeStatus(dir, { status: end.status, message: end.message });
		task.phase = end.status;
		refreshTask(task);
		sendNotification(pi, task.state, id, { status: end.status, message: end.message });
		return end;
	})();

	const summary = [
		`worker: ${spec.raw}`,
		`reviewer: ${reviewerSpec.raw}`,
		`branch: ${wt.branch}`,
		`worktree: ${wt.dir}`,
		`why: ${why}`,
	].join("\n");
	return { task, done, summary };
}

/** Deliver a manager message to an active managed task. */
function messageTask(id: string, message: AgentMessage): boolean {
	const task = tasks.get(id);
	if (!task || task.finished || task.abort.signal.aborted) return false;
	if (message.type === "stop") {
		task.state.collected = true; // the manager asked for this; no echo notification
		task.abort.abort();
		return true;
	}
	if (task.child?.role === "worker" && processIsRunning(task.child.state)) writeMessage(task.child.dir, message);
	else task.pending.push(formatSteerMessage(message));
	return true;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SpawnParams = Type.Object({
	role: Type.Optional(
		StringEnum(["worker", "reviewer"] as const, {
			description: "Agent role (default worker); selects default prompt template. Managed mode (size) is always a worker",
		}),
	),
	task: Type.String({ description: "Self-contained task contract passed to the subagent" }),
	class: Type.Optional(
		StringEnum(TASK_CLASSES, { description: "Managed mode: task class the draw scores on (default tooling)" }),
	),
	size: Type.Optional(
		StringEnum(["S", "M", "L", "XL"] as const, {
			description: "Managed mode: task size. Draws the worker model from the size's class, then worktree -> worker -> fresh review -> fix loop -> PR/branch",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"Model for the subagent as provider/model[:effort] (plain mode: defaults to the current session's default model; managed mode: skips the draw)",
		}),
	),
	prompt_template: Type.Optional(Type.String({ description: "Override the default prompt template for the role" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent process (defaults to current cwd)" })),
	async: Type.Optional(Type.Boolean({ description: "Return a handle and notify/ping when done instead of blocking (default: false; true in managed mode)" })),
	tools: Type.Optional(Type.String({ description: "Comma-separated tool allowlist for the subagent" })),
});

const AgentIdParams = Type.Object({
	agent_id: Type.String({ description: "Subagent id returned by spawn_agent" }),
});

const AwaitParams = Type.Object({
	agent_id: Type.String({ description: "Subagent id returned by spawn_agent" }),
	timeout_ms: Type.Optional(Type.Number({ description: "Maximum time to wait for a status signal", default: DEFAULT_AWAIT_TIMEOUT_MS })),
});

const PingParams = Type.Object({
	agent_id: Type.String({ description: "Subagent id to ping" }),
	status: StringEnum(["done", "needs_help", "error"] as const, { description: "New status" }),
	message: Type.Optional(Type.String({ description: "Optional human-readable detail" })),
});

const SendMessageParams = Type.Object({
	agent_id: Type.String({ description: "Subagent id to send a message to" }),
	type: StringEnum(["steer", "stop", "context"] as const, { description: "Message type" }),
	content: Type.String({ description: "Human-readable message content" }),
});

export default function (pi: ExtensionAPI) {
	// If this process is a subagent, start the steer watcher so parent messages
	// are injected as user messages and cannot be ignored by the agent.
	pi.on("session_start", async (_event, ctx) => {
		startSteerWatcher(pi, ctx);
		if (ctx.mode === "tui") {
			if (widgetTimer) clearInterval(widgetTimer);
			widgetTimer = setInterval(() => updateWidget(pi, ctx), 4000);
			updateWidget(pi, ctx);
		}
	});

	pi.registerTool({
		name: "spawn_agent",
		label: "Spawn agent",
		description:
			"Spawn a fresh pi process. Managed mode: pass `size` (S|M|L|XL) and no model. The engine then draws the worker model from the configured class for that size, creates a git worktree, runs the worker (which runs the repo's own checks and commits), starts a fresh reviewer on the other provider, sends BLOCK findings back to the same worker, and finally opens a PR (GitHub remote + gh) or leaves the branch ready. It reports with a follow-up ping (done / needs_help) and logs one run row; it defaults to async. Plain mode (no `size`): spawn one pi process as a worker or reviewer with an explicit model/prompt_template/cwd; with async=false the tool blocks until it exits, with async=true it returns a handle and the parent receives a follow-up message when the subagent finishes or calls agent_ping. The parent can steer a running async subagent with send_agent_message; the subagent receives the steer as an injected user message. In plain mode, pass model explicitly if the subagent needs a different model from the session default.",
		parameters: SpawnParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const role = (params.role ?? "worker") as string;
			const cwd = params.cwd || ctx.cwd;

			if (params.size) {
				if (role !== "worker") throw new Error("size (managed mode) only applies to role worker; the engine starts the reviewer itself");
				const asyncRun = params.async ?? true;
				const { task, done, summary } = startManaged(pi, ctx, { ...params, size: params.size as Size });
				if (asyncRun) {
					done.catch(() => {});
					return {
						content: [
							{
								type: "text",
								text: `Spawned managed task ${task.id} (size ${params.size}).\n${summary}\nIt runs worker → fresh review → fixes in the background; you get a follow-up ping when it is done or needs help (or use await_agent).`,
							},
						],
						details: { agent_id: task.id, size: params.size, async: true },
					};
				}
				if (signal) signal.addEventListener("abort", () => task.abort.abort(), { once: true });
				const end = await done;
				task.state.collected = true;
				tasks.delete(task.id);
				return {
					content: [{ type: "text", text: `${summary}\n\n${end.status}: ${end.message}` }],
					details: { agent_id: task.id, end },
					isError: end.status === "error",
				};
			}

			const model = params.model;
			const promptTemplate = params.prompt_template || DEFAULT_PROMPTS[role];
			const piArgs = ["--no-session", ...plainSkillArgs(cwd, role)];
			if (model) piArgs.push("--model", model);
			if (promptTemplate) piArgs.push("--prompt-template", promptTemplate);
			if (params.tools) piArgs.push("--tools", params.tools);

			// Only SYNC spawns tie the child's lifetime to the tool-call abort
			// signal. Async workers must survive turn aborts (Esc) in the parent;
			// they are reaped via stop_agent or session_shutdown instead.
			const { agentId, dir, state, promise } = launchAgent(ctx, {
				role,
				model,
				cwd,
				piArgs,
				prompt: params.task,
				signal: params.async ? undefined : signal,
			});
			const modelName = state.modelName;

			// Async: finalize on completion and notify parent.
			if (params.async) {
				promise.then((result) => finalizeAgent(pi, agentId, state, result)).catch(() => {});
				watchStatus(pi, agentId, state);
				const modelText = model ? ` (${model})` : "";
				return {
					content: [
						{
							type: "text",
							text: `Spawned ${role} ${agentId}${modelText}. It will run in the background; use await_agent or wait for the follow-up ping.`,
						},
					],
					details: { agent_id: agentId, dir, model, modelName, prompt_template: promptTemplate, async: true },
				};
			}

			// Sync: block until done.
			const result = await promise;
			await finalizeAgent(pi, agentId, state, result);
			state.collected = true;
			cleanup(agentId);
			const isError = result.exitCode !== 0 || !!result.errorMessage;
			const text = result.output || result.stderr || "(no output)";
			return {
				content: [{ type: "text", text }],
				details: { agent_id: agentId, result },
				isError,
			};
		},
	});

	pi.registerTool({
		name: "await_agent",
		label: "Await agent",
		description:
			"Block until a subagent writes a status signal. Uses filesystem events, not polling. Returns the status and captured result.",
		parameters: AwaitParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = agents.get(params.agent_id) ?? tasks.get(params.agent_id)?.state;
			const dir = ownedAgentDir(ctx, params.agent_id);
			if (!dir) throw new Error(`No subagent ${params.agent_id} belongs to this Pi session`);
			const timeoutMs = params.timeout_ms ?? DEFAULT_AWAIT_TIMEOUT_MS;

			const status = await new Promise<{ status: string; message?: string }>((resolve, reject) => {
				const existing = readStatus(dir);
				if (existing && existing.status !== "running") {
					resolve(existing);
					return;
				}
				const timer = setTimeout(() => {
					watcher.close();
					reject(new Error(`Timeout waiting for subagent ${params.agent_id}`));
				}, timeoutMs);
				const statusPath = path.join(dir, "status.json");
				const watcher = fs.watch(dir, (eventType, filename) => {
					if (filename !== "status.json" || !fs.existsSync(statusPath)) return;
					const s = readStatus(dir);
					if (s && s.status !== "running") {
						clearTimeout(timer);
						watcher.close();
						resolve(s);
					}
				});
			});

			const result = readResult(dir);
			if (state && isRunning(params.agent_id) !== true) {
				state.collected = true;
				cleanup(params.agent_id);
			}
			return {
				content: [{ type: "text", text: describeStatus(params.agent_id, status, result as { output?: string; stderr?: string } | null) }],
				details: { agent_id: params.agent_id, status, result },
				isError: status.status === "error",
			};
		},
	});

	pi.registerTool({
		name: "agent_ping",
		label: "Agent ping",
		description:
			"Signal the parent session with done, needs_help, or error. A subagent pinging needs_help for its own id waits for send_agent_message and receives the reply as this tool's result. On timeout (default 5 minutes) it stays needs_help. The parent receives a follow-up ping in TUI mode; in print/json mode the parent calls await_agent.",
		parameters: PingParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			// Only the caller's own id, or an agent owned by this session's tree.
			const dir = resolvePingDir(SUBAGENTS_ROOT, params.agent_id, {
				selfId: process.env.PI_EXT_SUBAGENT_ID,
				selfDir: process.env.PI_EXT_SUBAGENT_DIR,
				owner: ownerId(ctx),
			});
			if (!dir) {
				return {
					content: [{ type: "text", text: `Cannot ping ${params.agent_id}: it is not this subagent or an agent owned by this session` }],
					details: { agent_id: params.agent_id },
					isError: true,
				};
			}
			ensureAgentDir(dir);
			if (params.status === "needs_help" && params.agent_id === process.env.PI_EXT_SUBAGENT_ID) {
				const details = { agent_id: params.agent_id, status: "needs_help" };
				if (waitingForReply.has(dir)) {
					return { content: [{ type: "text", text: "Already waiting for a parent reply." }], details, isError: true };
				}
				waitingForReply.add(dir);
				try {
					writeStatus(dir, { status: params.status, message: params.message });
					const reply = await waitForReply(() => readAndDeleteMessages(dir, 1)[0], replyTimeout(ctx.cwd), STEER_POLL_MS, signal);
					if (reply.kind === "reply") {
						writeStatus(dir, { status: "running" });
						const text = reply.message.type === "stop" ? formatSteerMessage(reply.message) : (reply.message.content ?? "");
						return { content: [{ type: "text", text }], details: { ...details, status: "running" } };
					}
					const reason = reply.kind === "timeout" ? "Timed out waiting for a parent reply" : "Waiting for a parent reply was aborted";
					return { content: [{ type: "text", text: `${reason}. Stop work and report the blocker in your final response.` }], details };
				} finally {
					waitingForReply.delete(dir);
				}
			}
			writeStatus(dir, { status: params.status, message: params.message });
			return {
				content: [
					{
						type: "text",
						text: `Pinged parent for ${params.agent_id}: ${params.status}`,
					},
				],
				details: { agent_id: params.agent_id, status: params.status },
			};
		},
	});

	pi.registerTool({
		name: "send_agent_message",
		label: "Send agent message",
		description:
			"Send a message to a running subagent or active managed task. If the subagent is waiting in agent_ping, the message is returned as its reply instead of being injected as a user message. If the target is no longer running and no managed task can deliver it, returns an error. Types: steer (change direction), stop (abort and exit), context (add missing context).",
		parameters: SendMessageParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const dir = ownedAgentDir(ctx, params.agent_id);
			if (!dir) throw new Error(`No subagent ${params.agent_id} belongs to this Pi session`);
			const message = { type: params.type, content: params.content };
			if (!messageTask(params.agent_id, message)) {
				const state = agents.get(params.agent_id);
				if (!state || !processIsRunning(state)) {
					const lastStatus = readStatus(dir)?.status ?? readLive(dir)?.status ?? "unknown";
					return {
						content: [{ type: "text", text: messageNotDelivered(params.agent_id, lastStatus) }],
						details: { agent_id: params.agent_id, type: params.type },
						isError: true,
					};
				}
				writeMessage(dir, message);
			}
			return {
				content: [{ type: "text", text: `Sent ${params.type} message to ${params.agent_id}` }],
				details: { agent_id: params.agent_id, type: params.type },
			};
		},
	});

	pi.registerTool({
		name: "agent_status",
		label: "Agent status",
		description: "Read the current status of a subagent without blocking.",
		parameters: AgentIdParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const state = agents.get(params.agent_id);
			const dir = ownedAgentDir(ctx, params.agent_id);
			if (!dir) {
				return {
					content: [{ type: "text", text: `No subagent ${params.agent_id} belongs to this Pi session` }],
					details: { agent_id: params.agent_id },
					isError: true,
				};
			}
			const status = readStatus(dir);
			const result = readResult(dir);
			const live = readLive(dir);
			const running = isRunning(params.agent_id);
			return {
				content: [
					{
						type: "text",
						text: status
							? `Subagent ${params.agent_id} is ${status.status}${live ? ` — ${live.activity}` : ""}`
							: `Subagent ${params.agent_id} has not reported status yet${live ? ` (running: ${live.activity})` : ""}`,
					},
				],
				details: { agent_id: params.agent_id, status, result, live, running },
			};
		},
	});

	pi.registerTool({
		name: "list_agents",
		label: "List agents",
		description: "List active and recently finished subagents owned by this Pi session.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const ids: { agent_id: string; status?: string; activity?: string; running?: boolean }[] = [];
			for (const { id, dir, live } of scanAgentDirs<LiveFile>(SUBAGENTS_ROOT, ownerId(ctx))) {
				const status = readStatus(dir);
				ids.push({
					agent_id: id,
					status: status?.status ?? (live.status || undefined),
					activity: live.activity,
					running: isRunning(id) ?? undefined,
				});
			}
			return {
				content: [
					{
						type: "text",
						text: ids
							.map((i) => `${i.agent_id}: ${i.status || "no status"}${i.activity ? ` — ${truncate(i.activity, 60)}` : ""}`)
							.join("\n"),
					},
				],
				details: { agents: ids },
			};
		},
	});

	pi.registerTool({
		name: "stop_agent",
		label: "Stop agent",
		description: "Send SIGTERM to a running subagent and mark it stopped.",
		parameters: AgentIdParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = tasks.get(params.agent_id);
			if (task && !task.finished && task.state.ownerId === ownerId(ctx)) {
				// The pipeline unwinds, kills the running phase, logs the run as "stopped".
				messageTask(task.id, { type: "stop" });
				writeStatus(task.dir, { status: "stopped", message: "Stopped by parent" });
				return {
					content: [{ type: "text", text: `Stopped ${params.agent_id}` }],
					details: { agent_id: params.agent_id },
				};
			}
			const state = agents.get(params.agent_id);
			if (state && state.ownerId === ownerId(ctx)) {
				killAgent(state);
				writeStatus(state.dir, { status: "stopped", message: "Stopped by parent" });
				cleanup(params.agent_id);
				return {
					content: [{ type: "text", text: `Stopped ${params.agent_id}` }],
					details: { agent_id: params.agent_id },
				};
			}
			return {
				content: [{ type: "text", text: `No running subagent ${params.agent_id}` }],
				details: { agent_id: params.agent_id },
				isError: true,
			};
		},
	});

	pi.on("session_shutdown", () => {
		if (widgetTimer) {
			clearInterval(widgetTimer);
			widgetTimer = null;
		}
		for (const task of tasks.values()) task.abort.abort();
		for (const [agentId, state] of agents) {
			killAgent(state);
			cleanup(agentId);
		}
	});
}
