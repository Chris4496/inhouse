/**
 * Access guard. pi has no permission system, so this is the boundary between
 * the model and the user's computer:
 *
 * - file tools only touch the shared folder and files the user attached,
 *   unless the user switched on full access; then they reach the rest of the
 *   computer, except for hidden files and folders, credential stores, app
 *   data and system locations
 * - replacing an existing file needs the user's confirmation, and so does
 *   every delete
 * - web access can be switched off, and never reaches this machine or the LAN
 *
 * It also stops runaway loops. A small model that is refused tends to try the
 * same thing again, so each request has a budget: after a few refusals the
 * tools are switched off and the model has to answer in words.
 *
 * The app writes the collection and current permissions to INHOUSE_ACCESS_FILE
 * before each request and when a setting changes. It is read on every tool call.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { loadAccess } from "./access.ts";
import { isPrivateHost } from "./net-address.ts";
import { canonical, MAX_LIST_ENTRIES, normalizeToolPath, resolveBuiltinToolPath, resolveToolPath } from "./paths.ts";
import { TOOL_CATALOG, toolsFor } from "./tool-catalog.ts";

/** Refusals allowed per request before the tools are switched off. */
const MAX_REFUSALS = 3;
/** Refusals after which the reply is stopped outright, if switching tools off did not end it. */
const HARD_STOP_REFUSALS = 6;
/** Times the exact same call may run within one request. */
const MAX_IDENTICAL_CALLS = 2;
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
	'Note from the app, not the user: web search is switched off. Do not try to look anything up online, and do not use grep or find as a substitute. If this request needs the web, begin your reply with: "Web search is off. Turn on the Search button in the message box and ask again."';
const SEARCH_OFF_LINE =
	"- Web search is switched OFF by the user. You cannot search or open web addresses until they turn on the Search button in the message box.";
const WEB_OFF =
	"\n\nIMPORTANT: web access is off right now. When a request needs the web, your reply must say: \"Web search is off. Turn on the Search button in the message box and ask again.\" Then offer what you can do from their files or from what you already know, noting it may be out of date.";

/** Where passwords and keys are kept under the home folder; named so the refusal can say why. */
const SECRET_HOME_PATHS = [
	".ssh",
	".aws",
	".azure",
	".gnupg",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
	".config/gh",
	".config/gcloud",
];
/** Cloud drives sit under ~/Library but hold ordinary documents. */
const LIBRARY_DOCUMENTS = ["Mobile Documents", "CloudStorage"];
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

interface Refusal {
	block: true;
	reason: string;
}

function isInside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * What full access still keeps away from the model, as a phrase for the
 * refusal. Reading is refused for app data and for hidden files and folders,
 * where tools keep keys, tokens and shell history; a list of known places
 * would always miss some. Writing is also refused wherever a file could change
 * how the computer or an app behaves: outside the home folder and external
 * drives, and inside app bundles.
 */
function protectedFromFullAccess(path: string, write: boolean): string | undefined {
	// The disk ignores case, so ~/.SSH is ~/.ssh.
	const target = path.toLowerCase();
	const home = canonical(homedir()).toLowerCase();
	const within = (...parts: string[]) => isInside(target, join(home, ...parts).toLowerCase());
	const parts = target.split(sep);

	if (within("Library") && !LIBRARY_DOCUMENTS.some((folder) => within("Library", folder))) return "it holds app data and saved passwords";
	if (SECRET_HOME_PATHS.some((entry) => within(entry)) || /^\.env(\..+)?$/.test(basename(target))) return "it holds passwords or keys";
	if (parts.some((part) => part.startsWith("."))) return "hidden files and folders hold settings, keys and history";
	if (!write) return undefined;

	if (!isInside(target, home) && !isInside(target, "/volumes")) return "it is a system location";
	if (parts.some((part) => part.endsWith(".app"))) return "it is inside an app";
	return undefined;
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
	let calls = 0;
	let refusals = 0;
	let seen = new Map<string, number>();

	// Every user message starts with a fresh budget and the right tool set. This
	// runs before the request is assembled; by "agent_start" the tool list for
	// the first step is already fixed.
	pi.on("before_agent_start", (event, ctx) => {
		// pi also starts runs for extension messages; only the user's own message
		// starts a new request with a fresh budget.
		if (event.messageType === "user") {
			calls = 0;
			refusals = 0;
			seen = new Map();
		}
		const access = loadAccess();
		const active = toolsFor(access.collection, access.web);
		pi.setActiveTools(active.map((tool) => tool.name));
		const descriptions = active.map((tool) => `- ${tool.name}: ${access.full ? tool.fullDescription ?? tool.description : tool.description}`);
		if (!access.web) descriptions.push(SEARCH_OFF_LINE);
		let systemPrompt = event.systemPrompt.replace("{{tools}}", descriptions.join("\n"));
		let message: { customType: string; content: string; display: false } | undefined;

		// The prompt says only the shared folder can be reached; with full access that is no longer so.
		if (access.full) {
			systemPrompt = systemPrompt.split("\n").map((line) => FULL_ACCESS_RULES.find(([start]) => line.startsWith(start))?.[1] ?? line).join("\n");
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

	pi.on("tool_call", async (event, ctx) => {
		calls++;
		const signature = `${event.toolName} ${JSON.stringify(event.input)}`;
		const repeats = (seen.get(signature) ?? 0) + 1;
		seen.set(signature, repeats);

		let refusal: Refusal | undefined;
		if (calls > MAX_CALLS) refusal = { block: true, reason: "This request has used too many steps." };
		else if (repeats > MAX_IDENTICAL_CALLS) refusal = { block: true, reason: "You already tried exactly this. Repeating it will not help." };
		else refusal = await check(event, ctx);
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

	async function check(event: ToolCallEvent, ctx: ExtensionContext): Promise<Refusal | undefined> {
		const tool = TOOL_CATALOG.find((entry) => entry.name === event.toolName);
		if (!tool) return { block: true, reason: `The ${event.toolName} tool is not available.` };

		const access = loadAccess();
		if (access.collection !== "general" && !tool.collections.includes(access.collection)) {
			return { block: true, reason: `The ${tool.name} tool is not offered for this request.` };
		}
		if (tool.access === "dialog") return undefined;
		const webOff: Refusal = { block: true, reason: "Web access is switched off. Tell the user they can turn it on in the app." };
		if (tool.access === "web") return access.web ? undefined : webOff;

		const input = event.input as { path?: unknown; limit?: unknown };
		// A listing of a busy folder can take thousands of tokens; cap it so a few
		// of them cannot fill the model's memory.
		if (tool.listing) {
			input.limit = Math.min(typeof input.limit === "number" && input.limit > 0 ? input.limit : MAX_LIST_ENTRIES, MAX_LIST_ENTRIES);
		}
		const rawPath = typeof input.path === "string" && input.path ? input.path : ".";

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

		let path: string;
		try {
			path = (tool.pathResolver === "builtin" ? resolveBuiltinToolPath : resolveToolPath)(rawPath, ctx.cwd);
		} catch {
			return { block: true, reason: `The path "${rawPath}" could not be resolved. Check the file or folder name.` };
		}
		const roots = access.roots.map(canonical);
		const inRoot = roots.some((root) => isInside(path, root));
		const attached = tool.access === "file-or-web" && access.files.map(canonical).includes(path);
		if (!inRoot && !attached && access.full) {
			const why = protectedFromFullAccess(path, tool.change !== undefined);
			if (why) {
				const action = tool.change === "write" ? "saved there" : tool.change === "trash" ? "deleted" : "opened";
				return {
					block: true,
					reason: `"${rawPath}" is protected: ${why}. It cannot be ${action}, even with full access. Do not retry; tell the user.`,
				};
			}
		} else if (!inRoot && !attached) {
			return {
				block: true,
				reason: `"${rawPath}" is outside the folder the user shared, so it cannot be opened. Only ${ctx.cwd} and attached files are available. ${USER_OPTIONS}`,
			};
		}

		if (tool.change === "write" && existsSync(path)) {
			if (!ctx.hasUI) return { block: true, reason: "That file already exists. Choose a new file name." };
			const replace = await ctx.ui.confirm(
				`Replace ${basename(path)}?`,
				"A file with this name already exists. Replacing it cannot be undone.",
				{ signal: ctx.signal },
			);
			if (!replace) return { block: true, reason: "The user chose not to replace the existing file. Use a new file name." };
		}

		// Every delete is put to the user. A path with nothing at it goes through; the tool reports that.
		if (tool.change === "trash" && existsSync(path)) {
			const home = canonical(homedir());
			const folder = statSync(path).isDirectory();
			// Folders that hold everything else: the shared folder, the home folder and
			// the folders directly in it, and a whole disk.
			if (roots.includes(path) || path === home || (folder && dirname(path) === home) || dirname(path) === `${sep}Volumes`) {
				return { block: true, reason: `"${rawPath}" is a main folder and cannot be deleted. Delete the items inside it one at a time. Do not retry; tell the user.` };
			}
			if (!ctx.hasUI) return { block: true, reason: "The user cannot be asked right now, so nothing can be deleted." };
			const confirmed = await ctx.ui.confirm(
				`Move ${basename(path)} to the Trash?`,
				`${folder ? "This folder and everything in it" : "This file"} will be moved from ${dirname(path)} to the Trash.`,
				{ signal: ctx.signal },
			);
			if (!confirmed) return { block: true, reason: "The user chose not to delete it. Leave it where it is and do not ask again." };
		}
		return undefined;
	}
}
