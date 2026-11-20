/**
 * Attached files travel to the model as a short list at the top of the user's
 * message. These helpers write that list and read it back from saved chats.
 */

// Spelled out because a small model that was refused a file earlier in the chat
// otherwise assumes it still cannot open it.
const PREFIX = "The user attached these files. You can open them with the read tool:\n";
/** Wording used by earlier versions; still recognised in saved chats. */
const OLD_PREFIXES = ["Attached files:\n"];

export function withAttachments(text: string, files: string[]): string {
	if (files.length === 0) return text;
	return `${PREFIX}${files.map((file) => `- ${file}`).join("\n")}\n\n${text}`;
}

export function splitAttachments(message: string): { text: string; files: string[] } {
	const prefix = [PREFIX, ...OLD_PREFIXES].find((candidate) => message.startsWith(candidate));
	if (!prefix) return { text: message, files: [] };
	const end = message.indexOf("\n\n", prefix.length);
	if (end === -1) return { text: message, files: [] };
	const lines = message.slice(prefix.length, end).split("\n");
	if (!lines.every((line) => line.startsWith("- "))) return { text: message, files: [] };
	return { text: message.slice(end + 2), files: lines.map((line) => line.slice(2)) };
}

/** Plain text of a pi message's content, which is a string or a list of blocks. */
export function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * Sent by the app, not the user, when a reply stops because the model ran out
 * of room. The request is repeated because tidying the conversation can blur
 * it. Hidden when a saved chat is shown.
 */
const CONTINUE_PREFIX = "Continue from where you stopped. Do not repeat what you already wrote. The request was:\n";
export const ANSWER_NOW_PROMPT = "Answer my last question now using the information you already have. Skip any remaining steps, including requests to open more sources. Give the answer in plain language.";

export function continuePrompt(request: string): string {
	return CONTINUE_PREFIX + request;
}

export function isContinuePrompt(text: string): boolean {
	return text === ANSWER_NOW_PROMPT || text.startsWith(CONTINUE_PREFIX);
}
