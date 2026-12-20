/**
 * pi's grep, with results sized for a small model: at most 20 matches and
 * 8 KB per call, instead of pi's 100 matches and 50 KB. A larger `limit` is
 * capped, and the closing note says so rather than inviting a bigger one.
 *
 * pi still does the searching. This lowers the limit it is given and cuts its
 * output further, which keeps vendor/pi an unmodified copy of pi.
 *
 * pi searches hidden files too, and the guard only sees the folder searched,
 * so matches in files the model may not open (keys, .env files, app data:
 * protect.ts) are taken out of the output here.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import {
	createGrepToolDefinition,
	type ExtensionAPI,
	formatSize,
	type GrepToolDetails,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadAccess } from "./access.ts";
import { canonical, resolveBuiltinToolPath } from "./paths.ts";
import { refusalFor } from "./protect.ts";

const MAX_MATCHES = 20;
const MAX_BYTES = 8 * 1024;
/** pi's own cap on one line of grep output; it is not exported. */
const LINE_LENGTH = 500;
const NO_MATCHES = "No matches found";
const LEFT_OUT = "Matches in protected files (passwords, keys, hidden files or app data) were left out";

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Removes the lines of pi's output that come from files the model may not
 * open. Each line starts with the file's path relative to the folder searched,
 * then ":12: " for a match or "-12- " for a context line; a path can hold
 * those characters too, so the split is the one that names a file there.
 */
function withoutProtected(output: string, folder: string): { text: string; leftOut: boolean } {
	const access = loadAccess();
	const verdicts = new Map<string, boolean>();
	const allowed = (relative: string): boolean | undefined => {
		let verdict = verdicts.get(relative);
		if (verdict === undefined) {
			const file = join(folder, relative);
			try {
				if (!statSync(file).isFile()) return undefined;
			} catch {
				return undefined;
			}
			verdict = refusalFor(canonical(file), access, { write: false, attachable: false }) === undefined;
			verdicts.set(relative, verdict);
		}
		return verdict;
	};
	let leftOut = false;
	const kept = output.split("\n").filter((line) => {
		for (const split of line.matchAll(/([:-])\d+\1 /g)) {
			const verdict = allowed(line.slice(0, split.index));
			if (verdict === undefined) continue;
			if (!verdict) leftOut = true;
			return verdict;
		}
		// Not a line pi writes for a file: keep nothing it cannot account for.
		leftOut = true;
		return false;
	});
	return { text: kept.join("\n"), leftOut };
}

export default function grep(pi: ExtensionAPI) {
	const builtin = createGrepToolDefinition(process.cwd());

	pi.registerTool({
		...builtin,
		description: `Search across plain text files. For attachments or PDFs use read with query. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${MAX_MATCHES} matches or ${MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${LINE_LENGTH} chars.`,
		parameters: Type.Object({
			...builtin.parameters.properties,
			limit: Type.Optional(
				Type.Integer({
					minimum: 1,
					description: `Maximum number of matches to return (default and maximum: ${MAX_MATCHES})`,
				}),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const limit = Math.min(MAX_MATCHES, Math.max(1, params.limit ?? MAX_MATCHES));
			const limitWasCapped = params.limit !== undefined && params.limit > MAX_MATCHES;
			const result = await createGrepToolDefinition(ctx.cwd).execute(
				toolCallId,
				{ ...params, limit },
				signal,
				onUpdate,
				ctx,
			);

			const found = result.details;
			const block = result.content[0];
			if (block?.type !== "text" || block.text === NO_MATCHES) return result;

			// pi ends its output with one note in brackets when it cut something; rebuild it for the smaller limits.
			const noteStart = found ? block.text.lastIndexOf("\n\n[") : -1;
			let output = noteStart === -1 ? block.text : block.text.slice(0, noteStart);
			let leftOut = false;
			const folder = resolveBuiltinToolPath(params.path || ".", ctx.cwd);
			if (isDirectory(folder)) ({ text: output, leftOut } = withoutProtected(output, folder));
			if (!output) output = NO_MATCHES;
			const truncation = truncateHead(output, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes: MAX_BYTES });
			const details: GrepToolDetails = {};
			const notices: string[] = [];
			if (found?.matchLimitReached) {
				const nextLimit = Math.min(MAX_MATCHES, limit * 2);
				notices.push(
					limitWasCapped
						? `limit capped at ${MAX_MATCHES} matches; refine pattern`
						: nextLimit > limit
							? `${limit} matches limit reached. Use limit=${nextLimit} for more, or refine pattern`
							: `${limit} matches limit reached. Refine pattern`,
				);
				details.matchLimitReached = limit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (found?.linesTruncated) {
				notices.push(`Some lines truncated to ${LINE_LENGTH} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}

			if (leftOut) notices.push(LEFT_OUT);
			const text = notices.length > 0 ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content;
			return {
				content: [{ type: "text", text }],
				details: Object.keys(details).length > 0 ? details : undefined,
			};
		},
	});
}
