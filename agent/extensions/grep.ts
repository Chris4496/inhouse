/**
 * pi's grep, with results sized for a small model: at most 20 matches and
 * 8 KB per call, instead of pi's 100 matches and 50 KB. A larger `limit` is
 * capped, and the closing note says so rather than inviting a bigger one.
 *
 * pi still does the searching. This lowers the limit it is given and cuts its
 * output further, which keeps vendor/pi an unmodified copy of pi.
 */

import {
	createGrepToolDefinition,
	type ExtensionAPI,
	formatSize,
	type GrepToolDetails,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_MATCHES = 20;
const MAX_BYTES = 8 * 1024;
/** pi's own cap on one line of grep output; it is not exported. */
const LINE_LENGTH = 500;

export default function grep(pi: ExtensionAPI) {
	const builtin = createGrepToolDefinition(process.cwd());

	pi.registerTool({
		...builtin,
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${MAX_MATCHES} matches or ${MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${LINE_LENGTH} chars.`,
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

			// Without details pi added no closing note: nothing was cut.
			const found = result.details;
			const block = result.content[0];
			if (!found || block?.type !== "text") return result;

			// pi ends its output with one note in brackets; rebuild it for the smaller limits.
			const noteStart = block.text.lastIndexOf("\n\n[");
			const output = noteStart === -1 ? block.text : block.text.slice(0, noteStart);
			const truncation = truncateHead(output, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes: MAX_BYTES });
			const details: GrepToolDetails = {};
			const notices: string[] = [];
			if (found.matchLimitReached) {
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
			if (found.linesTruncated) {
				notices.push(`Some lines truncated to ${LINE_LENGTH} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}

			const text = notices.length > 0 ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content;
			return {
				content: [{ type: "text", text }],
				details: Object.keys(details).length > 0 ? details : undefined,
			};
		},
	});
}
