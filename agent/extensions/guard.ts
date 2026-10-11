/**
 * Access guard. pi has no permission system, so this is the boundary between
 * the model and the user's computer:
 *
 * - file tools only touch the shared folder and files the user attached
 * - replacing an existing file needs the user's confirmation
 * - web access can be switched off, and never reaches this machine or the LAN
 *
 * It also stops runaway loops. A small model that is refused tends to try the
 * same thing again, so each request has a budget: after a few refusals the
 * tools are switched off and the model has to answer in words.
 *
 * The app rewrites the access file (PIDESK_ACCESS_FILE) whenever the user
 * attaches a file or changes a setting; it is re-read on every tool call.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";

interface Access {
	roots: string[];
	files: string[];
	web: boolean;
}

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
/** Most entries a folder listing or file search may return. */
const MAX_LISTING = 100;
const TOOLS_OFF = ` Tools are now switched off for this reply. Do not call any tool. Tell the user plainly what you could not do. ${USER_OPTIONS}`;

const WEB_OFF_TYPE = "pidesk-web-off";
const WEB_ON_TYPE = "pidesk-web-on";
const WEB_ON_NOTE = "Note from the app, not the user: web search is switched on again. The search tool is available.";
const WEB_OFF_NOTE =
	'Note from the app, not the user: web search is switched off. Do not try to look anything up online, and do not use grep or find as a substitute. If this request needs the web, begin your reply with: "Web search is off. Turn on the Search button in the message box and ask again."';
const SEARCH_OFF_LINE =
	"- Web search is switched OFF by the user. You cannot search or open web addresses until they turn on the Search button in the message box.";
const WEB_OFF =
	"\n\nIMPORTANT: web access is off right now. When a request needs the web, your reply must say: \"Web search is off. Turn on the Search button in the message box and ask again.\" Then offer what you can do from their files or from what you already know, noting it may be out of date.";

interface Refusal {
	block: true;
	reason: string;
}

const FILE_TOOLS = new Set(["read", "grep", "find", "ls", "write"]);
const ALLOWED_TOOLS = new Set([...FILE_TOOLS, "search", "ask"]);

function loadAccess(): Access {
	const file = process.env.PIDESK_ACCESS_FILE;
	if (!file) return { roots: [], files: [], web: false };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Access>;
		return {
			roots: Array.isArray(parsed.roots) ? parsed.roots : [],
			files: Array.isArray(parsed.files) ? parsed.files : [],
			web: parsed.web === true,
		};
	} catch {
		// Unreadable access file: fail closed.
		return { roots: [], files: [], web: false };
	}
}

/** Resolves symlinks, including for a path that does not exist yet. */
function canonical(path: string): string {
	let current = path;
	const missing: string[] = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return path;
		missing.unshift(basename(current));
		current = parent;
	}
	return join(realpathSync(current), ...missing);
}

function resolveToolPath(raw: string, cwd: string): string {
	let path = raw.trim();
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
	return canonical(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
}

function isInside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
	if (isIP(host) === 4) {
		const [a, b] = host.split(".").map(Number) as [number, number];
		return (
			a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
		);
	}
	if (isIP(host) === 6) {
		return host === "::" || host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host.startsWith("::ffff:");
	}
	return false;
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
	/** The full tool set, captured before anything is switched off. */
	let allTools: string[] | undefined;

	// Every user message starts with a fresh budget and the right tool set. This
	// runs before the request is assembled; by "agent_start" the tool list for
	// the first step is already fixed.
	pi.on("before_agent_start", (event, ctx) => {
		calls = 0;
		refusals = 0;
		seen = new Map();
		allTools ??= pi.getActiveTools();

		// With web access off the model is not offered search at all, so it does
		// not spend its turns trying.
		if (loadAccess().web) {
			pi.setActiveTools(allTools);
			// If this chat was last told that search is off, say that it is back.
			if (lastWebNote(ctx) !== WEB_OFF_TYPE) return undefined;
			return { message: { customType: WEB_ON_TYPE, content: WEB_ON_NOTE, display: false } };
		}
		pi.setActiveTools(allTools.filter((tool) => tool !== "search"));
		// Say so where the tool used to be listed; a note at the end alone gets overlooked.
		const withoutSearch = event.systemPrompt
			.split("\n")
			.map((line) => (line.startsWith("- search:") ? SEARCH_OFF_LINE : line))
			.join("\n");
		// A note beside the user's message is followed far more reliably by a
		// small model than the system prompt alone. It is not shown in the chat.
		return {
			systemPrompt: withoutSearch + WEB_OFF,
			message: { customType: WEB_OFF_TYPE, content: WEB_OFF_NOTE, display: false },
		};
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
		const tool = event.toolName;
		if (!ALLOWED_TOOLS.has(tool)) return { block: true, reason: `The ${tool} tool is not available.` };
		if (tool === "ask") return undefined;

		const access = loadAccess();
		const webOff: Refusal = { block: true, reason: "Web access is switched off. Tell the user they can turn it on in the app." };
		if (tool === "search") return access.web ? undefined : webOff;

		const input = event.input as { path?: unknown; limit?: unknown };
		// A listing of a busy folder can take thousands of tokens; cap it so a few
		// of them cannot fill the model's memory.
		if (tool === "ls" || tool === "find") {
			input.limit = Math.min(typeof input.limit === "number" && input.limit > 0 ? input.limit : MAX_LISTING, MAX_LISTING);
		}
		const rawPath = typeof input.path === "string" && input.path.trim() ? input.path : ".";

		if (/^https?:\/\//i.test(rawPath.trim())) {
			if (tool !== "read") return { block: true, reason: "Only read can open a web address." };
			if (!access.web) return webOff;
			let url: URL;
			try {
				url = new URL(rawPath.trim());
			} catch {
				return { block: true, reason: "That web address is not valid." };
			}
			if (isPrivateHost(url.hostname)) {
				return { block: true, reason: "Addresses on this computer or the local network cannot be opened." };
			}
			return undefined;
		}

		const path = resolveToolPath(rawPath, ctx.cwd);
		const roots = access.roots.map(canonical);
		const inRoot = roots.some((root) => isInside(path, root));
		const attached = tool === "read" && access.files.map(canonical).includes(path);
		if (!inRoot && !attached) {
			return {
				block: true,
				reason: `"${rawPath}" is outside the folder the user shared, so it cannot be opened. Only ${ctx.cwd} and attached files are available. ${USER_OPTIONS}`,
			};
		}

		if (tool === "write" && existsSync(path)) {
			if (!ctx.hasUI) return { block: true, reason: "That file already exists. Choose a new file name." };
			const replace = await ctx.ui.confirm(
				`Replace ${basename(path)}?`,
				"A file with this name already exists. Replacing it cannot be undone.",
				{ signal: ctx.signal },
			);
			if (!replace) return { block: true, reason: "The user chose not to replace the existing file. Use a new file name." };
		}
		return undefined;
	}
}
