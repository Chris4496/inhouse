/**
 * `ls` for the desktop app, in place of pi's.
 *
 * pi lists a folder by name and stops at a limit. A small model reads the end
 * of a cut-off list as the end of the folder, and takes the last name shown
 * for the newest file. This one can sort by date, shows the dates when it
 * does, and says plainly how much of the folder is missing and in what order
 * the shown part is.
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadAccess } from "./access.ts";
import { canonical, MAX_LIST_ENTRIES, resolveToolPath } from "./paths.ts";
import { refusalFor } from "./protect.ts";

const ListParameters = Type.Object({
	path: Type.Optional(Type.String({ description: "Folder to list (default: the shared folder)" })),
	sort: Type.Optional(
		Type.Union([Type.Literal("name"), Type.Literal("newest"), Type.Literal("oldest")], {
			description: 'Order of the list: "name" (default), "newest" or "oldest" by the date each item was last changed',
		}),
	),
	limit: Type.Optional(Type.Number({ description: `Maximum number of items to return (default and most: ${MAX_LIST_ENTRIES})` })),
});

interface Entry {
	name: string;
	folder: boolean;
	modified: Date;
}

function stamp(date: Date): string {
	const two = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function listDirectory(folder: string, options: { sort?: "name" | "newest" | "oldest"; limit?: number } = {}): string {
	let names: string[];
	try {
		names = readdirSync(folder);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`There is no folder at ${folder}.`);
		if (code === "ENOTDIR") throw new Error(`${folder} is a file, not a folder.`);
		throw new Error(`The folder could not be listed: ${error instanceof Error ? error.message : String(error)}`);
	}

	const access = loadAccess();
	const filterProtected = access.roots.length > 0 || access.full;
	const entries: Entry[] = [];
	let protectedOmitted = false;
	for (const name of names) {
		const fullPath = join(folder, name);
		try {
			if (filterProtected) {
				const verdict = refusalFor(canonical(fullPath), access, { write: false, attachable: false });
				if (verdict && "protected" in verdict) {
					protectedOmitted = true;
					continue;
				}
			}
			const stats = statSync(fullPath);
			entries.push({ name, folder: stats.isDirectory(), modified: stats.mtime });
		} catch {
			// Gone, or a link to nothing: leave it out.
		}
	}
	if (entries.length === 0) {
		return protectedOmitted
			? "(empty folder)\n\n[Protected items (passwords, keys, hidden files or app data) were left out.]"
			: "(empty folder)";
	}

	const sort = options.sort ?? "name";
	if (sort === "name") entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
	else entries.sort((a, b) => (sort === "newest" ? b.modified.getTime() - a.modified.getTime() : a.modified.getTime() - b.modified.getTime()));

	const limit = Math.max(1, Math.min(MAX_LIST_ENTRIES, Math.floor(options.limit && options.limit > 0 ? options.limit : MAX_LIST_ENTRIES)));
	const shown = entries.slice(0, limit);
	const lines = shown.map((entry) => `${sort === "name" ? "" : `${stamp(entry.modified)}  `}${entry.name}${entry.folder ? "/" : ""}`);

	const total = entries.length;
	let note: string;
	if (sort !== "name") {
		note = total > shown.length ? `These are the ${shown.length} ${sort} of ${total} items, ${sort} first.` : `All ${total} items, ${sort} first.`;
	} else if (total > shown.length) {
		note = `Only the first ${shown.length} of ${total} items are shown, in name order. ${total - shown.length} more are not shown, so the last name above is NOT the newest item. To find the most recent items, call ls again with sort "newest". To find a particular file, use find.`;
	} else {
		note = `All ${total} items, in name order. Name order is not date order: for the most recent items, call ls again with sort "newest".`;
	}
	if (protectedOmitted) note += " Protected items (passwords, keys, hidden files or app data) were left out.";
	return `${lines.join("\n")}\n\n[${note}]`;
}

const listTool = defineTool({
	name: "ls",
	label: "ls",
	description: `List what is in a folder, with '/' after folders. Sorted by name unless sort is "newest" or "oldest", which also show each item's date. At most ${MAX_LIST_ENTRIES} items are returned; the result says when there are more. To find the most recent or the oldest files, always use sort.`,
	promptSnippet: "List what is in a folder",
	parameters: ListParameters,

	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		signal?.throwIfAborted();
		const folder = resolveToolPath(params.path?.trim() || ".", ctx.cwd);
		return {
			content: [{ type: "text" as const, text: listDirectory(folder, { sort: params.sort, limit: params.limit }) }],
			details: {},
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(listTool);
}
