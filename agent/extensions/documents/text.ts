import { createReadStream } from "node:fs";
import { type AgentToolResult, type ReadToolDetails, type ReadToolInput, truncateHead } from "@earendil-works/pi-coding-agent";

export type ReadInput = ReadToolInput & { query?: string; all?: boolean; page?: number };
export const READ_MAX_LINES = 200;
const READ_MAX_BYTES = 8 * 1024;
const READ_ALL_MAX_BYTES = 128 * 1024;
const PASSAGE_LINES = 12;
const LONG_LINE_CHARS = 1024 * 1024;

/** Cuts a string to at most maxBytes of UTF-8 without splitting a character. */
function truncateStartToBytes(value: string, maxBytes: number): string {
	const buffer = Buffer.from(value, "utf-8");
	if (buffer.length <= maxBytes) return value;

	let end = maxBytes;
	while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) {
		end--;
	}
	return buffer.subarray(0, end).toString("utf-8");
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();

/** Collect just the lines for one model request, keeping the line numbers in the original source. */
function collector({ offset = 1, limit, query: rawQuery, all }: ReadInput, source?: string) {
	if (!Number.isInteger(offset) || offset < 1) throw new Error("offset must be a positive integer");
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("limit must be a positive integer");
	const query = rawQuery?.trim();
	if (rawQuery !== undefined && !query) throw new Error("query must contain a heading or keyword");
	const needle = query && normalize(query);
	const origin = source ? `Source: ${truncateStartToBytes(source, 500)}\n` : "";
	const limitWasCapped = limit !== undefined && limit > READ_MAX_LINES;
	const count = limit !== undefined ? Math.min(limit, READ_MAX_LINES) : query ? PASSAGE_LINES : Infinity;
	const selectedLines: string[] = [];
	let totalFileLines = 0;
	let startLineDisplay = 0;
	let heading = "";
	let bytes = 0;
	let clipped = false;

	function line(text: string, oversized = false) {
		totalFileLines++;
		if (selectedLines.length >= count || bytes > READ_ALL_MAX_BYTES) return;
		if (!startLineDisplay) {
			if (query || offset > 1) {
				const match = /^\s{0,3}#{1,6}\s+(.+)$/.exec(text);
				if (match?.[1]) heading = `Heading (line ${totalFileLines}): ${truncateStartToBytes(match[1], 240)}\n`;
			}
			if (totalFileLines < offset) return;
			if (oversized) clipped = true;
			if (needle && !normalize(text).includes(needle)) return;
			startLineDisplay = totalFileLines;
		}
		if (oversized) clipped = true;
		selectedLines.push(text);
		bytes += Buffer.byteLength(text, "utf8") + 2;
	}

	function finish(): AgentToolResult<ReadToolDetails | undefined> {
		if (offset > totalFileLines) throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
		const warning = "A line exceeds one million characters. Only its beginning was inspected. Split the source into shorter lines.";
		const result = startLineDisplay ? format() : {
			content: [{ type: "text" as const, text: `${origin}No matching line for ${JSON.stringify(query)}.` }],
			details: undefined,
		};
		if (clipped) {
			result.content.unshift({ type: "text", text: `[Extraction note: ${warning}]\n` });
			result.details = { ...result.details, warning } as ReadToolDetails;
		}
		return result;
	}
	return { line, finish };

	function format(): AgentToolResult<ReadToolDetails | undefined> {
		const numberedContent = selectedLines.map((line, index) => `${startLineDisplay + index}│${line}`).join("\n");
		if (all) {
			if (Buffer.byteLength(numberedContent, "utf-8") <= READ_ALL_MAX_BYTES) {
				return {
					content: [{ type: "text", text: `${origin}${origin ? "\n" : ""}${numberedContent}\n\n[Showing lines 1-${totalFileLines} of ${totalFileLines}.]` }],
					details: undefined,
				};
			}
			let allTruncation = truncateHead(numberedContent, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes: READ_ALL_MAX_BYTES });
			let displayed = allTruncation.content;
			if (allTruncation.firstLineExceedsLimit) {
				const prefix = "1│";
				const marker = "… [line truncated]";
				const available = Math.max(0, READ_ALL_MAX_BYTES - Buffer.byteLength(prefix + marker, "utf-8"));
				displayed = `${prefix}${truncateStartToBytes(selectedLines[0] ?? "", available)}${marker}`;
				allTruncation = {
					...allTruncation,
					content: displayed,
					outputLines: 1,
					outputBytes: Buffer.byteLength(displayed, "utf-8"),
				};
			}
			const endLine = allTruncation.outputLines;
			return {
				content: [
					{
						type: "text",
						text: `${origin}${origin ? "\n" : ""}${displayed}\n\n[Truncated at ${READ_ALL_MAX_BYTES / 1024}KB to fit context. Showing lines 1-${endLine} of ${totalFileLines}. Use query to search or offset=${endLine + 1} to continue.]`,
					},
				],
				details: { truncation: allTruncation },
			};
		}
		let truncation = truncateHead(numberedContent, { maxLines: READ_MAX_LINES, maxBytes: READ_MAX_BYTES });
		let displayedContent = truncation.content;
		if (truncation.firstLineExceedsLimit) {
			// The first line alone is over the limit: show as much of it as fits.
			const prefix = `${startLineDisplay}│`;
			const marker = "… [line truncated]";
			const availableBytes = Math.max(0, READ_MAX_BYTES - Buffer.byteLength(prefix + marker, "utf-8"));
			displayedContent = `${prefix}${truncateStartToBytes(selectedLines[0] ?? "", availableBytes)}${marker}`;
			truncation = {
				...truncation,
				content: displayedContent,
				outputLines: 1,
				outputBytes: Buffer.byteLength(displayedContent, "utf-8"),
			};
		}

		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const notices: string[] = [];
		if (limitWasCapped) notices.push(`limit capped at ${READ_MAX_LINES} lines.`);
		if (truncation.firstLineExceedsLimit) notices.push(`Line ${startLineDisplay} was truncated.`);
		let rangeNotice = `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}.`;
		if (endLineDisplay < totalFileLines) rangeNotice += ` ${query ? "Omit query and use" : "Use"} offset=${endLineDisplay + 1} to continue.`;
		if (query && startLineDisplay < totalFileLines) rangeNotice += ` To find the next match, keep query and use offset=${startLineDisplay + 1}.`;
		notices.push(rangeNotice);

		return {
			content: [{ type: "text", text: `${origin}${heading}${origin || heading ? "\n" : ""}${displayedContent}\n\n[${notices.join(" ")}]` }],
			details: truncation.truncated ? { truncation } : undefined,
		};
	}
}

export function readTextWindow(text: string, params: ReadInput, source?: string) {
	const lines = collector(params, source);
	let from = 0;
	for (;;) {
		const to = text.indexOf("\n", from);
		const end = to === -1 ? text.length : to;
		const oversized = end - from > LONG_LINE_CHARS;
		lines.line(text.slice(from, Math.min(end, from + LONG_LINE_CHARS)).replace(/\r$/, ""), oversized);
		if (to === -1) break;
		from = to + 1;
	}
	return lines.finish();
}

/** Bound memory even for a long CSV record without a newline. The final empty line counts. */
export async function readTextFile(path: string, params: ReadInput, source: string, signal?: AbortSignal) {
	const lines = collector(params, source);
	let tail = "";
	let clipped = false;
	const input = createReadStream(path, { encoding: "utf8", signal });
	for await (const data of input) {
		const chunk = String(data);
		let from = 0;
		for (;;) {
			const to = chunk.indexOf("\n", from);
			const end = to === -1 ? chunk.length : to;
			const room = LONG_LINE_CHARS - tail.length;
			if (end - from > room) clipped = true;
			tail += chunk.slice(from, Math.min(end, from + room));
			if (to === -1) break;
			lines.line(tail.replace(/\r$/, ""), clipped);
			tail = "";
			clipped = false;
			from = to + 1;
		}
	}
	lines.line(tail.replace(/\r$/, ""), clipped);
	return lines.finish();
}
