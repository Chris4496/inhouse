/**
 * Ends the system prompt with today's date and the shared folder, as pi 0.80
 * did:
 *
 *   Current date: 2026-10-22
 *   Current working directory: /Users/…/Documents/Inhouse
 *
 * pi 1.x leaves the date out, so that the prompt stays the same from one day
 * to the next for providers' prompt caches, and puts the folder in a <cwd>
 * section instead. The assistant needs the date for "this week", "newest" and
 * the like, and a small model is better served by the wording it was tuned on.
 *
 * It runs on every request, after the guard has rewritten the prompt, so a
 * chat that stays open past midnight gets the new date.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAccess } from "./access.ts";

/**
 * pi 1.x's working-folder section. pi puts it last, but the guard may already
 * have added text after it, such as the note that web access is off.
 */
const CWD_SECTION = /\n*<cwd>\n([^\n]*)\n<\/cwd>\n*/;

function today(): string {
	const now = new Date();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${now.getFullYear()}-${month}-${day}`;
}

export function endPrompt(systemPrompt: string, cwd: string | null, date = today(), relativeCwd = false): string {
	if (systemPrompt.includes("\nCurrent date: ")) return systemPrompt;
	const section = CWD_SECTION.exec(systemPrompt);
	const body = (section ? systemPrompt.replace(CWD_SECTION, "\n\n") : systemPrompt).trimEnd();
	if (!cwd) return `${body}\n\nCurrent date: ${date}`;
	// In a benchmark, vary just this label. pi, its tools and their access checks retain the real cwd.
	const location = relativeCwd ? "." : section?.[1] ?? cwd;
	return `${body}\n\nCurrent date: ${date}\nCurrent working directory: ${location}`;
}

export default function promptEnd(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		const cwd = loadAccess().roots.length > 0 ? ctx.cwd : null;
		const systemPrompt = endPrompt(event.systemPrompt, cwd, today(), process.env.INHOUSE_BENCH_RELATIVE_CWD === "1");
		return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
	});
}
