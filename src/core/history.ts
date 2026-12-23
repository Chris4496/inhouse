import { createReadStream, realpathSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isContinuePrompt, messageText, splitAttachments } from "../shared/attachments.ts";
import type { ChatMatch, HistoryPage } from "../shared/types.ts";
import { writeFileAtomic } from "./files.ts";
import { chatTitle, type SavedChat } from "./sessions.ts";

interface Entry {
	type?: string;
	id?: string;
	parentId?: string | null;
	cwd?: string;
	message?: { role?: string; content?: unknown };
}

interface Location {
	id: string;
	parent?: string | null;
	user: boolean;
	offset: number;
	size: number;
	excerpt?: string;
}

/** A JSONL line can cross chunks, contain multibyte text or end with CRLF. Keep byte offsets. */
async function* entries(path: string, signal?: AbortSignal, headersOnly = false) {
	const stream = createReadStream(path, { signal, highWaterMark: headersOnly ? 4096 : 64 * 1024 });
	let offset = 0;
	let pending: Buffer[] = [];
	const parse = (last: Buffer) => {
		const bytes = pending.length ? Buffer.concat([...pending, last]) : last;
		pending = [];
		const start = offset;
		offset += bytes.length + 1;
		try {
			const entry = JSON.parse(bytes.toString("utf8")) as Entry;
			return { entry, offset: start, size: bytes.length };
		} catch {
			// A crash or a concurrent write may leave an incomplete entry.
			return undefined;
		}
	};
	for await (const raw of stream) {
		const data = raw as Buffer;
		let start = 0;
		for (;;) {
			const end = data.indexOf(10, start);
			if (end < 0) break;
			const line = parse(data.subarray(start, end));
			if (line?.entry) yield line;
			start = end + 1;
		}
		if (start < data.length) pending.push(data.subarray(start));
	}
	if (pending.length) {
		const line = parse(Buffer.alloc(0));
		if (line?.entry) yield line;
	}
}

function canonicalOrResolved(path: string): string {
	const resolved = resolve(path);
	let target = resolved;
	try {
		target = realpathSync(resolved);
	} catch {
		// Directory may not exist; compare the resolved path.
	}
	return process.platform === "win32" ? target.toLowerCase() : target;
}

function sameDirectory(a: string, b: string): boolean {
	if (canonicalOrResolved(a) === canonicalOrResolved(b)) return true;
	const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
	return normalize(resolve(a)) === normalize(resolve(b));
}

export async function summarizeChat(path: string, modified: number, noWorkspaceDir?: string): Promise<SavedChat | undefined> {
	let cwd: string | null | undefined;
	for await (const { entry } of entries(path, undefined, true)) {
		if (cwd === undefined) {
			if (entry.type !== "session" || typeof entry.cwd !== "string") return;
			cwd = !entry.cwd || (noWorkspaceDir !== undefined && sameDirectory(entry.cwd, noWorkspaceDir)) ? null : entry.cwd;
		} else if (entry.type === "message" && entry.message?.role === "user") {
			const { text, files } = splitAttachments(messageText(entry.message.content));
			if (!isContinuePrompt(text)) return { path, title: chatTitle(text, files), cwd, modified };
		}
	}
}

function snippet(text: string, query: string) {
	// Single spaces are already correct. Replacing every one allocates a string per word in long replies.
	const normalized = text.normalize("NFKC").replace(/\s{2,}|[^\S ]/g, " ");
	const position = normalized.toLowerCase().indexOf(query);
	if (position < 0) return;
	const start = Math.max(0, position - 42);
	const end = position + query.length + 76;
	// Detach a small excerpt from a large backing string before keeping it through the rest of the search.
	const excerpt = normalized.slice(start, end);
	const copy = normalized.length > 4096 ? Buffer.from(excerpt).toString("utf8") : excerpt;
	return (start ? "…" : "") + copy + (end < normalized.length ? "…" : "");
}

/** Keep pointers, never a second copy of the transcript or its base64 images. Follow pi's active branch. */
export async function branch(path: string, query?: string, signal?: AbortSignal): Promise<Location[]> {
	const byId = new Map<string, Location>();
	let latest: Location | undefined;
	for await (const { entry, offset, size } of entries(path, signal)) {
		if (entry.type === "session" || typeof entry.id !== "string") continue;
		const message = entry.type === "message" ? entry.message : undefined;
		const user = message?.role === "user";
		const visible = user || (query && message?.role === "assistant");
		const text = visible ? messageText(message?.content) : "";
		const realUser = user && !isContinuePrompt(text);
		latest = {
			id: entry.id, parent: entry.parentId, offset, size, user: realUser,
			excerpt: query && (realUser || message?.role === "assistant") ? snippet(realUser ? splitAttachments(text).text : text, query) : undefined,
		};
		byId.set(latest.id, latest);
	}
	const chain: Location[] = [];
	while (latest && byId.delete(latest.id)) {
		chain.push(latest);
		latest = latest.parent ? byId.get(latest.parent) : undefined;
	}
	return chain.reverse();
}

/** Page on user turns so a tool result can never be separated from its call. */
export async function historyPage(path: string, chain: Location[], before?: string, count = 24): Promise<HistoryPage> {
	const end = before ? chain.findIndex((row) => row.id === before) : chain.length;
	if (end === -1) throw new Error("The history has changed. Reopen the conversation.");
	let start = end;
	let turns = 0;
	while (start > 0) {
		const row = chain[--start];
		if (row?.user && ++turns === count) break;
	}
	const more = chain.slice(0, start).some((row) => row.user);
	const messages: unknown[] = [];
	const file = await open(path, "r");
	try {
		for (let index = start; index < end; index++) {
			const row = chain[index];
			if (!row) continue;
			const buffer = Buffer.allocUnsafe(row.size);
			let read = 0;
			while (read < row.size) {
				const { bytesRead } = await file.read(buffer, read, row.size - read, row.offset + read);
				if (!bytesRead) throw new Error("This session changed while it was loading.");
				read += bytesRead;
			}
			const entry = JSON.parse(buffer.toString("utf8")) as Entry;
			if (entry.id !== row.id) throw new Error("This session changed while it was loading.");
			if (entry.type === "compaction") messages.push({ role: "deskCompaction" });
			if (entry.type !== "message" || !entry.message) continue;
			const { role, content } = entry.message;
			if (role === "user" || role === "assistant" || role === "toolResult") {
				// Large image responses do not appear in the conversation view.
				messages.push({ ...entry.message, content: Array.isArray(content) ? content.filter((block) => block?.type !== "image") : content });
			}
		}
	} finally {
		await file.close();
	}
	return { messages, before: more ? chain[start]?.id : undefined };
}

async function parallel<T>(list: T[], work: (item: T) => Promise<void>, signal?: AbortSignal) {
	let index = 0;
	const worker = async () => {
		while (index < list.length && !signal?.aborted) {
			const item = list[index++];
			if (item !== undefined) await work(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));
}

/** The sidebar reads this metadata index synchronously. All transcript I/O is asynchronous. */
export class History {
	private readonly directory: string;
	private readonly pinFile: string;
	private readonly noWorkspaceDir?: string;
	private readonly saved = new Map<string, SavedChat>();
	private readonly pins = new Set<string>();
	private readonly documents = new Map<string, Promise<Location[]>>();
	private loading?: Promise<void>;
	private search?: AbortController;
	private preview?: { path: string; page: Promise<HistoryPage> };

	constructor(directory: string, pinFile: string, noWorkspaceDir?: string) {
		this.directory = directory;
		this.pinFile = pinFile;
		this.noWorkspaceDir = noWorkspaceDir;
	}

	initialize() {
		this.loading ??= this.scan();
		return this.loading;
	}

	private async scan() {
		const names = await readdir(this.directory, { withFileTypes: true }).catch(() => []);
		await parallel(names.filter((item) => item.isFile() && item.name.endsWith(".jsonl")), async (item) => {
			const path = join(this.directory, item.name);
			try {
				const { mtimeMs } = await stat(path);
				const chat = await summarizeChat(path, mtimeMs, this.noWorkspaceDir);
				if (chat) this.saved.set(path, chat);
			} catch {
				// Skip a single unreadable or concurrently removed session.
			}
		});
		try {
			const names = JSON.parse(await readFile(this.pinFile, "utf8"));
			if (Array.isArray(names)) {
				for (const name of names) {
					if (typeof name !== "string") continue;
					const path = join(this.directory, name);
					if (this.saved.has(path)) this.pins.add(path);
				}
			}
		} catch {
			// First launch or missing metadata.
		}
	}

	list() {
		return [...this.saved.values()].sort((a, b) => b.modified - a.modified);
	}

	get(path: string) {
		return this.saved.get(path);
	}

	note(chat: SavedChat) {
		this.saved.set(chat.path, chat);
		this.invalidate(chat.path);
	}

	private invalidate(path: string) {
		this.documents.delete(path);
		if (this.preview?.path === path) this.preview = undefined;
	}

	remove(path: string) {
		this.saved.delete(path);
		this.invalidate(path);
		if (this.pinned(path)) this.pin(path, false);
	}

	pinned(path: string) {
		return this.pins.has(path);
	}

	pin(path: string, value: boolean) {
		if (value) this.pins.add(path);
		else this.pins.delete(path);
		writeFileAtomic(this.pinFile, JSON.stringify([...this.pins].map((item) => basename(item))), { mode: 0o600 });
	}

	/** Reuse the in-flight preview when the assistant becomes ready. */
	first(path: string, consume = false) {
		if (!this.saved.has(path)) throw new Error("That chat is no longer available.");
		const page = this.preview?.path === path ? this.preview.page : this.page(path);
		this.preview = consume ? undefined : { path, page };
		return page;
	}

	async page(path: string, before?: string) {
		if (!this.saved.has(path)) throw new Error("That chat is no longer available.");
		let document = this.documents.get(path);
		if (!document) {
			document = branch(path);
			this.documents.set(path, document);
			const oldest = this.documents.keys().next().value;
			if (this.documents.size > 3 && oldest) this.documents.delete(oldest);
		}
		try {
			return await historyPage(path, await document, before);
		} catch (error) {
			this.invalidate(path);
			throw error;
		}
	}

	async find(query: string): Promise<ChatMatch[]> {
		this.search?.abort();
		const needle = query.trim().normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
		if (!needle) return [];
		this.search = new AbortController();
		const { signal } = this.search;
		const matches: ChatMatch[] = [];
		await parallel(this.list(), async ({ path }) => {
			try {
				const records = await branch(path, needle, signal);
				const excerpt = records.findLast((entry) => entry.excerpt)?.excerpt;
				if (excerpt) matches.push({ key: path, excerpt });
			} catch {
				// Search can be superseded or its session deleted while reading.
			}
		}, signal);
		return signal.aborted ? [] : matches;
	}
}
