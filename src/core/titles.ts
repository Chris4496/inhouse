/**
 * Chat titles written by the model. A chat is first listed under the opening
 * line of its first message; once its first reply is in, the model is asked
 * for a short title, which is kept beside the saved chats.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { writeFileAtomic } from "./files.ts";

const TITLE_TIMEOUT_MS = 15_000;
/** How much of the message and of the reply the model is shown. A long reply tempts it to summarise. */
const REQUEST_LENGTH = 500;
const REPLY_LENGTH = 200;
const MAX_TITLE_LENGTH = 60;
const MAX_TITLE_WORDS = 8;

// Worded and laid out for a small model. Left to itself it answers the message
// or repeats the reply; the examples and the closing "Title" line keep it on a title.
const INSTRUCTIONS = `You write titles for a chat list. Given the start of a conversation, reply with a title of 2 to 6 words that names its topic. Write the title in the language of the user's message. Do not answer or summarise the conversation. Use only names and facts from it. Reply with the title only: no quotes, no full stop.

Examples of good titles:
Lease renewal letter
Files in the Downloads folder
東京旅行計劃
Résumé du rapport annuel`;

/**
 * Tidies what the model wrote, and rejects it when it is not a title: a
 * sentence, a question back to the user, or one with a number the conversation
 * never mentioned (small models like to add a year).
 */
export function cleanTitle(raw: string, conversation: string): string | undefined {
	let title = (raw.trim().split("\n")[0] ?? "").trim();
	title = title.replace(/^(title|subject)\s*[:：]\s*/i, "");
	title = title.replace(/^["'“”‘’「『*#\s]+|["'“”‘’」』*\s]+$/g, "").replace(/[.。]$/, "").trim();
	if (!title || title.length > MAX_TITLE_LENGTH || title.split(/\s+/).length > MAX_TITLE_WORDS) return undefined;
	if (/[?？]$/.test(title)) return undefined;
	if ((title.match(/\d+/g) ?? []).some((number) => !conversation.includes(number))) return undefined;
	return title;
}

/**
 * Asks the model server for a title, outside any chat's own conversation.
 * Returns undefined when the answer is not usable; throws when the request is
 * aborted or fails.
 */
export async function generateTitle(
	server: { port: number; apiKey: string },
	modelId: string,
	request: string,
	reply: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const conversation = `User: ${request.slice(0, REQUEST_LENGTH)}${reply ? `\n\nAssistant: ${reply.slice(0, REPLY_LENGTH)}` : ""}`;
	const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.apiKey}` },
		signal: AbortSignal.any([signal, AbortSignal.timeout(TITLE_TIMEOUT_MS)]),
		body: JSON.stringify({
			model: modelId,
			max_tokens: 24,
			temperature: 0,
			// A title needs no reasoning, and with it the answer would not fit in the token limit.
			chat_template_kwargs: { enable_thinking: false },
			messages: [
				{ role: "system", content: INSTRUCTIONS },
				{ role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\nTitle (2 to 6 words):` },
			],
		}),
	});
	if (!response.ok) throw new Error(`The model server answered ${response.status}.`);
	const body = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
	const content = body.choices?.[0]?.message?.content;
	return typeof content === "string" ? cleanTitle(content, conversation) : undefined;
}

/** Titles by session file name, in one small file beside the saved chats. */
export class TitleStore {
	private readonly file: string;
	private titles: Record<string, string> = {};

	constructor(file: string) {
		this.file = file;
		try {
			const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			for (const [name, title] of Object.entries(saved)) if (typeof title === "string") this.titles[name] = title;
		} catch {
			// No titles yet.
		}
	}

	get(sessionPath: string): string | undefined {
		return this.titles[basename(sessionPath)];
	}

	set(sessionPath: string, title: string): void {
		this.titles[basename(sessionPath)] = title;
		this.save();
	}

	delete(sessionPath: string): void {
		if (!(basename(sessionPath) in this.titles)) return;
		delete this.titles[basename(sessionPath)];
		this.save();
	}

	private save(): void {
		writeFileAtomic(this.file, JSON.stringify(this.titles, undefined, "\t"));
	}
}
