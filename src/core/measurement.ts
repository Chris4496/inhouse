import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { errorKind, fingerprint, type Attempt } from "./evaluation.ts";
import type { AgentEvent } from "../shared/types.ts";
import { messageText } from "../shared/attachments.ts";
import { isAbortMessage } from "../shared/interruption.ts";

interface Generation {
	turn: number;
	stopReason?: string;
	elapsedMs?: number;
	firstTokenMs?: number;
	input?: number;
	output?: number;
	cached?: number;
	thinkingChars: number;
	textChars: number;
	rawToolTags: boolean;
}

export class Measurement {
	started = Date.now();
	turn = 0;
	reply = "";
	replies: string[] = [];
	firstWord?: number;
	firstToken?: number;
	providerTurns = 0;
	inputTokens?: number;
	outputTokens?: number;
	cachedTokens?: number;
	peakContext?: number;
	compactions = 0;
	retries = 0;
	cuts = 0;
	malformedCalls = 0;
	questions = 0;
	answered = 0;
	confirmations = 0;
	tools: Attempt[] = [];
	issues: string[] = [];
	/** Only an intentional Stop in this turn can excuse the provider's abort response. */
	private requestedStop = false;
	readonly generations: Generation[] = [];
	private readonly toolStart = new WeakMap<Attempt, number>();
	private generationStart?: number;
	private generationFirst?: number;
	private thinkingChars = 0;
	private text = "";
	private readonly workspace: string;

	constructor(workspace: string) {
		this.workspace = workspace;
	}

	private relativePath(raw: string): string | undefined {
		if (/^(?:https?:|~[/\\])/i.test(raw)) return;
		const local = relative(this.workspace, resolve(this.workspace, raw));
		if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) return;
		return local.split(sep).join("/");
	}

	startTurn(): void {
		this.turn++;
		this.requestedStop = false;
		this.reply = "";
		this.resetGeneration();
	}

	expectStop() {
		this.requestedStop = true;
	}

	private resetGeneration(now?: number) {
		this.generationStart = now;
		this.generationFirst = undefined;
		this.thinkingChars = 0;
		this.text = "";
	}

	record(event: AgentEvent, now = Date.now()): void {
		const message = event.message as { role?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheRead?: number; totalTokens?: number } } | undefined;
		switch (event.type) {
			case "message_start":
				if (message?.role === "assistant") this.resetGeneration(now);
				break;
			case "message_update": {
				const delta = event.assistantMessageEvent as { type: string; delta?: string };
				if (delta?.delta && (delta.type === "text_delta" || delta.type === "thinking_delta")) {
					this.firstToken ??= now;
					this.generationFirst ??= now;
					if (delta.type === "thinking_delta") this.thinkingChars += delta.delta.length;
					else this.text += delta.delta;
				}
				if (delta?.type === "text_delta" && delta.delta) {
					if (delta.delta.trim()) this.firstWord ??= now;
					this.reply += delta.delta;
				}
				break;
			}
			case "message_end": {
				if (message?.role !== "assistant") return;
				this.providerTurns++;
				const cancelled = this.requestedStop && message.stopReason === "error" && isAbortMessage(message.errorMessage);
				if (message.stopReason === "error" && !cancelled) this.issues.push("model request failed");
				const usage = message.usage;
				if (usage?.input !== undefined) this.inputTokens = (this.inputTokens ?? 0) + usage.input;
				if (usage?.output !== undefined) this.outputTokens = (this.outputTokens ?? 0) + usage.output;
				if (usage?.cacheRead !== undefined) this.cachedTokens = (this.cachedTokens ?? 0) + usage.cacheRead;
				if (usage?.totalTokens) this.peakContext = Math.max(this.peakContext ?? 0, usage.totalTokens);
				if (message.stopReason === "length") this.cuts++;
				const rawToolTags = /<tool_call>|<arg_key>/.test(this.text);
				if (rawToolTags) this.malformedCalls++;
				this.generations.push({
					turn: this.turn, stopReason: cancelled ? "aborted" : message.stopReason, rawToolTags, thinkingChars: this.thinkingChars,
					textChars: this.text.length, input: usage?.input, output: usage?.output, cached: usage?.cacheRead,
					elapsedMs: this.generationStart === undefined ? undefined : now - this.generationStart,
					firstTokenMs: this.generationStart === undefined || this.generationFirst === undefined ? undefined : this.generationFirst - this.generationStart,
				});
				this.resetGeneration();
				break;
			}
			case "tool_execution_start": {
				this.reply = "";
				if (this.turn === 1) this.firstWord = undefined;
				const args = event.args as Record<string, unknown> | undefined;
				const supplied = args?.path ?? args?.file_path;
				const raw = typeof supplied === "string" ? supplied.trim().replace(/^@/, "") : undefined;
				const path = raw ? this.relativePath(raw) : undefined;
				const tool = {
					name: String(event.toolName), id: String(event.toolCallId), turn: this.turn, path,
					optionsHash: event.toolName === "ask" && Array.isArray(args?.options) ? fingerprint([...args.options].sort()) : undefined,
					fingerprint: fingerprint({ name: event.toolName, ...args, path: path ?? raw }).slice(0, 16),
				};
				this.tools.push(tool);
				this.toolStart.set(tool, now);
				break;
			}
			case "tool_execution_end": {
				const tool = this.tools.findLast((entry) => entry.id === event.toolCallId && entry.isError === undefined &&
					(event.toolName === undefined || event.toolName === entry.name));
				if (!tool) return;
				const result = event.result as { content?: unknown; details?: { verified?: boolean; path?: string; warning?: string } } | undefined;
				tool.isError = event.isError !== false || !result;
				// A read can succeed with incomplete OCR or another batch available. Keep the signal, never the note text.
				if (!tool.isError && tool.name === "read" && typeof result?.details?.warning === "string" && result.details.warning.trim()) {
					tool.extractionNote = true;
				}
				if (!tool.isError && typeof result?.details?.path === "string") {
					// Prefer the tool's actual destination over a model-supplied spelling. For example,
					// macOS can expose a temporary workspace both as /var and /private/var.
					const recorded = result.details.path;
					tool.path = this.relativePath(recorded);
					if (!tool.path && isAbsolute(recorded) && tool.name !== "delete") {
						try { tool.path = this.relativePath(realpathSync(recorded)); } catch { /* Not present any more. */ }
					}
				}
				if (tool.isError) tool.errorKind = errorKind(messageText(result?.content));
				const started = this.toolStart.get(tool);
				if (typeof event.durationMs === "number") tool.durationMs = event.durationMs;
				else if (started !== undefined) tool.durationMs = Math.max(0, now - started);
				if (result?.details?.verified) tool.verified = true;
				break;
			}
			case "extension_ui_request":
				if (event.method === "confirm") this.confirmations++;
				if (event.method === "select" || event.method === "input") this.questions++;
				break;
			case "compaction_end":
				this.compactions++;
				break;
			case "auto_retry_start":
				this.retries++;
				break;
			case "desk_cut_short":
				this.issues.push("reply cut short");
				break;
			case "desk_stopped":
				this.issues.push("agent stopped unexpectedly");
				break;
		}
	}

	metrics() {
		const seconds = (time?: number) => time === undefined ? undefined : (time - this.started) / 1000;
		const calls = new Set<string>();
		let repeatedCalls = 0;
		for (const tool of this.tools) {
			const key = `${tool.turn}-${tool.fingerprint}`;
			if (calls.has(key)) repeatedCalls++;
			calls.add(key);
		}
		const durations = this.tools.flatMap((tool) => tool.durationMs === undefined ? [] : [tool.durationMs]);
		return {
			seconds: seconds(Date.now()) ?? 0, firstWordSeconds: seconds(this.firstWord), firstTokenSeconds: seconds(this.firstToken),
			toolCalls: this.tools.length, toolErrors: this.tools.filter((tool) => tool.isError).length,
			readsWithNotes: this.tools.filter((tool) => tool.extractionNote).length,
			repeatedCalls, toolSeconds: durations.length ? durations.reduce((a, b) => a + b, 0) / 1000 : undefined,
			providerTurns: this.providerTurns, inputTokens: this.inputTokens, outputTokens: this.outputTokens,
			cachedTokens: this.cachedTokens, peakContext: this.peakContext, compactions: this.compactions,
			retries: this.retries, cuts: this.cuts, malformedCalls: this.malformedCalls,
			questions: this.questions, answered: this.answered, confirmations: this.confirmations, trace: this.tools,
			generations: this.generations, reply: this.reply.trim(), replies: this.replies,
		};
	}
}
