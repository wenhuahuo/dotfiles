/**
 * Antigravity CLI (`agy`) Model Provider
 *
 * Registers an `agy` provider backed by persistent headless `agy` sessions
 * (`agy --input-format stream-json --output-format stream-json`).
 * agy runs its own tools inside its own agent loop and returns the final answer text to pi,
 * so `agy/<model>` works natively in `/model` and in the `subagent` tool's `model` parameter.
 *
 * Thinking levels map to `--effort` via model `thinkingLevelMap`. Conversation state survives
 * process restarts, aborts, and idle reaping through `--conversation <id>`.
 *
 * Environment variables:
 * - `AGY_BIN`: agy executable path (default "agy")
 * - `AGY_SKIP_PERMISSIONS`: set to "0" to omit `--dangerously-skip-permissions`
 * - `AGY_MODELS`: comma-separated model IDs overriding catalog discovery
 */

import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	contentText,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "agy";
const API_ID = "agy-cli";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const SESSION_STORE_PATH = path.join(AGENT_DIR, "agy-bridge-sessions.json");
const IDLE_REAP_MS = 10 * 60 * 1000;

const EFFORT_LEVELS: Record<string, string | null> = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

interface ModelSpec {
	id: string;
	label: string;
	effort: boolean;
}

const FALLBACK_MODELS: ModelSpec[] = [
	{ id: "gemini-4-neon", label: "Gemini Neon", effort: true },
	{ id: "gemini-4-carbon", label: "Gemini Carbon", effort: true },
	{ id: "gemini-helium", label: "Gemini Helium", effort: true },
	{ id: "gemini-4-hydrogen", label: "Gemini Hydrogen", effort: true },
	{ id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", effort: false },
	{ id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", effort: false },
];

interface PersistedSession {
	conversationId: string;
	modelId: string;
	firstUserHash: string;
	sentUserCount: number;
	updatedAt: number;
}

function loadSessionStore(): Record<string, PersistedSession> {
	try {
		if (fs.existsSync(SESSION_STORE_PATH)) {
			return JSON.parse(fs.readFileSync(SESSION_STORE_PATH, "utf8"));
		}
	} catch {}
	return {};
}

const persistedSessions: Record<string, PersistedSession> = loadSessionStore();
let saveTimer: NodeJS.Timeout | undefined;
function saveSessionStore() {
	if (saveTimer) return;
	saveTimer = setTimeout(() => {
		saveTimer = undefined;
		try {
			fs.mkdirSync(path.dirname(SESSION_STORE_PATH), { recursive: true });
			fs.writeFileSync(SESSION_STORE_PATH, JSON.stringify(persistedSessions, null, 2));
		} catch {}
	}, 250);
	saveTimer.unref?.();
}

function shortHash(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

interface StreamEvent {
	event?: string;
	conversation_id?: string;
	step_update?: {
		step_index?: number;
		state?: string;
		step_type?: string;
		text_delta?: string;
		tool_name?: string;
		tool_info?: { parameters?: Record<string, unknown> };
	};
	result?: {
		conversation_id?: string;
		status?: string;
		response?: string;
		error?: string;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_tokens?: number;
			total_tokens?: number;
		};
		denied_actions?: Array<{ action?: string; display_name?: string }>;
	};
}

interface AgyEntry {
	key: string;
	modelId: string;
	effort?: string;
	proc?: ChildProcessWithoutNullStreams;
	conversationId?: string;
	firstUserHash?: string;
	sentUserCount: number;
	idleTimer?: NodeJS.Timeout;
	stderrTail: string[];
	lastToolStepIndex?: number;
	onEvent?: (ev: StreamEvent) => void;
	onExit?: (code: number | null, error?: Error) => void;
	decoder: StringDecoder;
	lineBuffer: string;
}

const pool = new Map<string, AgyEntry>();

function agyBin(): string {
	return process.env.AGY_BIN || "agy";
}

function killTree(proc?: ChildProcessWithoutNullStreams) {
	if (!proc || proc.exitCode !== null) return;
	const pid = proc.pid;
	if (process.platform === "win32" && pid) {
		execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
	} else {
		try {
			proc.kill("SIGTERM");
		} catch {}
	}
}

function disposeEntry(entry: AgyEntry) {
	if (entry.idleTimer) clearTimeout(entry.idleTimer);
	entry.idleTimer = undefined;
	entry.onEvent = undefined;
	entry.onExit = undefined;
	const proc = entry.proc;
	entry.proc = undefined;
	if (proc) {
		try {
			proc.stdin.end();
		} catch {}
		setTimeout(() => killTree(proc), 1500).unref?.();
	}
}

function scheduleIdleReap(entry: AgyEntry) {
	if (entry.idleTimer) clearTimeout(entry.idleTimer);
	entry.idleTimer = setTimeout(() => {
		if (entry.onEvent) return;
		disposeEntry(entry);
	}, IDLE_REAP_MS);
	entry.idleTimer.unref?.();
}

function ensureProcess(entry: AgyEntry, modelId: string, effort: string | undefined, cwd: string, resumeConversationId?: string) {
	const live = entry.proc && entry.proc.exitCode === null && entry.modelId === modelId && entry.effort === effort;
	if (live) return;
	if (entry.proc) disposeEntry(entry);

	const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--model", modelId];
	if (effort) args.push("--effort", effort);
	if (!["0", "false", "no"].includes((process.env.AGY_SKIP_PERMISSIONS || "").toLowerCase())) {
		args.push("--dangerously-skip-permissions");
	}
	if (resumeConversationId) args.push("--conversation", resumeConversationId);

	const proc = spawn(agyBin(), args, {
		cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});

	entry.proc = proc;
	entry.modelId = modelId;
	entry.effort = effort;
	entry.lineBuffer = "";
	entry.decoder = new StringDecoder("utf8");
	entry.stderrTail = [];

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let ev: StreamEvent;
		try {
			ev = JSON.parse(trimmed);
		} catch {
			if (/^(error:|agy:|Error:)/.test(trimmed)) {
				entry.stderrTail.push(trimmed);
				if (entry.stderrTail.length > 20) entry.stderrTail.shift();
			}
			return;
		}
		if (ev.conversation_id) entry.conversationId = ev.conversation_id;
		if (ev.result?.conversation_id) entry.conversationId = ev.result.conversation_id;
		entry.onEvent?.(ev);
	};

	proc.stdout.on("data", (chunk: Buffer) => {
		entry.lineBuffer += entry.decoder.write(chunk);
		let idx: number;
		while ((idx = entry.lineBuffer.indexOf("\n")) >= 0) {
			const line = entry.lineBuffer.slice(0, idx);
			entry.lineBuffer = entry.lineBuffer.slice(idx + 1);
			handleLine(line);
		}
	});

	proc.stderr.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString("utf8").split(/\r?\n/)) {
			if (line.trim()) {
				entry.stderrTail.push(line);
				if (entry.stderrTail.length > 20) entry.stderrTail.shift();
			}
		}
	});

	proc.on("error", (err) => {
		if (entry.proc !== proc) return;
		entry.proc = undefined;
		entry.onExit?.(null, err);
	});

	proc.on("exit", (code) => {
		if (entry.proc !== proc) return;
		const tail = entry.lineBuffer + entry.decoder.end();
		if (tail.trim()) handleLine(tail);
		entry.proc = undefined;
		entry.onExit?.(code);
	});
}

function runAgyTurn(
	entry: AgyEntry,
	opts: {
		modelId: string;
		effort?: string;
		cwd: string;
		resumeConversationId?: string;
		prompt: string;
		signal?: AbortSignal;
		onText: (delta: string) => void;
		onTool: (name: string, summary: string) => void;
		onRawEvent?: (ev: unknown) => void;
	},
): Promise<NonNullable<StreamEvent["result"]>> {
	return new Promise((resolve, reject) => {
		ensureProcess(entry, opts.modelId, opts.effort, opts.cwd, opts.resumeConversationId);
		const proc = entry.proc;
		if (!proc) return reject(new Error("Failed to spawn agy process"));

		let settled = false;
		let assembledText = "";

		const cleanup = () => {
			entry.onEvent = undefined;
			entry.onExit = undefined;
			opts.signal?.removeEventListener("abort", onAbort);
		};

		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			disposeEntry(entry);
			reject(Object.assign(new Error("Aborted by user"), { aborted: true }));
		};

		if (opts.signal?.aborted) {
			onAbort();
			return;
		}

		entry.onEvent = (ev) => {
			try {
				opts.onRawEvent?.(ev);
			} catch {}
			if (ev.event === "step_update" && ev.step_update) {
				const su = ev.step_update;
				if (su.step_type === "agent_response" && su.text_delta) {
					assembledText += su.text_delta;
					opts.onText(su.text_delta);
				} else if (su.step_type === "tool" && su.state === "ACTIVE" && su.step_index !== entry.lastToolStepIndex) {
					entry.lastToolStepIndex = su.step_index;
					const name = su.tool_name || "tool";
					let summary = "";
					const params = su.tool_info?.parameters;
					if (params) {
						const first = Object.values(params).find((v) => typeof v === "string") as string | undefined;
						summary = first ? (first.length > 160 ? first.slice(0, 160) + "…" : first) : JSON.stringify(params).slice(0, 160);
					}
					opts.onTool(name, summary);
				}
			} else if (ev.event === "result" && ev.result) {
				if (settled) return;
				settled = true;
				cleanup();
				scheduleIdleReap(entry);
				if (entry.conversationId) {
					persistedSessions[entry.key] = {
						conversationId: entry.conversationId,
						modelId: entry.modelId,
						firstUserHash: entry.firstUserHash || "",
						sentUserCount: entry.sentUserCount,
						updatedAt: Date.now(),
					};
					saveSessionStore();
				}
				if (ev.result.status === "ERROR") {
					reject(new Error(ev.result.error || `agy turn failed: ${entry.stderrTail.join("\n")}`));
				} else {
					if (!ev.result.response && assembledText) ev.result.response = assembledText;
					resolve(ev.result);
				}
			}
		};

		entry.onExit = (code, error) => {
			if (settled) return;
			settled = true;
			cleanup();
			const details = entry.stderrTail.length ? `\n${entry.stderrTail.slice(-8).join("\n")}` : "";
			reject(error || new Error(`agy process exited unexpectedly (code=${code}).${details}`));
		};

		opts.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			proc.stdin.write(JSON.stringify({ event: "user", message: { content: opts.prompt } }) + "\n");
		} catch (err) {
			if (!settled) {
				settled = true;
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		}
	});
}

function resolveCwd(systemPrompt: string): string {
	const m = systemPrompt.match(/<cwd>\s*([^<]+?)\s*<\/cwd>/);
	if (m && fs.existsSync(m[1].trim())) return m[1].trim();
	return process.cwd();
}

function extractRoleInstructions(systemPrompt: string): string {
	if (!systemPrompt) return "";
	let cleaned = systemPrompt;
	const skillsIdx = cleaned.indexOf("The following skills provide specialized instructions for specific tasks.");
	const skillsTagIdx = cleaned.indexOf("<skills>");
	const cut = skillsIdx >= 0 && skillsTagIdx >= 0 ? Math.min(skillsIdx, skillsTagIdx) : Math.max(skillsIdx, skillsTagIdx);
	if (cut >= 0) cleaned = cleaned.slice(0, cut);

	const parts: string[] = [];
	const proj = cleaned.match(/<project_context>([\s\S]*?)<\/project_context>/);
	if (proj && proj[1].trim()) parts.push(proj[1].trim());

	const wrapped = cleaned.match(/<agent_instructions>([\s\S]*?)<\/agent_instructions>/);
	if (wrapped && wrapped[1].trim()) {
		parts.push(wrapped[1].trim());
	} else {
		const activeIdx = cleaned.indexOf("<active_agent ");
		if (activeIdx >= 0) parts.push(cleaned.slice(activeIdx).trim());
	}
	return parts.join("\n\n");
}

function buildPromptForTurn(entry: AgyEntry, context: TranscriptContext, systemPrompt: string) {
	const users = context.messages
		.filter((m) => m.role === "user")
		.map((m) => contentText(m.content).trim())
		.filter(Boolean);

	const firstUser = users[0] || "";
	const firstHash = shortHash(firstUser);
	const sentCount = entry.sentUserCount ?? 0;
	const sameRoot = !entry.firstUserHash || entry.firstUserHash === firstHash;
	const hasNewUsers = users.length > sentCount;
	const roleInstructions = extractRoleInstructions(systemPrompt);
	const newTexts = sameRoot && hasNewUsers ? users.slice(sentCount) : [users[users.length - 1] || ""];

	if (sameRoot && (sentCount === 0 || hasNewUsers || entry.conversationId)) {
		const body = newTexts.join("\n\n") || "(continue)";
		const prompt = sentCount === 0 && roleInstructions
			? `# Role and Project Instructions\n${roleInstructions}\n\n# Task\n${body}`
			: body;
		return { prompt, nextSentUserCount: users.length, nextFirstUserHash: firstHash, canResumeLive: true };
	}

	const digestLines: string[] = [];
	let total = 0;
	const recent = context.messages.filter((m) => m.role === "user" || m.role === "assistant").slice(-24);
	for (const m of recent) {
		const text = contentText(m.content).trim();
		if (!text) continue;
		const label = m.role === "user" ? "User" : "Assistant";
		const chunk = `${label}: ${text.slice(0, 6000)}\n`;
		digestLines.push(chunk);
		total += chunk.length;
		if (total > 60000) break;
	}
	const header = roleInstructions ? `# Role and Project Instructions\n${roleInstructions}\n\n` : "";
	const prompt = `${header}# Prior Conversation Context (transcript replay after session reset)\n${digestLines.join("\n")}\n\n# Latest Instruction\n${newTexts.join("\n\n")}`;
	return { prompt, nextSentUserCount: users.length, nextFirstUserHash: firstHash, canResumeLive: false };
}

function isEffortCapableModel(id: string): boolean {
	return !id.startsWith("gemini-pro-orchestrator");
}

function toModelConfigs(specs: ModelSpec[]) {
	return specs.map(({ id, label, effort }) => ({
		type: "chat" as const,
		id,
		name: label,
		api: API_ID as unknown as Api,
		reasoning: effort,
		...(effort ? { thinkingLevelMap: { ...EFFORT_LEVELS } } : {}),
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		label: "via agy",
	}));
}

function groupAgyModelList(rows: Array<{ id: string; label: string }>): ModelSpec[] {
	const byId = new Map<string, ModelSpec>();
	for (const { id, label } of rows) {
		if (!id.startsWith("gemini-")) continue;
		const stripped = id.replace(/-(low|medium|high|xhigh)$/, "");
		const cleanLabel = label.replace(/\s*\((Low|Medium|High|XHigh)\)\s*$/i, "").trim();
		if (!byId.has(stripped)) {
			byId.set(stripped, { id: stripped, label: cleanLabel, effort: isEffortCapableModel(stripped) });
		}
	}
	return [...byId.values()];
}

async function fetchAgyModels(): Promise<ModelSpec[]> {
	if (process.env.AGY_MODELS) {
		const ids = process.env.AGY_MODELS.split(",").map((s) => s.trim()).filter(Boolean);
		return groupAgyModelList(ids.map((id) => ({ id, label: id })));
	}
	return new Promise((resolve) => {
		const proc = spawn(agyBin(), ["models"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		let out = "";
		let quiet: NodeJS.Timeout | undefined;
		const finish = () => {
			if (quiet) clearTimeout(quiet);
			clearTimeout(hardTimer);
			try { proc.kill(); } catch {}
			const rows: Array<{ id: string; label: string }> = [];
			for (const line of out.split(/\r?\n/)) {
				const m = line.match(/^([a-zA-Z0-9._-]+)\t(.+)$/);
				if (m) rows.push({ id: m[1], label: m[2].trim() });
			}
			const grouped = groupAgyModelList(rows);
			resolve(grouped.length > 0 ? grouped : FALLBACK_MODELS);
		};
		const hardTimer = setTimeout(finish, 15_000);
		hardTimer.unref?.();
		proc.stdout.on("data", (d: Buffer) => {
			out += d.toString("utf8");
			if (quiet) clearTimeout(quiet);
			quiet = setTimeout(finish, 2000);
			quiet.unref?.();
		});
		proc.on("error", () => finish());
		proc.on("close", () => finish());
	});
}

function resolveEffort(model: Model<Api>, reasoning: string | undefined): string | undefined {
	if (!isEffortCapableModel(model.id)) return undefined;
	const mapped = reasoning ? model.thinkingLevelMap?.[reasoning as keyof typeof model.thinkingLevelMap] : undefined;
	return (typeof mapped === "string" && mapped) || "medium";
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		name: "Antigravity CLI (agy)",
		baseUrl: "http://127.0.0.1",
		apiKey: "agy-cli-local",
		api: API_ID as unknown as Api,
		models: toModelConfigs(FALLBACK_MODELS),
		refreshModels: async () => toModelConfigs(await fetchAgyModels()),

		streamSimple: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
			const stream = createAssistantMessageEventStream();
			const msg: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "pending",
				timestamp: Date.now(),
			};

			void (async () => {
				stream.push({ type: "start", partial: msg });

				const systemPrompt = getCurrentSystemPrompt(context.messages);
				const cwd = resolveCwd(systemPrompt);
				const effort = resolveEffort(model, options?.reasoning);
				const sessionKey = options?.sessionId || `hash:${shortHash(JSON.stringify(context.messages.slice(0, 2)))}`;
				const persistKey = `${sessionKey}:${model.id}`;

				let entry = pool.get(persistKey);
				if (!entry) {
					entry = { key: persistKey, modelId: model.id, sentUserCount: 0, stderrTail: [], decoder: new StringDecoder("utf8"), lineBuffer: "" };
					const users = context.messages.filter((m) => m.role === "user").map((m) => contentText(m.content).trim()).filter(Boolean);
					const firstHash = users[0] ? shortHash(users[0]) : "";
					let saved = persistedSessions[persistKey];
					if (!saved && firstHash) {
						saved = Object.values(persistedSessions)
							.filter((s) => s.modelId === model.id && s.firstUserHash === firstHash && users.length >= s.sentUserCount)
							.sort((a, b) => b.updatedAt - a.updatedAt)[0];
					}
					if (saved) {
						entry.conversationId = saved.conversationId;
						entry.firstUserHash = saved.firstUserHash;
						entry.sentUserCount = saved.sentUserCount;
					}
					pool.set(persistKey, entry);
				}

				let textIndex = -1;
				let textOpen = false;
				let thinkIndex = -1;
				let thinkOpen = false;
				let streamedText = "";

				const closeThinking = () => {
					if (thinkOpen && thinkIndex >= 0) {
						const block = msg.content[thinkIndex];
						const content = block.type === "thinking" ? block.thinking : "";
						msg.content[thinkIndex] = { type: "thinking", thinking: content };
						stream.push({ type: "thinking_end", contentIndex: thinkIndex, content, partial: msg });
						thinkOpen = false;
					}
				};
				const closeText = (finalText?: string) => {
					if (textOpen && textIndex >= 0) {
						const block = msg.content[textIndex];
						const content = finalText !== undefined ? finalText : block.type === "text" ? block.text : "";
						msg.content[textIndex] = { type: "text", text: content };
						stream.push({ type: "text_end", contentIndex: textIndex, content, partial: msg });
						textOpen = false;
					}
				};
				const openText = () => {
					closeThinking();
					if (!textOpen) {
						textIndex = msg.content.length;
						msg.content.push({ type: "text", text: "" });
						textOpen = true;
						stream.push({ type: "text_start", contentIndex: textIndex, partial: msg });
					}
				};
				const appendToolNote = (name: string, summary: string) => {
					closeText();
					if (!thinkOpen) {
						thinkIndex = msg.content.length;
						msg.content.push({ type: "thinking", thinking: "" });
						thinkOpen = true;
						stream.push({ type: "thinking_start", contentIndex: thinkIndex, partial: msg });
					}
					const note = `[agy tool] ${name}${summary ? `: ${summary}` : ""}\n`;
					const block = msg.content[thinkIndex];
					if (block.type === "thinking") block.thinking += note;
					stream.push({ type: "thinking_delta", contentIndex: thinkIndex, delta: note, partial: msg });
				};

				const attemptTurn = async () => {
					const promptInfo = buildPromptForTurn(entry!, context, systemPrompt);
					const prevCount = entry!.sentUserCount;
					const prevFirst = entry!.firstUserHash;
					entry!.sentUserCount = promptInfo.nextSentUserCount;
					entry!.firstUserHash = promptInfo.nextFirstUserHash;
					const resumeId = promptInfo.canResumeLive ? entry!.conversationId : undefined;

					try {
						return await runAgyTurn(entry!, {
							modelId: model.id,
							effort,
							cwd,
							resumeConversationId: resumeId,
							prompt: promptInfo.prompt,
							signal: options?.signal,
							onText: (delta) => {
								openText();
								const block = msg.content[textIndex];
								if (block.type === "text") block.text += delta;
								streamedText += delta;
								stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: msg });
							},
							onTool: (name, summary) => appendToolNote(name, summary),
							onRawEvent: (ev) => {
								void options?.onProviderStreamEvent?.(ev, model);
							},
						});
					} catch (err) {
						entry!.sentUserCount = prevCount;
						entry!.firstUserHash = prevFirst;
						throw err;
					}
				};

				try {
					if (options?.onPayload) {
						await options.onPayload({ provider: PROVIDER_ID, model: model.id }, model);
					}

					const maxAttempts = 4;
					let result: NonNullable<StreamEvent["result"]> | undefined;
					for (let attempt = 1; attempt <= maxAttempts; attempt++) {
						try {
							result = await attemptTurn();
							break;
						} catch (err) {
							const isAbort = options?.signal?.aborted || (err as { aborted?: boolean })?.aborted;
							if (isAbort || streamedText.trim()) throw err;

							const errMsg = String((err as Error)?.message || err);
							const transient =
								/EOF/i.test(errMsg) ||
								/timeout|timed out|ECONNRESET|EPIPE|ECONNREFUSED|socket hang up/i.test(errMsg) ||
								/loadCodeAssist|Eligibility check failed|fetchAvailableModels|exited unexpectedly|spawn|fetch failed/i.test(errMsg) ||
								/\b(429|500|502|503|504)\b/.test(errMsg);
							if (!transient || attempt === maxAttempts) throw err;

							const savedConv = entry.conversationId;
							disposeEntry(entry);
							entry.conversationId = savedConv;
							const delayMs = Math.min(12000, 1500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
							await new Promise((r) => setTimeout(r, delayMs));
							if (options?.signal?.aborted) throw err;
						}
					}
					if (!result) throw new Error("agy turn failed without a result");

					closeThinking();
					const finalResponse = result.response ?? streamedText;
					if (finalResponse && !textOpen && !streamedText) {
						msg.content.push({ type: "text", text: finalResponse });
						textIndex = msg.content.length - 1;
						textOpen = true;
						stream.push({ type: "text_start", contentIndex: textIndex, partial: msg });
					}
					closeText(finalResponse || streamedText || undefined);

					const u = result.usage || {};
					const input = u.input_tokens || 0;
					const output = u.output_tokens || 0;
					const cacheRead = u.cache_read_tokens || 0;
					msg.usage = {
						input, output, cacheRead, cacheWrite: 0,
						totalTokens: u.total_tokens || input + output + cacheRead,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					};

					if (msg.content.length === 0 || (finalResponse === "" && result.denied_actions?.length)) {
						const denied = (result.denied_actions || []).map((d) => d.display_name || d.action).join(", ");
						msg.content.push({
							type: "text",
							text: denied ? `(agy produced no final text; denied permissions for: ${denied})` : "(agy completed with an empty response)",
						});
					}

					msg.stopReason = "stop";
					stream.push({ type: "done", reason: "stop", message: msg });
				} catch (err) {
					closeThinking();
					closeText();
					const aborted = options?.signal?.aborted || (err as { aborted?: boolean })?.aborted;
					msg.stopReason = aborted ? "aborted" : "error";
					msg.errorMessage = err instanceof Error ? err.message : String(err);
					stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: msg });
				}
			})();

			return stream;
		},
	});

	pi.on("session_shutdown", (_event, ctx) => {
		try {
			const sid = ctx.sessionManager?.getSessionId?.();
			for (const [key, entry] of pool.entries()) {
				if (!sid || key.startsWith(`${sid}:`)) {
					disposeEntry(entry);
					pool.delete(key);
				}
			}
		} catch {
			for (const entry of pool.values()) disposeEntry(entry);
			pool.clear();
		}
	});
}
