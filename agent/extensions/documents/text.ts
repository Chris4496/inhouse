import { createReadStream } from "node:fs";
import type { AgentToolResult, ExtensionToolContext, ReadToolDetails } from "@earendil-works/pi-coding-agent";

export interface ReadCursor {
	line: number;
	char: number;
	part?: number;
}

export interface ReadInput {
	cursor?: ReadCursor;
	next?: ReadCursor;
	path: string;
	query?: string;
	budget: number;
}

const LONG_LINE_CHARS = 1024 * 1024;

// At an estimated two UTF-8 bytes per token, target half of the remaining
// context. The byte cap is conservative when the provider has no token count.
export function readBudget(ctx: ExtensionToolContext) {
	const usage = ctx.getContextUsage?.();
	const available = usage?.tokens != null ? usage.contextWindow - usage.tokens : Math.min(usage?.contextWindow ?? ctx.model?.contextWindow ?? 8192, 8192);
	return Math.max(512, Math.min(128 * 1024, available - 512));
}

function clip(value: string, maxBytes: number) {
	const bytes = Buffer.from(value);
	if (bytes.length <= maxBytes) return value;
	let end = maxBytes;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString();
}

export const normalizeQuery = (text: string) => text.normalize("NFKC").toLowerCase();

// Compatibility characters can expand during search. Locate the hit in the
// original text before clipping a wide row, so the returned evidence is literal.
function originalPosition(text: string, match: number) {
	if (!match || normalizeQuery(text.slice(0, match)).length === match) return match;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (normalizeQuery(text.slice(0, mid)).length < match) low = mid + 1;
		else high = mid;
	}
	return low;
}

/** Scan to EOF for accurate totals, retaining only the next contiguous window.
 * Search windows include nearby context, but only hits advance the match count. */
function collector(input: ReadInput, source: string) {
	const { cursor, budget } = input;
	const query = input.query?.trim();
	if (input.query !== undefined && !query) throw new Error("Enter a keyword or omit query.");
	const needle = query && normalizeQuery(query);
	const page = needle && /^page\s+(\d+)$/.exec(needle)?.[1];
	const limit = query ? Math.min(8192, budget) : budget;
	let pdfPage: string | undefined;
	let heading = "";
	let until = 0;
	let lineNumber = 0;
	let matches = 0;
	let previousMatches = 0;
	let shownMatches = 0;
	let first = 0;
	let last = 0;
	let output = "";
	let used = 0;
	let oversized = false;
	let clipped = false;
	let next: ReadCursor | undefined;

	function line(text: string, tooLong = false) {
		lineNumber++;
		oversized ||= tooLong;
		if (!needle && next) return;
		const title = /^\s{0,3}#{1,6}\s+(.+)$/.exec(text)?.[1];
		const pageTitle = /^Page (\d+)(?: \(OCR\))?$/.exec(title ?? "")?.[1];
		if (pageTitle) pdfPage = pageTitle;
		const boundary = title && (!pdfPage || pageTitle);
		if (boundary) {
			heading = `Heading (line ${lineNumber}): ${clip(title, 180)}`;
			until = 0;
		}
		const inPage = page && pdfPage;
		const match = needle && !inPage ? normalizeQuery(text).indexOf(needle) : -1;
		const hit = inPage ? pdfPage === page : match >= 0;
		if (hit) matches++;
		if (next) return;
		if (cursor && lineNumber < cursor.line) {
			if (hit) previousMatches++;
			return;
		}
		if (hit && !inPage) until = lineNumber + 11;
		if (needle && !hit && lineNumber > until) return;

		const char = cursor?.line === lineNumber ? cursor.char : 0;
		const lead = last + 1 !== lineNumber && !boundary && heading ? `${heading}\n\n` : "";
		const prefix = `${lead}${lineNumber}│`;
		let row = `${prefix}${text.slice(char)}\n`;
		if (used + Buffer.byteLength(row) > limit) {
			// Keep ordinary lines intact. Optional context must never displace a hit.
			if (output) {
				if (!needle || hit) next = { line: lineNumber, char: 0 };
				else until = 0;
				return;
			}
			const room = limit - Buffer.byteLength(prefix) - 32;
			if (match >= 0) {
				// Center a wide matching row on the hit, even far into a spreadsheet.
				let start = Math.max(0, originalPosition(text, match) - Math.floor(room / 8));
				if (start && /[\uDC00-\uDFFF]/.test(text[start] ?? "")) start--;
				const excerpt = clip(text.slice(start), room);
				row = `${prefix}${start ? "… " : ""}${excerpt}… [line truncated]\n`;
				clipped = true;
			} else {
				const fragment = clip(text.slice(char), room);
				row = `${prefix}${fragment}\n`;
				next = { line: lineNumber, char: char + fragment.length, part: (cursor?.part ?? 1) + 1 };
			}
		}
		first ||= lineNumber;
		last = lineNumber;
		if (hit) shownMatches++;
		output += row;
		used += Buffer.byteLength(row);
	}

	function finish(): AgentToolResult<ReadToolDetails | undefined> {
		input.next = next;
		const warnings = [];
		if (oversized) warnings.push("A line exceeds one million characters. Only its beginning was inspected.");
		if (clipped) warnings.push("Part of a long line was omitted.");
		const warning = warnings.join(" ");
		const header = warning ? `[Extraction note: ${warning}]\n` : "";
		const origin = `Source: ${clip(source, 500)}\n`;
		const more = next ? " Repeat this read for more." : cursor ? " End of results." : "";
		const fragment = cursor?.part || next?.part ? ` Line ${first}, part ${cursor?.part ?? 1}${next?.part ? " continues" : " ends"}.` : "";
		const note = query
			? `[Excerpts only: Matching lines ${previousMatches + 1}-${previousMatches + shownMatches} of ${matches}.${fragment}${more}]`
			: `[Showing lines ${first}-${last} of ${lineNumber}.${fragment}${more}]`;
		const body = output ? `${output.startsWith("Heading (") ? "" : "\n"}${output}\n${note}`
			: `No matching line for ${JSON.stringify(query)}.`;
		return {
			content: [{ type: "text", text: header + origin + body }],
			details: warning ? { warning } as ReadToolDetails : undefined,
		};
	}
	return { line, finish };
}

export function readTextWindow(text: string, params: ReadInput, source: string) {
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
