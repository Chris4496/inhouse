import { readFileSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { writeFileAtomic } from "./files.ts";

const TITLE_LENGTH = 80;

/** A chat saved on disk. */
export interface SavedChat {
	path: string;
	title: string;
	cwd: string | null;
	modified: number;
}

/** A chat's title: the first line of its first message, or its first attachment. */
export function chatTitle(text: string, files: string[]): string {
	const firstLine = text.trim().split("\n")[0] ?? "";
	return firstLine.slice(0, TITLE_LENGTH) || files[0]?.split(/[/\\]/).filter(Boolean).pop() || "Untitled chat";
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
