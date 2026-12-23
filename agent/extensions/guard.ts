/**
 * Access guard. pi has no permission system, so this is the boundary between
 * the model and the user's computer:
 *
 * - file tools only touch the shared folder and files the user attached,
 *   unless the user switched on full access; then they reach the rest of the
 *   computer, except for hidden files and folders, credential stores, app
 *   data and system locations (protect.ts). Credentials and app data stay
 *   off limits inside the shared folder too, which may be the home folder.
 * - replacing an existing file needs the user's confirmation, and so does
 *   every delete
 * - web access can be switched off, and never reaches this machine or the LAN
 *
 * It also stops runaway loops. A small model that is refused tends to try the
 * same thing again, so each request has a budget: after a few refusals the
 * tools are switched off and the model has to answer in words.
 *
 * The app writes the current permissions to INHOUSE_ACCESS_FILE
 * before each request and when a setting changes. It is read on every tool call.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { loadAccess } from "./access.ts";
import { registerDelete } from "./delete.ts";
import { extractedValues, extractionNote, passages } from "./documents/records.ts";
import { registerWriter } from "./documents/write.ts";
import { fileRevision } from "./read-cache.ts";
import { isPrivateHost } from "./net-address.ts";
import { canonical, MAX_LIST_ENTRIES, normalizeToolPath, readFileArgument, resolveBuiltinToolPath, resolveToolPath } from "./paths.ts";
import { isInside, refusalFor } from "./protect.ts";
import { TOOL_CATALOG, toolDescription, toolsFor } from "./tool-catalog.ts";

/** Refusals allowed per request before the tools are switched off. */
const MAX_REFUSALS = 3;
/** Refusals after which the reply is stopped outright, if switching tools off did not end it. */
const HARD_STOP_REFUSALS = 6;
/** Consecutive results that have already been seen in this request. */
const MAX_STALE_RESULTS = 3;
const STALLED = "No new results. Tools are off for this reply. Answer from the available evidence and state any gaps.";
/** Tool calls allowed per request. */
const MAX_CALLS = 25;
/** What the user can do in the app; the model should pass this on instead of suggesting a terminal. */
const USER_OPTIONS =
	"The user can pick a different folder with the folder button under the message box, or attach files with the + button.";
const TOOLS_OFF = ` Tools are now switched off for this reply. Do not call any tool. Tell the user plainly what you could not do. ${USER_OPTIONS}`;

const WEB_OFF_TYPE = "pidesk-web-off";
const WEB_ON_TYPE = "pidesk-web-on";
const WEB_ON_NOTE = "Note from the app, not the user: web access is switched on again.";
const WEB_OFF_NOTE =
	'Note from the app, not the user: web search is switched off. Use local file tools normally. Do not look anything up online. If this request needs the web, begin your reply with: "Web search is off. Select Local only in the message box to enable web search, then ask again."';
const SEARCH_OFF_LINE =
	"- Web search is switched OFF by the user. You cannot search or open web addresses until they switch Local only to Web enabled.";
const WEB_OFF =
	"\n\nIMPORTANT: web access is off right now. When a request needs the web, your reply must say: \"Web search is off. Select Local only in the message box to enable web search, then ask again.\" Then offer what you can do from their files or from what you already know, noting it may be out of date.";

/** Replaces the prompt's "shared folder only" rules while full access is on. */
const FULL_ACCESS_RULES: Array<[startsWith: string, replacement: string]> = [
	[
		"- The shared folder is your current working directory.",
		"- The shared folder is your current working directory. The user has also given you full access: you can open other folders on this computer by their full path. If what the user wants is not in the shared folder, list your home folder (~) and look from there.",
	],
	[
		"- You can only reach",
		"- Passwords, keys, hidden files, app data and system files stay off limits. If a tool is refused, stop retrying and tell the user what you could not open. Never suggest terminal commands.",
	],
];

/** Replaces the prompt's folder rules when a chat was started without a folder. */
const NO_FOLDER_RULES: Array<[startsWith: string, replacement: string]> = [
	[
		"- The shared folder is your current working directory.",
		"- No folder is open in this chat. You cannot browse or save files on the user's computer unless they choose a folder.",
	],
	[
		"- You can only reach",
		"- You can only reach files the user attaches to a message (and web pages when Web access is on). If the user asks to browse or save files, stop retrying and tell them they can choose a folder with the folder button under the message box, or attach files with the + button. Never suggest terminal commands.",
	],
];

/** Replaces the prompt's folder rules when a chat has no folder open, but full access is on. */
const NO_FOLDER_FULL_ACCESS_RULES: Array<[startsWith: string, replacement: string]> = [
	[
		"- The shared folder is your current working directory.",
		"- No folder is open in this chat, so do not use relative paths. The user has given you full access: you can open folders and save files on this computer by their full path (starting with ~/). If needed, list the home folder (~) and look from there.",
	],
	[
		"- You can only reach",
		"- Passwords, keys, hidden files, app data and system files stay off limits. If a tool is refused, stop retrying and tell the user what you could not open. Never suggest terminal commands.",
	],
];

interface Refusal {
	block: true;
	reason: string;
}

/** The most recent web on/off note in this chat, if any. */
function lastWebNote(ctx: ExtensionContext): string | undefined {
	try {
		const entries = ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string }>;
		return entries.findLast((entry) => entry.type === "custom_message" && (entry.customType === WEB_OFF_TYPE || entry.customType === WEB_ON_TYPE))
			?.customType;
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	const writer = registerWriter(pi);
	const trashTool = registerDelete(pi);
	// Only the local benchmark driver supplies this narrower tool list. It cannot enable web access.
	const subset = process.env.INHOUSE_BENCH_TOOLS?.split(",");
	const declined = new Set<string>();
	let lastRequest: number | undefined;
	let calls = 0;
	let refusals = 0;
	const seen = new Set<string>();
	let stale = 0;

	// Every user message starts with a fresh budget and the right tool set. This
	// runs before the request is assembled; by "agent_start" the tool list for
	// the first step is already fixed.
	pi.on("before_agent_start", (event, ctx) => {
		// pi also starts runs for extension messages; only the user's own message
		// starts a new request with a fresh budget.
		const access = loadAccess();
		// Automatic continuations share a request id. They must not regain a fresh budget
		// or ask for permission that the person just declined.
		if (event.messageType === "user" && (access.requestId === undefined || access.requestId !== lastRequest)) {
			lastRequest = access.requestId;
			declined.clear();
			writer.reset();
			trashTool.reset();
			calls = 0;
			refusals = 0;
			seen.clear();
			stale = 0;
		}
		const hasFolder = access.roots.length > 0;
		const disabled = access.answerNow || stale >= MAX_STALE_RESULTS || refusals >= MAX_REFUSALS || calls >= MAX_CALLS;
		const active = disabled ? [] : toolsFor(access).filter((tool) => !subset || subset.includes(tool.name));
		pi.setActiveTools(active.map((tool) => tool.name));
		const descriptions = active.map((tool) => `- ${tool.name}: ${toolDescription(tool, access)}`);
		if (!access.web) descriptions.push(SEARCH_OFF_LINE);
		let systemPrompt = event.systemPrompt.replace("{{tools}}", descriptions.join("\n"));
		if (access.answerNow) {
			systemPrompt += "\n\nThe user clicked Answer now and canceled the remaining steps. Give the final answer directly using the conversation and completed tool results. State what remains uncertain. All tools are unavailable for this reply.";
		} else if (disabled) {
			systemPrompt += "\n\nTools are off for this reply. Answer from the available evidence and state any gaps.";
		}
		let message: { customType: string; content: string; display: false } | undefined;

		// Adjust the folder rules for full access and for chats started without a folder.
		const rules = hasFolder
			? access.full ? FULL_ACCESS_RULES : undefined
			: access.full ? NO_FOLDER_FULL_ACCESS_RULES : NO_FOLDER_RULES;
		if (rules) {
			systemPrompt = systemPrompt.split("\n").map((line) => rules.find(([start]) => line.startsWith(start))?.[1] ?? line).join("\n");
		}

		// With web access off the model is not offered search at all, so it does
		// not spend its turns trying.
		if (access.web) {
			// If this chat was last told that search is off, say that it is back.
			if (lastWebNote(ctx) === WEB_OFF_TYPE) message = { customType: WEB_ON_TYPE, content: WEB_ON_NOTE, display: false };
		} else {
			systemPrompt += WEB_OFF;
			// A note beside the user's message is followed far more reliably by a
			// small model than the system prompt alone. It is not shown in the chat.
			message = { customType: WEB_OFF_TYPE, content: WEB_OFF_NOTE, display: false };
		}

		const changed = systemPrompt !== event.systemPrompt;
		if (!changed && !message) return undefined;
		return { ...(changed && { systemPrompt }), ...(message && { message }) };
	});

	// Details live in the same local session as the read result. Do not add
	// duplicate text to the model context or a separate cross-chat database.
	pi.on("tool_result", (event, ctx) => {
		// A repeated read can advance. A cycle can also revisit several old results.
		// Keep only fingerprints, excluding call IDs and the guidance we add below.
		const target = event.toolName === "read" ? readFileArgument(event.input) : Object.entries(event.input).sort(([a], [b]) => a.localeCompare(b));
		const key = createHash("sha256").update(JSON.stringify([event.toolName, target, event.isError, event.content])).digest("hex");
		if (stale < MAX_STALE_RESULTS) stale = seen.has(key) ? stale + 1 : 0;
		seen.add(key);
		const stalled = stale >= MAX_STALE_RESULTS;
		if (stalled) pi.setActiveTools([]);
		const hint = { type: "text" as const, text: stalled ? STALLED : "These results repeat earlier work. Answer now or try a different approach." };
		const guidance = stale >= MAX_STALE_RESULTS - 1 ? {
			// Keep refusal reasons first and successful read coverage footers last.
			content: event.isError ? [...event.content, hint] : [hint, ...event.content],
			structuredContent: event.structuredContent,
		} : undefined;
		if (event.toolName !== "read" || event.isError) return guidance;
		const raw = readFileArgument(event.input);
		if (typeof raw !== "string" || /^https?:/i.test(normalizeToolPath(raw))) return guidance;
		const text = event.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
		const details = event.details && typeof event.details === "object" ? event.details : {};
		const rows = passages(text);
		const values = extractedValues(rows);
		const warning = [("warning" in details && details.warning), extractionNote(text)].filter(Boolean).join(" ");
		let path: string | undefined;
		try { path = resolveToolPath(raw, ctx.cwd); } catch { /* Removed since the read. */ }
		return { ...guidance, details: { ...details, path, warning: warning || undefined, values: values.length ? values : undefined } };
	});

	pi.on("tool_call", async (event, ctx) => {
		const access = loadAccess();
		if (access.answerNow) return { block: true, reason: "Answer directly from the conversation. Tools are disabled for this reply." };
		calls++;
		let refusal: Refusal | undefined;
		if (calls > MAX_CALLS) refusal = { block: true, reason: "This request has used too many steps." };
		else if (stale >= MAX_STALE_RESULTS) refusal = { block: true, reason: STALLED };
		else refusal = await check(event, ctx, access);
		if (!refusal) return undefined;

		refusals++;
		if (refusals >= HARD_STOP_REFUSALS) {
			if (ctx.hasUI) ctx.ui.notify("Stopped: the assistant kept retrying something it cannot do. Try rephrasing your request.", "warning");
			ctx.abort();
		} else if (refusals >= MAX_REFUSALS || calls > MAX_CALLS) {
			pi.setActiveTools([]);
			refusal.reason += TOOLS_OFF;
		}
		return refusal;
	});

	async function check(event: ToolCallEvent, ctx: ExtensionContext, access: ReturnType<typeof loadAccess>): Promise<Refusal | undefined> {
		const tool = TOOL_CATALOG.find((entry) => entry.name === event.toolName);
		if (!tool || (subset && !subset.includes(tool.name))) return { block: true, reason: `The ${event.toolName} tool is not available.` };

		if (tool.access === "dialog" || tool.access === "local") return undefined;
		const webOff: Refusal = { block: true, reason: "Web access is switched off. Tell the user they can turn it on in the app." };
		if (tool.access === "web") return access.web ? undefined : webOff;

		const input = event.input as { path?: unknown; limit?: unknown; content?: unknown };
		// A listing of a busy folder can take thousands of tokens; cap it so a few
		// of them cannot fill the model's memory.
		if (tool.listing) {
			input.limit = Math.min(typeof input.limit === "number" && input.limit > 0 ? input.limit : MAX_LIST_ENTRIES, MAX_LIST_ENTRIES);
		}
		const target = event.toolName === "read" ? readFileArgument(input) : input.path;
		const rawPath = typeof target === "string" && target ? target : ".";

		const normalized = normalizeToolPath(rawPath);
		if (/^https?:\/\//i.test(normalized)) {
			if (tool.access !== "file-or-web") return { block: true, reason: "Only read can open a web address." };
			if (!access.web) return webOff;
			let url: URL;
			try {
				url = new URL(normalized);
			} catch {
				return { block: true, reason: "That web address is not valid." };
			}
			if (isPrivateHost(url.hostname)) {
				return { block: true, reason: "Addresses on this computer or the local network cannot be opened." };
			}
			return undefined;
		}

		const hasFolder = access.roots.length > 0;
		const action = tool.change === "write" ? "saved" : tool.change === "trash" ? "deleted" : "opened";
		if (!hasFolder) {
			const trimmed = tool.pathResolver === "builtin"
				? rawPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "")
				: normalized;
			const explicit =
				isAbsolute(trimmed) ||
				trimmed === "~" ||
				trimmed.startsWith("~/") ||
				trimmed.startsWith("~\\") ||
				(tool.pathResolver === "builtin" && trimmed.startsWith("file://"));
			if (!explicit) {
				if (access.full) {
					return {
						block: true,
						reason: `No folder is open in this chat, so relative paths like "${rawPath}" cannot be used. Pass a full path (for example starting with ~/) or tell the user they can choose a folder with the folder button under the message box.`,
					};
				}
				return {
					block: true,
					reason: `No folder is open in this chat, so "${rawPath}" cannot be ${action}. Only attached files are available. ${USER_OPTIONS}`,
				};
			}
		}

		let path: string;
		try {
			path = (tool.pathResolver === "builtin" ? resolveBuiltinToolPath : resolveToolPath)(rawPath, ctx.cwd);
		} catch {
			return { block: true, reason: `The path "${rawPath}" could not be resolved. Check the file or folder name.` };
		}
		const roots = access.roots.map(canonical);
		const refusal = refusalFor(path, access, { write: tool.change !== undefined, attachable: tool.access === "file-or-web" });
		if (refusal && "outside" in refusal) {
			if (event.toolName === "grep" && access.files.some((file) => canonical(file) === path)) {
				return { block: true, reason: "To search this attachment, use read with file and query." };
			}
			if (!hasFolder) {
				return {
					block: true,
					reason: `No folder is open in this chat, so "${rawPath}" cannot be ${action}. Only attached files are available. ${USER_OPTIONS}`,
				};
			}
			return {
				block: true,
				reason: `"${rawPath}" is outside the folder the user shared, so it cannot be opened. Only ${ctx.cwd} and attached files are available. ${USER_OPTIONS}`,
			};
		}
		if (refusal) {
			const protectedAction = tool.change === "write" ? "saved there" : tool.change === "trash" ? "deleted" : "opened";
			return {
				block: true,
				reason: `"${rawPath}" is protected: ${refusal.protected}. It cannot be ${protectedAction}${access.full ? ", even with full access" : ""}. Do not retry; tell the user.`,
			};
		}

		if (tool.change && declined.has(path)) {
			return { block: true, reason: "The user already declined a change to this file. Leave it unchanged and do not ask again." };
		}
		const revision = tool.change === "write" && existsSync(path) ? await fileRevision(path) : undefined;
		if (revision) {
			if (!ctx.hasUI) return { block: true, reason: "That file already exists. Choose a new file name." };
			const replace = await ctx.ui.confirm(
				`Replace ${basename(path)}?`,
				`A file with this name already exists in ${dirname(path)}. Replacing it cannot be undone.`,
				{ signal: ctx.signal },
			);
			if (!replace) {
				declined.add(path);
				return { block: true, reason: "The user chose not to replace the existing file. Leave it unchanged. Do not retry or save a copy unless requested." };
			}
		}

		if (tool.change === "write") {
			if (typeof input.content !== "string") return { block: true, reason: "Save requires text content." };
			writer.approve(event.toolCallId, path, revision, input.content);
		}

		// Every delete is put to the user. A path with nothing at it goes through; the tool reports that.
		if (tool.change === "trash" && existsSync(path)) {
			const revision = await fileRevision(path);
			const home = canonical(homedir());
			const folder = statSync(path).isDirectory();
			// Folders that hold everything else: the shared folder and the folders it
			// is in, the home folder and the folders directly in it, and a whole disk.
			if (
				roots.some((root) => isInside(root, path)) ||
				path === home ||
				(folder && dirname(path) === home) ||
				dirname(path) === path ||
				dirname(path) === `${sep}Volumes`
			) {
				return { block: true, reason: `"${rawPath}" is a main folder and cannot be deleted. Delete the items inside it one at a time. Do not retry; tell the user.` };
			}
			if (!ctx.hasUI) return { block: true, reason: "The user cannot be asked right now, so nothing can be deleted." };
			const trash = process.platform === "win32" ? "Recycle Bin" : "Trash";
			const confirmed = await ctx.ui.confirm(
				`Move ${basename(path)} to the ${trash}?`,
				`${folder ? "This folder and everything in it" : "This file"} will be moved from ${dirname(path)} to the ${trash}.`,
				{ signal: ctx.signal },
			);
			if (!confirmed) {
				declined.add(path);
				return { block: true, reason: "The user chose not to delete it. Leave it where it is and do not ask again." };
			}
			trashTool.approve(event.toolCallId, path, revision);
		}
		return undefined;
	}
}
