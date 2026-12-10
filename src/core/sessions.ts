import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { messageText, splitAttachments } from "../shared/attachments.ts";
import { writeFileAtomic } from "./files.ts";

const TITLE_LENGTH = 80;

/** A chat saved on disk. */
export interface SavedChat {
	path: string;
	title: string;
	cwd: string;
	modified: number;
}

/** A chat's title: the first line of its first message, or its first attachment. */
export function chatTitle(text: string, files: string[]): string {
	const firstLine = text.trim().split("\n")[0] ?? "";
	return firstLine.slice(0, TITLE_LENGTH) || files[0]?.split(/[/\\]/).filter(Boolean).pop() || "Untitled chat";
}

interface CacheEntry {
	modified: number;
	chat: SavedChat | undefined;
}

const cache = new Map<string, CacheEntry>();

/** Reads just enough of a pi session file to show it in the chat list. */
function summarize(path: string, modified: number): SavedChat | undefined {
	const lines = readFileSync(path, "utf8").split("\n");
	let cwd: string;
	try {
		const header = JSON.parse(lines[0] ?? "") as { type?: string; cwd?: string };
		if (header.type !== "session" || typeof header.cwd !== "string") return undefined;
		cwd = header.cwd;
	} catch {
		return undefined;
	}
	for (const line of lines) {
		// Tool results can be large; only parse lines that can be a user message.
		if (!line.includes('"role":"user"')) continue;
		try {
			const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
			if (entry.type !== "message" || entry.message?.role !== "user") continue;
			const { text, files } = splitAttachments(messageText(entry.message.content));
			return { path, title: chatTitle(text, files), cwd, modified };
		} catch {
			// Not a complete entry; keep looking.
		}
	}
	// A session without a user message has nothing to show.
	return undefined;
}

/** Saved chats, most recent first. */
export function listChats(sessionDir: string): SavedChat[] {
	if (!existsSync(sessionDir)) return [];
	const chats: SavedChat[] = [];
	const seen = new Set<string>();
	for (const name of readdirSync(sessionDir)) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(sessionDir, name);
		seen.add(path);
		try {
			const modified = statSync(path).mtimeMs;
			let entry = cache.get(path);
			if (!entry || entry.modified !== modified) {
				entry = { modified, chat: summarize(path, modified) };
				cache.set(path, entry);
			}
			if (entry.chat) chats.push(entry.chat);
		} catch {
			// Removed or unreadable while listing.
		}
	}
	for (const path of cache.keys()) {
		if (!seen.has(path)) cache.delete(path);
	}
	return chats.sort((a, b) => b.modified - a.modified);
}

interface Entry {
	type?: string;
	id?: string;
	parentId?: string | null;
	message?: unknown;
}

/**
 * The conversation in a pi session file, as the user had it on screen: every
 * message leading up to the latest entry. When pi tidies a long conversation
 * (compaction) the model sees only a summary of the older part, but the file
 * keeps every message, and so does this.
 */
export function readMessages(path: string): unknown[] {
	const byId = new Map<string, Entry>();
	let latest: Entry | undefined;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as Entry;
			if (entry.type === "session" || typeof entry.id !== "string") continue;
			byId.set(entry.id, entry);
			latest = entry;
		} catch {
			// Not a complete entry.
		}
	}
	const chain: Entry[] = [];
	const seen = new Set<Entry>();
	for (let entry = latest; entry && !seen.has(entry); entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
		seen.add(entry);
		chain.push(entry);
	}
	chain.reverse();
	return chain.flatMap((entry) => {
		if (entry.type === "message" && entry.message) return [entry.message];
		if (entry.type === "compaction") return [{ role: "deskCompaction" }];
		return [];
	});
}

/** File grants come from the picker or a drop, independently of the conversation text. */
export function readAttachmentGrants(session: string): Set<string> {
	try {
		const files: unknown = JSON.parse(readFileSync(`${session}.attachments.json`, "utf8"));
		if (Array.isArray(files)) return new Set(files.filter((file) => typeof file === "string" && isAbsolute(file)));
	} catch {
		// An older chat or an unreadable grants file has no saved grants.
	}
	return new Set();
}

export function writeAttachmentGrants(session: string, files: Set<string>): void {
	writeFileAtomic(`${session}.attachments.json`, JSON.stringify([...files]), { mode: 0o600 });
}

export function removeAttachmentGrants(session: string): void {
	rmSync(`${session}.attachments.json`, { force: true });
}
