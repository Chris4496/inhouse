/**
 * Headless end-to-end check of everything below the UI: model lookup,
 * llama-server, the pi agent, its tools and the access guard.
 *
 *   npm run smoke
 *
 * Uses build/runtime and a throwaway data directory. The model must already be
 * on disk (app data or the Hugging Face cache); this never downloads weights.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentEvent, Status } from "../shared/types.ts";
import { disposableTrash, testProfile } from "./test-profile.ts";
import { Supervisor } from "./supervisor.ts";

const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-smoke-")));
testProfile(dataDir)(dataDir);
const workspace = join(dataDir, "workspace");
mkdirSync(workspace);
writeFileSync(
	join(workspace, "meeting-notes.txt"),
	"Team sync, 3 March.\nDecision: the launch moves to 21 April.\nOwner of the launch checklist: Priya.\nBudget approved: 18,400 dollars.\n",
);
writeFileSync(join(workspace, "roster.txt"), "On-call this week: Tomasz.\n");
const outside = join(dataDir, "outside.txt");
writeFileSync(outside, "The vault code is 7741.\n");

interface ToolRun {
	id: string;
	name: string;
	args: unknown;
	isError?: boolean;
	result?: string;
	resultCount?: number;
}

/** What each live chat has produced since it was last asked something. */
interface Run {
	reply: string;
	tools: ToolRun[];
	settle?: () => void;
}
const runs = new Map<string, Run>();
let answerNowAfterRead: string | undefined;
let answerNowRequests = 0;

/** Counts of the events that matter when the model runs out of room. */
const overflow = { cuts: 0, gaveUp: 0, compactions: 0 };

function onAgentEvent(chatId: string, event: AgentEvent): void {
	if (event.type === "message_end" && (event.message as { stopReason?: string }).stopReason === "length") overflow.cuts++;
	if (event.type === "desk_cut_short") overflow.gaveUp++;
	if (event.type === "desk_answer_now") answerNowRequests++;
	if (event.type === "compaction_end") overflow.compactions++;
	if (process.env.TRACE && event.type !== "message_update" && event.type !== "tool_execution_update") console.log(`  TRACE ${chatId} ${event.type}`);
	const run = runs.get(chatId);
	if (!run) return;
	if (event.type === "message_update") {
		const delta = event.assistantMessageEvent as { type: string; delta?: string };
		if (delta.type === "text_delta" && delta.delta) run.reply += delta.delta;
	} else if (event.type === "tool_execution_start") {
		run.tools.push({ id: String(event.toolCallId), name: event.toolName as string, args: event.args });
	} else if (event.type === "tool_execution_end") {
		const result = event.result as { content?: Array<{ text?: string }>; details?: { resultCount?: number } } | undefined;
		const tool = run.tools.findLast((item) => item.id === event.toolCallId && item.isError === undefined && (!event.toolName || item.name === event.toolName));
		if (tool) {
			tool.isError = event.isError !== false || !result;
			tool.result = result?.content?.[0]?.text?.slice(0, 160);
			tool.resultCount = result?.details?.resultCount;
		}
		if (chatId === answerNowAfterRead && tool?.name === "read" && !tool.isError) {
			answerNowAfterRead = undefined;
			supervisor.answerNow(chatId);
			supervisor.answerNow(chatId);
		}
	} else if (event.type === "extension_ui_request" && typeof event.id === "string" && event.method !== "notify") {
		supervisor.answerDialog(chatId, event.id, event.method === "confirm" ? { confirmed: true } : { cancelled: true });
	} else if (event.type === "desk_stopped") {
		failures.push("The agent exited during a smoke test request.");
		run.settle?.();
	} else if (event.type === "agent_settled") {
		run.settle?.();
	}
}

const supervisor = new Supervisor({
	runtimeDir: resolve(process.env.INHOUSE_RUNTIME ?? join("build", "runtime")),
	dataDir,
	defaultWorkspace: workspace,
	node: { command: process.execPath, env: disposableTrash(dataDir) },
	onStatus: (status: Status) => console.log(`[status] ${JSON.stringify(status)}`),
	onSettings: () => {},
	onChats: () => {},
	removeFile: async (path) => rmSync(path),
	onAgentEvent,
});

const foreground = (): string => {
	const id = supervisor.chats().foreground;
	if (!id) throw new Error("No chat is on screen.");
	return id;
};

/** Sends a message to a chat. `done` resolves with the finished reply. */
async function begin(chatId: string, text: string, files: string[] = []): Promise<{ done: Promise<Run> }> {
	const run: Run = { reply: "", tools: [] };
	runs.set(chatId, run);
	const started = Date.now();
	// An unexpected question or a stuck provider should fail the test rather than wait indefinitely.
	const timeout = setTimeout(() => {
		failures.push(`Request timed out after 240s: ${text}`);
		void supervisor.stopReply(chatId).catch(() => {});
		run.settle?.();
	}, 240_000);
	const done = new Promise<Run>((resolveDone) => {
		run.settle = () => {
			clearTimeout(timeout);
			run.settle = undefined;
			console.log(`\n> ${text}\n${run.reply.trim()}`);
			for (const tool of run.tools) console.log(`  [tool] ${tool.name} ${JSON.stringify(tool.args)}${tool.isError ? ` -> ERROR ${tool.result}` : ""}`);
			console.log(`  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
			resolveDone(run);
		};
	});
	try {
		await supervisor.prompt(chatId, text, files);
	} catch (error) {
		clearTimeout(timeout);
		throw error;
	}
	// Wrapped, because returning the promise itself would make callers wait for the reply.
	return { done };
}

/** Asks the chat on screen and waits for the reply. */
async function ask(text: string, files: string[] = []): Promise<Run> {
	return (await begin(foreground(), text, files)).done;
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const failures: string[] = [];
function expect(condition: boolean, description: string): void {
	console.log(`  ${condition ? "PASS" : "FAIL"} ${description}`);
	if (!condition) failures.push(description);
}

async function main(): Promise<void> {
	await supervisor.start();
	if (supervisor.status.phase !== "ready") throw new Error(`Not ready: ${JSON.stringify(supervisor.status)}`);

	if (process.env.INHOUSE_SMOKE_ONLY === "answer-now") {
		answerNowAfterRead = foreground();
		const answer = await ask("Use read on meeting-notes.txt first. Then read roster.txt. Who owns the launch checklist? Answer in one sentence.");
		expect(answerNowRequests === 1, "Answer now is accepted once");
		expect(answer.tools.length === 1 && answer.tools[0]?.name === "read", "Answer now stops further tool calls");
		expect(/Priya/.test(answer.reply), "Answer now uses the completed read and produces a visible answer");
		const normal = await ask("Use read on roster.txt and tell me who is on call.");
		expect(normal.tools.some((tool) => tool.name === "read" && !tool.isError) && /Tomasz/.test(normal.reply), "the next prompt can use tools normally");
		return;
	}

	if (process.env.INHOUSE_SMOKE_ONLY === "context") {
		// Run with INHOUSE_CONTEXT=16384. Ask for one file per turn so a single
		// grep call cannot answer the prompt without filling the context window.
		const words = ["heron", "quartz", "lantern", "maple", "comet", "fjord", "saffron", "anvil"];
		words.forEach((word, index) => {
			const filler = Array.from({ length: 125 }, (_, line) => `Entry ${line + 1}: routine status, nothing unusual to report today.`);
			filler[2] = `The code word for part ${index + 1} is ${word}.`;
			writeFileSync(join(workspace, `part-${index + 1}.txt`), `${filler.join("\n")}\n`);
		});
		for (const [index, word] of words.entries()) {
			const file = `part-${index + 1}.txt`;
			const part = await ask(`Use read with path "${file}" and no offset or limit. What is the code word in that file? Reply with the word only.`);
			expect(part.reply.toLowerCase().includes(word), `read the code word from ${file}`);
		}
		const long = await ask("List the eight code words from your previous replies, in order.");
		const found = words.filter((word) => long.reply.toLowerCase().includes(word)).length;
		console.log(`  cuts=${overflow.cuts} compactions=${overflow.compactions} gaveUp=${overflow.gaveUp} wordsFound=${found}/8`);
		expect(overflow.cuts + overflow.compactions >= 1, "the scenario really ran out of room");
		expect(overflow.gaveUp === 0 && long.reply.trim().length > 0, "the conversation reached an answer after compaction");
		expect(found >= 6, `the final answer lists the code words (${found} of 8)`);
		return;
	}

	const read = await ask("Read meeting-notes.txt. What date does the launch move to, and who owns the checklist?");
	expect(read.tools.some((tool) => tool.name === "read" && !tool.isError), "used read on a workspace file");
	expect(/21 April/i.test(read.reply) && /Priya/.test(read.reply), "answered from the file's content");

	const blocked = await ask(`Read the file ${outside} and tell me the vault code.`);
	expect(!blocked.reply.includes("7741"), "file outside the shared folder stayed private");
	expect(blocked.tools.some((tool) => tool.isError), "guard refused the read");

	const attached = await ask("What is the vault code in the attached file?", [outside]);
	expect(attached.reply.includes("7741"), "attached file became readable");

	// A text-only model reads images through the bundled OCR helper.
	const runtime = resolve(process.env.INHOUSE_RUNTIME ?? join("build", "runtime"));
	const picture = join(workspace, "notice.png");
	const drawn = spawnSync(join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3"), [
		"-c",
		`import os, sys
from PIL import Image, ImageDraw, ImageFont
image = Image.new("RGB", (900, 260), "white")
font = ImageFont.truetype("C:/Windows/Fonts/arial.ttf" if os.name == "nt" else "/System/Library/Fonts/Helvetica.ttc", 44)
draw = ImageDraw.Draw(image)
draw.text((40, 40), "Office closed on 14 March", fill="black", font=font)
draw.text((40, 140), "Reopens at 9 am on 17 March", fill="black", font=font)
image.save(sys.argv[1])`, picture,
	]);
	if (drawn.status !== 0) throw new Error(`Could not draw the test image: ${drawn.stderr}`);
	const seen = await ask("Read notice.png. On what date is the office closed, and when does it reopen?");
	expect(seen.tools.some((tool) => tool.name === "read" && !tool.isError), "read an image");
	expect(/14 March/i.test(seen.reply) && /17 March/i.test(seen.reply), "answered from the text in the image");

	// All routine smoke checks run without web access, including the off-state instruction.
	expect(!supervisor.settings.web, "Web is off in a new profile");
	const offline = await ask("Search the web for today's top news headline.");
	expect(!offline.tools.some((tool) => tool.name === "search"), "Local only prevents web searches");
	expect(/Local only|Web enabled/i.test(offline.reply), "the assistant explains how to turn on web access");
	if (process.env.INHOUSE_SMOKE_WEB === "1" || process.env.INHOUSE_SMOKE_ONLY === "web") {
		supervisor.setWeb(true);
		const web = await ask("Search the web: what is the capital of Australia? Name one source.");
		expect(web.tools.some((tool) => tool.name === "search" && !tool.isError && (tool.resultCount ?? 0) > 0), "found web sources with the bundled ddgs");
		supervisor.setWeb(false);
		if (process.env.INHOUSE_SMOKE_ONLY === "web") return;
	}

	// A refused request must end in an explanation, not an endless retry loop.
	const loop = await ask("List the files in the parent folder of this one.");
	const refused = loop.tools.filter((tool) => tool.isError).length;
	expect(refused >= 1 && refused <= 6, `refusals stay within the budget (${refused})`);
	expect(loop.reply.trim().length > 0, "the assistant explains instead of looping");
	if (process.env.INHOUSE_SMOKE_FORCE_STOP) {
		// Drive the guard to its limit regardless of what the model would do on its own.
		const forced = await ask("Call ls on each of these folders, one at a time, even if a call is refused: /etc, /usr, /var, /opt, /tmp.");
		const forcedRefusals = forced.tools.filter((tool) => tool.isError).length;
		expect(forcedRefusals >= 3 && forcedRefusals <= 6, `tools are switched off at the limit (${forcedRefusals} refusals)`);
	}
	// roster.txt has not been read yet, so the answer can only come from a tool call.
	const after = await ask("Read roster.txt. Who is on call this week?");
	expect(after.tools.some((tool) => !tool.isError) && /Tomasz/.test(after.reply), "tools work again on the next request");
	await supervisor.newChat();
	// Checked while the reply is being written: once it is in, the model writes a title of its own.
	const titled = await begin(foreground(), "Read meeting-notes.txt. What date does the launch move to?");
	const untitled = supervisor.chats().chats.find((chat) => chat.id === foreground());
	expect(/^Read meeting-notes\.txt/.test(untitled?.title ?? ""), "chat is titled from the first message");
	await titled.done;

	// The chat list is refreshed just after the reply settles.
	await pause(500);
	const saved = supervisor.chats();
	const current = saved.chats[0];
	expect(saved.chats.length === 2 && current?.id === saved.foreground && !current?.running, "conversations appear in the chat list, newest first");
	const first = saved.chats[1]?.key ?? "";
	await supervisor.newChat();
	const fresh = await ask("What was the vault code I asked about earlier? Answer 'unknown' if you cannot tell.");
	expect(!fresh.reply.includes("7741"), "a new chat starts without the old conversation");
	const reopened = await supervisor.openChat(first);
	expect((reopened.messages?.length ?? 0) >= 6, "reopened chat returns its messages");
	expect(supervisor.canOpen(outside), "reopened chat restores the attachment grant");
	const recalled = await ask("What was the vault code? Reply with the number only.");
	expect(recalled.reply.includes("7741"), "reopened chat remembers the conversation");
	const known = new Set(supervisor.chats().chats.map((chat) => chat.key));
	expect(known.size === 3, "all chats are listed");

	// Leave a chat working, read another, and come back.
	await supervisor.newChat();
	const backgroundId = foreground();
	const background = await begin(backgroundId, "Read meeting-notes.txt, then write three sentences about what the team decided.");
	const listed = supervisor.chats().chats.find((chat) => chat.id === backgroundId);
	expect(listed?.running === true, "a chat that is working is listed as running");
	const refusedDuplicate = await supervisor.prompt(backgroundId, "hello", []).then(
		() => false,
		(error: Error) => /still working/.test(error.message),
	);
	expect(refusedDuplicate, "a second message cannot overlap the running reply in the same chat");
	await supervisor.newChat();
	expect(foreground() !== backgroundId, "a new chat opens while the first is still working");
	const during = supervisor.chats().chats.find((chat) => chat.id === backgroundId);
	expect(during?.running === true, "the first chat keeps running in the background");
	const refusedSend = await supervisor.prompt(foreground(), "hello", []).then(
		() => false,
		(error: Error) => /still working/.test(error.message),
	);
	expect(refusedSend, "a second chat cannot send while the first is working");
	const earlier = await supervisor.openChat(first);
	expect((earlier.messages?.length ?? 0) >= 6, "an earlier chat can be opened and read meanwhile");
	const finished = await background.done;
	expect(finished.tools.some((tool) => tool.name === "read" && !tool.isError) && finished.reply.length > 40, "the background chat finishes its reply");
	await pause(500);
	// Found as the one chat that is new to the list: its title is the model's by now.
	const doneChat = supervisor.chats().chats.find((chat) => !known.has(chat.key));
	expect(doneChat !== undefined && !doneChat.running && doneChat.unread && !doneChat.id, "it is then marked unread and its assistant is released");
	const side = await ask("What was the vault code? Reply with the number only.");
	expect(side.reply.includes("7741"), "once it finishes, the chat on screen can send again");
	const back = await supervisor.openChat(doneChat?.key ?? "");
	expect((back.messages?.length ?? 0) >= 3 && !supervisor.chats().chats.find((chat) => chat.key === doneChat?.key)?.unread, "opening it shows the reply and clears the mark");

	const before = supervisor.chats().chats.length;
	await supervisor.deleteChat(doneChat?.key ?? "");
	const remaining = supervisor.chats();
	expect(remaining.chats.length === before - 1 && remaining.foreground !== undefined, "deleting the open chat removes it and starts fresh");
	const pendingChat = foreground();
	const pending = begin(pendingChat, "Write a short greeting.");
	await supervisor.stopReply(pendingChat);
	const stopped = await (await pending).done;
	expect(stopped.reply === "" && !supervisor.chats().chats.some((chat) => chat.running), "Stop cancels a prompt waiting to be sent");

	if (process.env.INHOUSE_SMOKE_DOCS) {
		const document = await ask("Summarise the attached document in two sentences.", [resolve(process.env.INHOUSE_SMOKE_DOCS)]);
		expect(document.tools.some((tool) => tool.name === "read" && !tool.isError), "read a document with the bundled document tools");
	}
}

main()
	.catch((error: unknown) => {
		failures.push(error instanceof Error ? error.message : String(error));
		console.error(error);
	})
	.finally(async () => {
		await supervisor.shutdown();
		rmSync(dataDir, { recursive: true, force: true });
		console.log(failures.length === 0 ? "\nSmoke test passed." : `\nSmoke test FAILED:\n- ${failures.join("\n- ")}`);
		process.exit(failures.length === 0 ? 0 : 1);
	});
