import { type ExtractedValue, extractedValues, extractionNote, passages } from "../../agent/extensions/documents/records.ts";
import { isContinuePrompt, messageText, splitAttachments } from "../shared/attachments.ts";
import { isAbortMessage } from "../shared/interruption.ts";
import type { AgentEvent, DialogRequest } from "../shared/types.ts";
import { pageAddress, type SearchHit, searchHits } from "./web-sources.ts";

export type Item =
	| { kind: "user"; id: string; text: string; files: string[]; time?: number }
	| {
			kind: "assistant";
			id: string;
			text: string;
			/** The model's reasoning before its reply, when it produced any. */
			thought: string;
			/** Reasoning is being written right now. */
			thinking: boolean;
			thoughtStartedAt?: number;
			/** How long the reasoning took; unknown for chats loaded from disk. */
			thoughtMs?: number;
			done: boolean;
			/** The message went on to call a tool, so it is a step, not the closing reply. */
			callsTool?: boolean;
			/** When the message was written. */
			time?: number;
	  }
	| ToolItem
	| { kind: "notice"; id: string; tone: "info" | "error"; text: string };

export interface ToolItem {
	kind: "tool";
	id: string;
	name: string;
	args: Record<string, unknown>;
	status: "running" | "done" | "error" | "interrupted";
	note?: string;
	/** Only the excerpt actually returned to the model. No embedded image data. */
	excerpt?: string;
	verified?: boolean;
	resolvedPath?: string;
	warning?: string;
	values?: ExtractedValue[];
	calculation?: number;
	verification?: string;
	bytes?: number;
	hits?: SearchHit[];
}

interface ToolResult {
	content?: unknown;
	details?: { verified?: boolean; path?: string; warning?: string; value?: number; values?: ExtractedValue[]; verification?: string; bytes?: number; hits?: unknown };
}

function withResult(item: ToolItem, isError: unknown, result?: ToolResult): ToolItem {
	if (isError === true) {
		const note = messageText(result?.content);
		return { ...item, status: isAbortMessage(note) ? "interrupted" : "error", note };
	}
	if (isError !== false || !result) return { ...item, status: "interrupted" };
	const details = result.details;
	const excerpt = item.name === "read" ? messageText(result.content) : undefined;
	return {
		...item, status: "done",
		excerpt,
		hits: item.name === "search" ? searchHits(details?.hits) : undefined,
		values: Array.isArray(details?.values) ? details.values : excerpt ? extractedValues(passages(excerpt)) : undefined,
		calculation: typeof details?.value === "number" ? details.value : undefined,
		verification: typeof details?.verification === "string" ? details.verification : undefined,
		bytes: typeof details?.bytes === "number" && Number.isSafeInteger(details.bytes) && details.bytes >= 0 ? details.bytes : undefined,
		verified: details?.verified === true,
		resolvedPath: typeof details?.path === "string" ? details.path : excerpt ? pageAddress(item.args.file ?? item.args.path ?? item.args.file_path, excerpt) : undefined,
		warning: typeof details?.warning === "string" ? details.warning : excerpt ? extractionNote(excerpt) : undefined,
	};
}

function finishSteps(items: Item[]): Item[] {
	return items.map((item) => item.kind === "tool" && item.status === "running" ? { ...item, status: "interrupted" } : item);
}

export interface ChatState {
	items: Item[];
	busy: boolean;
	answeringNow?: boolean;
	dialog?: DialogRequest;
	/** Short description of background work, e.g. compaction. */
	activity?: string;
	/** Tokens the conversation takes up, as of the latest reply; unknown right after a tidy-up. */
	context?: number;
	before?: string;
}

export type ChatAction =
	| { type: "reset" }
	/** `shown` is what is already on screen for this chat; it stays when it matches the messages. */
	| { type: "load"; messages: unknown[]; shown?: Item[]; before?: string }
	| { type: "prepend"; messages: unknown[]; before?: string; expected: string }
	| { type: "user"; text: string; files: string[]; at: number }
	| { type: "failed"; text: string }
	| { type: "dialog-answered" }
	/** `at` is when the event arrived, used to time the model's reasoning. */
	| { type: "agent"; event: AgentEvent; at: number };

export const initialChat: ChatState = { items: [], busy: false };

let counter = 0;
const nextId = (): string => `item-${++counter}`;

interface Usage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
}

interface AssistantMessage {
	role?: string;
	content?: unknown;
	timestamp?: number;
	stopReason?: string;
	errorMessage?: string;
	usage?: Usage;
}

/** A tool request printed as ordinary text is never evidence that a tool ran. */
export function readableText(text: string): string {
	return text.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, "").trim();
}

function replyProblem(message: AssistantMessage): string | undefined {
	if (message.stopReason === "error" && !isAbortMessage(message.errorMessage)) return friendlyError(message.errorMessage);
	if (message.stopReason !== "stop" || (Array.isArray(message.content) &&
		message.content.some((block) => block?.type === "toolCall"))) return;
	const text = messageText(message.content);
	if (text.includes("<tool_call>") && !readableText(text)) return "The model sent a tool request the app couldn’t run.";
}

/** The conversation's size when this reply was written, counted the way pi counts it. */
function usedTokens(message: AssistantMessage): number | undefined {
	if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error" || !message.usage) return undefined;
	const usage = message.usage;
	const tokens = usage.totalTokens || (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	return tokens > 0 ? tokens : undefined;
}

/**
 * How full a saved chat is: the latest reply's count. A reply from before the
 * latest tidy-up counted the old, longer conversation, so then it is unknown.
 */
function contextOf(messages: unknown[]): number | undefined {
	let compactedAt = Number.NEGATIVE_INFINITY;
	for (const message of messages as AssistantMessage[]) {
		if (message.role === "compactionSummary") compactedAt = Math.max(compactedAt, message.timestamp ?? Number.POSITIVE_INFINITY);
	}
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as AssistantMessage;
		if (message.role === "deskCompaction") break;
		const tokens = usedTokens(message);
		if (tokens !== undefined) return (message.timestamp ?? 0) > compactedAt ? tokens : undefined;
	}
	return undefined;
}

type AssistantItem = Extract<Item, { kind: "assistant" }>;

function newAssistant(): AssistantItem {
	return { kind: "assistant", id: nextId(), text: "", thought: "", thinking: false, done: false };
}

function updateLastAssistant(items: Item[], update: (item: AssistantItem) => Item): Item[] {
	const index = items.findLastIndex((item) => item.kind === "assistant" && !item.done);
	if (index === -1) return [...items, update(newAssistant())];
	const copy = [...items];
	copy[index] = update(copy[index] as AssistantItem);
	return copy;
}

/** Marks the reasoning as finished and records how long it took. */
function endThought(item: AssistantItem, at: number): AssistantItem {
	if (!item.thinking) return item;
	return { ...item, thinking: false, thoughtMs: item.thoughtStartedAt === undefined ? undefined : at - item.thoughtStartedAt };
}

function reduceAgentEvent(state: ChatState, event: AgentEvent, at: number): ChatState {
	switch (event.type) {
		case "agent_start":
			return { ...state, busy: true };
		case "agent_settled":
			return { ...state, items: finishSteps(state.items), busy: false, answeringNow: undefined, activity: undefined, dialog: undefined };
		case "desk_answer_now":
			return { ...state, answeringNow: true, activity: "Answering with thinking off…", dialog: undefined };
		case "desk_answer_now_failed":
			return {
				...state,
				answeringNow: undefined,
				activity: undefined,
				items: [...state.items, { kind: "notice", id: nextId(), tone: "error", text: "Could not switch to Answer now." }],
			};
		case "desk_cancelled":
			return { ...state, items: [...state.items, { kind: "notice", id: nextId(), tone: "info", text: "Stopped." }] };

		case "message_start": {
			if ((event.message as AssistantMessage).role !== "assistant") return state;
			return { ...state, activity: undefined, items: [...state.items, newAssistant()] };
		}
		case "message_update": {
			const delta = event.assistantMessageEvent as { type: string; delta?: string };
			if (delta.type === "text_delta" && delta.delta) {
				const text = delta.delta;
				return { ...state, items: updateLastAssistant(state.items, (item) => ({ ...endThought(item, at), text: item.text + text })) };
			}
			if (delta.type === "thinking_start" || delta.type === "thinking_delta") {
				const more = delta.type === "thinking_delta" ? (delta.delta ?? "") : "";
				return {
					...state,
					items: updateLastAssistant(state.items, (item) => ({
						...item,
						thinking: true,
						thought: item.thought + more,
						thoughtStartedAt: item.thoughtStartedAt ?? at,
					})),
				};
			}
			if (delta.type === "thinking_end") {
				return { ...state, items: updateLastAssistant(state.items, (item) => endThought(item, at)) };
			}
			if (delta.type === "toolcall_start") {
				return { ...state, items: updateLastAssistant(state.items, (item) => ({ ...endThought(item, at), callsTool: true })) };
			}
			return state;
		}
		case "message_end": {
			const message = event.message as AssistantMessage;
			if (message.role === "user") {
				// pi's own time for the message, so a reopened chat shows the same one.
				if (isContinuePrompt(splitAttachments(messageText(message.content)).text)) return state;
				const index = state.items.findLastIndex((item) => item.kind === "user");
				if (index === -1 || message.timestamp === undefined) return state;
				const items = [...state.items];
				items[index] = { ...(items[index] as Extract<Item, { kind: "user" }>), time: message.timestamp };
				return { ...state, items };
			}
			if (message.role !== "assistant") return state;
			let items = updateLastAssistant(state.items, (item) => ({ ...endThought(item, at), done: true, time: message.timestamp ?? at }));
			const problem = replyProblem(message);
			if (problem) {
				items = [...items, { kind: "notice", id: nextId(), tone: "error", text: problem }];
			} else if ((message.stopReason === "aborted" || message.stopReason === "error") && !state.answeringNow) {
				items = [...items, { kind: "notice", id: nextId(), tone: "info", text: "Stopped." }];
			}
			// A reply that ran out of room is continued by the app; see "desk_cut_short".
			const activity = message.stopReason === "length" && !state.answeringNow ? "Ran out of room. Tidying up and continuing…" : state.activity;
			return { ...state, items, activity, context: usedTokens(message) ?? state.context };
		}

		case "tool_execution_start":
			return {
				...state,
				items: [
					...state.items,
					{
						kind: "tool",
						id: event.toolCallId as string,
						name: event.toolName as string,
						args: (event.args ?? {}) as Record<string, unknown>,
						status: "running",
					},
				],
			};
		case "tool_execution_end": {
			const index = state.items.findLastIndex((item) => item.kind === "tool" && item.status === "running" && item.id === event.toolCallId);
			const item = state.items[index];
			if (item?.kind !== "tool" || (event.toolName && event.toolName !== item.name)) return state;
			return { ...state, items: state.items.with(index, withResult(item, event.isError, event.result as ToolResult)) };
		}

		case "extension_ui_request": {
			const id = event.id as string;
			if (event.method === "select") {
				return { ...state, dialog: { id, method: "select", title: event.title as string, options: event.options as string[] } };
			}
			if (event.method === "confirm") {
				return { ...state, dialog: { id, method: "confirm", title: event.title as string, message: event.message as string } };
			}
			if (event.method === "notify") {
				const tone = event.notifyType === "info" ? "info" : "error";
				return { ...state, items: [...state.items, { kind: "notice", id: nextId(), tone, text: String(event.message ?? "") }] };
			}
			if (event.method === "input") {
				return { ...state, dialog: { id, method: "input", title: event.title as string, placeholder: event.placeholder as string | undefined } };
			}
			return state;
		}

		// Sent by the app, not pi: the reply ran out of room and continuing did not help.
		case "desk_cut_short":
			return {
				...state,
				activity: undefined,
				items: [...state.items, { kind: "notice", id: nextId(), tone: "info", text: "The reply was cut short because this chat has grown too long. Start a new chat to carry on." }],
			};

		// Sent by the app, not pi: the chat's assistant process died mid-reply.
		case "desk_stopped":
			return {
				...state,
				busy: false,
				answeringNow: undefined,
				dialog: undefined,
				activity: undefined,
				items: [...finishSteps(state.items), { kind: "notice", id: nextId(), tone: "error", text: "The assistant stopped unexpectedly. Send your message again to retry." }],
			};

		case "compaction_start":
			return { ...state, activity: "Making room for a longer conversation…" };
		case "compaction_end":
			// The conversation just shrank; its new size is known after the next reply.
			return { ...state, activity: undefined, context: event.result ? undefined : state.context };
		case "auto_retry_start":
			return { ...state, activity: "That didn’t work. Trying again…" };
		case "auto_retry_end":
			return { ...state, activity: undefined };
		default:
			return state;
	}
}

interface SavedMessage extends ToolResult {
	role?: string;
	timestamp?: number;
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

/** Rebuilds the on-screen conversation from a saved chat's messages. */
export function itemsFromMessages(messages: unknown[]): Item[] {
	const items: Item[] = [];
	const pending = new Map<string, number>();
	for (const message of messages as SavedMessage[]) {
		if (message.role === "user") {
			pending.clear();
			const { text, files } = splitAttachments(messageText(message.content));
			if (isContinuePrompt(text)) continue;
			items.push({ kind: "user", id: nextId(), text, files, time: message.timestamp });
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			// Reasoning is shown with the text that follows it, or on its own before a tool call.
			let thought = "";
			const flushThought = (text: string) => {
				if (!text && !thought.trim()) return;
				items.push({ kind: "assistant", id: nextId(), text, thought: thought.trim(), thinking: false, done: true, time: message.timestamp });
				thought = "";
			};
			for (const block of message.content as Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (block.type === "thinking" && block.thinking) {
					thought += block.thinking;
				} else if (block.type === "text" && block.text?.trim()) {
					flushThought(block.text);
				} else if (block.type === "toolCall" && block.id && block.name) {
					flushThought("");
					pending.set(block.id, items.length);
					items.push({ kind: "tool", id: block.id, name: block.name, args: block.arguments ?? {}, status: "interrupted" });
				}
			}
			flushThought("");
			const problem = replyProblem(message);
			if (problem) items.push({ kind: "notice", id: nextId(), tone: "error", text: problem });
		} else if (message.role === "toolResult" && message.toolCallId) {
			const index = pending.get(message.toolCallId);
			if (index === undefined) continue;
			const tool = items[index];
			if (tool?.kind !== "tool" || (message.toolName && message.toolName !== tool.name)) continue;
			items[index] = withResult(tool, message.isError, message);
			pending.delete(message.toolCallId);
		}
	}
	return items;
}

/** Whether two conversations read the same, whatever ids their items were given. */
function sameItems(a: Item[], b: Item[]): boolean {
	const content = (items: Item[]) => JSON.stringify(items.map((item) => ({ ...item, id: undefined })));
	return a.length === b.length && content(a) === content(b);
}

function friendlyError(message: string | undefined): string {
	if (message && /context|too long|exceed/i.test(message)) {
		return "This conversation is too long for the model. Start a new chat and try again.";
	}
	// The raw message is for developers; it is kept in the app's logs and the saved chat.
	return "The model stumbled while answering. Send your message again to retry.";
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
	switch (action.type) {
		case "reset":
			return initialChat;
		case "load": {
			const items = itemsFromMessages(action.messages);
			return { items: action.shown && sameItems(items, action.shown) ? action.shown : items, busy: false, context: contextOf(action.messages), before: action.before };
		}
		case "prepend":
			if (state.before !== action.expected) return state;
			return { ...state, before: action.before, items: [...itemsFromMessages(action.messages), ...state.items] };
		case "user":
			return {
				...state,
				busy: true,
				items: [...state.items, { kind: "user", id: nextId(), text: action.text, files: action.files, time: action.at }],
			};
		case "failed":
			return {
				...state,
				busy: false,
				answeringNow: undefined,
				items: [...state.items, { kind: "notice", id: nextId(), tone: "error", text: action.text }],
			};
		case "dialog-answered":
			return { ...state, dialog: undefined };
		case "agent":
			return reduceAgentEvent(state, action.event, action.at);
	}
}

/** Every live chat's conversation, by live id, so background chats keep filling in. */
export type ChatsState = Record<string, ChatState>;

export type ChatsAction =
	| { type: "clear" }
	/** Forget chats that no longer have a running assistant. */
	| { type: "keep"; ids: string[] }
	| { type: "chat"; chatId: string; action: ChatAction };

export function chatsReducer(state: ChatsState, action: ChatsAction): ChatsState {
	switch (action.type) {
		case "clear":
			return {};
		case "keep": {
			const ids = new Set(action.ids);
			if (Object.keys(state).every((id) => ids.has(id))) return state;
			return Object.fromEntries(Object.entries(state).filter(([id]) => ids.has(id)));
		}
		case "chat":
			return { ...state, [action.chatId]: chatReducer(state[action.chatId] ?? initialChat, action.action) };
	}
}
