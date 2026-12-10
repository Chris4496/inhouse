#!/usr/bin/env node
/**
 * Checks of the app's own logic that needs no model and no runtime: how the
 * window builds a conversation from pi's events, how a saved chat is read
 * back, and which web addresses count as local. Node runs the TypeScript
 * sources directly.
 *
 *   npm run test:core
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateExpression, formatResult } from "../agent/extensions/math.ts";
import { isPrivateAddress, isPrivateHost } from "../agent/extensions/net-address.ts";
import { protectedFromFullAccess } from "../agent/extensions/protect.ts";
import { writeFileAtomic } from "../src/core/files.ts";
import { ANSWER_NOW_PROMPT } from "../src/shared/attachments.ts";
import { downloadWeightFile, partialWeightBytes } from "../src/core/models.ts";
import { chatTitle, readAttachmentGrants, readMessages, removeAttachmentGrants, writeAttachmentGrants } from "../src/core/sessions.ts";
import { chatReducer, chatsReducer, initialChat } from "../src/renderer/state.ts";

const temp = mkdtempSync(join(tmpdir(), "inhouse-core-"));
const agent = (event, at = 0) => ({ type: "agent", event, at });
const run = (actions, state = initialChat) => actions.reduce(chatReducer, state);

const tests = {
	"Answer now keeps the same reply open and hides the interrupted attempt's stop notice"() {
		const state = run([
			{ type: "user", text: "What did we find?", files: [], at: 1 },
			agent({ type: "message_start", message: { role: "assistant" } }),
			agent({ type: "desk_answer_now" }),
			agent({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } }),
			agent({ type: "message_end", message: { role: "user", content: ANSWER_NOW_PROMPT, timestamp: 5 } }),
			agent({ type: "message_start", message: { role: "assistant" } }),
			agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "The answer." } }),
		]);
		assert.equal(state.busy, true);
		assert.equal(state.answeringNow, true);
		assert.equal(state.items.filter((item) => item.kind === "user").length, 1);
		assert.equal(state.items[0].time, 1);
		assert.equal(state.items.filter((item) => item.kind === "notice").length, 0);
		assert.equal(state.items.at(-1).text, "The answer.");
		const done = run([agent({ type: "agent_settled" })], state);
		assert.equal(done.busy, false);
		assert.equal(done.answeringNow, undefined);
	},
	"a streamed reply builds up from its pieces alone"() {
		const state = run([
			{ type: "user", text: "Hi", files: [], at: 1 },
			agent({ type: "agent_start" }),
			agent({ type: "message_start", message: { role: "assistant" } }),
			// What the app passes on: the new piece, without the reply so far.
			agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello" } }),
			agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " there" } }),
			agent({ type: "message_end", message: { role: "assistant", stopReason: "stop", timestamp: 5 } }),
			agent({ type: "agent_settled" }),
		]);
		const reply = state.items.find((item) => item.kind === "assistant");
		assert.equal(reply.text, "Hello there");
		assert.equal(reply.done, true);
		assert.equal(state.busy, false);
	},
	"reasoning is timed and kept apart from the reply"() {
		const state = run([
			agent({ type: "message_start", message: { role: "assistant" } }),
			agent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Let me see" } }, 100),
			agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Done." } }, 1600),
		]);
		const reply = state.items.at(-1);
		assert.deepEqual([reply.thought, reply.text, reply.thinking, reply.thoughtMs], ["Let me see", "Done.", false, 1500]);
	},
	"a failed tool shows its reason"() {
		const state = run([
			agent({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.txt" } }),
			agent({ type: "tool_execution_end", toolCallId: "t1", isError: true, result: { content: [{ type: "text", text: "Not found" }] } }),
		]);
		assert.deepEqual(state.items.map((item) => [item.kind, item.status, item.note]), [["tool", "error", "Not found"]]);
	},
	"a question from the assistant opens a dialog, and the answer closes it"() {
		const asked = run([agent({ type: "extension_ui_request", id: "q1", method: "confirm", title: "Replace?", message: "Sure?" })]);
		assert.equal(asked.dialog?.method, "confirm");
		assert.equal(chatReducer(asked, { type: "dialog-answered" }).dialog, undefined);
	},
	"an assistant that dies mid-reply leaves a notice and frees the chat"() {
		const state = run([agent({ type: "agent_start" }), agent({ type: "desk_stopped" })]);
		assert.equal(state.busy, false);
		assert.equal(state.items.at(-1).tone, "error");
	},
	"chats that are gone are dropped from memory"() {
		let chats = chatsReducer({}, { type: "chat", chatId: "chat-1", action: { type: "user", text: "a", files: [], at: 1 } });
		chats = chatsReducer(chats, { type: "chat", chatId: "chat-2", action: { type: "user", text: "b", files: [], at: 1 } });
		assert.deepEqual(Object.keys(chatsReducer(chats, { type: "keep", ids: ["chat-2"] })), ["chat-2"]);
	},
	"the chat's size follows each reply and is unknown after a tidy-up"() {
		const reply = (usage, stopReason = "stop") => agent({ type: "message_end", message: { role: "assistant", stopReason, usage } });
		let state = run([reply({ input: 80, output: 4, totalTokens: 84 })]);
		assert.equal(state.context, 84);
		state = run([reply({ input: 0, output: 0, totalTokens: 0 }, "aborted")], state);
		assert.equal(state.context, 84);
		state = run([agent({ type: "compaction_end", result: { summary: "…" } })], state);
		assert.equal(state.context, undefined);

		const loaded = (messages) => run([{ type: "load", messages }]).context;
		const answer = (timestamp, totalTokens) => ({ role: "assistant", timestamp, stopReason: "stop", content: [], usage: { totalTokens } });
		assert.equal(loaded([{ role: "user", content: "hi", timestamp: 1 }, answer(2, 900)]), 900);
		// The kept reply predates the summary, so its count is of the longer conversation.
		assert.equal(loaded([{ role: "compactionSummary", summary: "…", timestamp: 5 }, answer(2, 9000)]), undefined);
		assert.equal(loaded([{ role: "compactionSummary", summary: "…", timestamp: 5 }, answer(2, 9000), answer(6, 3000)]), 3000);
	},
	"a reopened chat shows every message, also after pi has tidied it"() {
		const file = join(temp, "chat.jsonl");
		const entries = [
			{ type: "session", cwd: temp },
			{ type: "message", id: "1", parentId: null, message: { role: "user", content: "first question" } },
			{ type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "text", text: "first answer" }], usage: { totalTokens: 9000 } } },
			{ type: "message", id: "3", parentId: "2", message: { role: "user", content: "second question" } },
			{ type: "compaction", id: "4", parentId: "3", firstKeptEntryId: "3", summary: "Asked twice." },
			{ type: "message", id: "5", parentId: "4", message: { role: "assistant", content: [{ type: "text", text: "second answer" }], usage: { totalTokens: 3000 } } },
		];
		const load = (entries) => {
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			return run([{ type: "load", messages: readMessages(file) }]);
		};
		const compacted = load(entries.slice(0, -1));
		assert.equal(compacted.context, undefined);
		assert.equal(compacted.items[0].text, "first question");
		const later = load(entries);
		assert.equal(later.context, 3000);
		assert.deepEqual(later.items.map((item) => item.kind), ["user", "assistant", "user", "assistant"]);
	},
	"attachment grants are stored separately for each chat"() {
		const file = join(temp, "chat.jsonl");
		const attached = new Set([join(temp, "document.txt")]);
		assert.deepEqual(readAttachmentGrants(file), new Set());
		writeAttachmentGrants(file, attached);
		assert.deepEqual(readAttachmentGrants(file), attached);
		assert.deepEqual(readAttachmentGrants(join(temp, "other-chat.jsonl")), new Set());
		removeAttachmentGrants(file);
		assert.deepEqual(readAttachmentGrants(file), new Set());
	},
	async "model downloads resume after a short response and validate the range"() {
		const file = { file: "model.gguf", size: 6, sha256: createHash("sha256").update("abcdef").digest("hex") };
		const partial = join(temp, `${file.file}.part`);
		const originalFetch = globalThis.fetch;
		const download = () => downloadWeightFile(file, temp, new AbortController().signal, () => {}, () => {});
		try {
			globalThis.fetch = async () => new Response("abc");
			await assert.rejects(download(), /ended before the model was complete/);
			assert.equal(readFileSync(partial, "utf8"), "abc");
			assert.equal(partialWeightBytes(file, temp), 3);
			globalThis.fetch = async () => new Response("abcdef", { status: 206, headers: { "Content-Range": "bytes 0-5/6" } });
			await assert.rejects(download(), /unexpected byte range/);
			assert.equal(readFileSync(partial, "utf8"), "abc");
			globalThis.fetch = async (_url, options) => {
				assert.equal(options.headers.Range, "bytes=3-");
				return new Response("def", { status: 206, headers: { "Content-Range": "bytes 3-5/6" } });
			};
			assert.equal(readFileSync(await download(), "utf8"), "abcdef");
		} finally {
			globalThis.fetch = originalFetch;
		}
	},
	"local addresses and names"() {
		for (const address of ["127.0.0.1", "10.1.2.3", "100.100.100.100", "172.20.0.1", "192.168.0.10", "169.254.1.1", "::1", "fd12::1", "fe80::1", "::ffff:7f00:1"]) {
			assert.equal(isPrivateAddress(address), true, address);
		}
		for (const address of ["8.8.8.8", "172.66.147.243", "104.20.23.154", "2606:4700::6810:84e5"]) {
			assert.equal(isPrivateAddress(address), false, address);
		}
		for (const host of ["localhost", "app.localhost", "printer.local", "nas.lan", "box.home.arpa", "[::1]"]) assert.equal(isPrivateHost(host), true, host);
		assert.equal(isPrivateHost("example.com"), false);
	},
	"math evaluator handles arithmetic, aggregations, and errors"() {
		assert.equal(formatResult(evaluateExpression("3 * 37.5")), "112.5");
		assert.equal(formatResult(evaluateExpression("0.1 + 0.2")), "0.3");
		assert.equal(formatResult(evaluateExpression("sum(1284.50, 9730, 412.75)")), "11427.25");
		assert.equal(formatResult(evaluateExpression("round(avg(10, 20, 35), 2)")), "21.67");
		assert.equal(formatResult(evaluateExpression("2 ^ 3 ^ 2")), "512");
		assert.equal(formatResult(evaluateExpression("min(5, -2, 8) + max(1, 4)")), "2");
		assert.throws(() => evaluateExpression("1 / 0"), /Division by zero/);
		assert.throws(() => evaluateExpression("process.exit(1)"), /Unknown identifier|Unexpected/);
	},
	"chatTitle handles both Unix and Windows file paths"() {
		assert.equal(chatTitle("", ["/Users/chris/Documents/report.pdf"]), "report.pdf");
		assert.equal(chatTitle("", ["C:\\Users\\chris\\Documents\\budget.xlsx"]), "budget.xlsx");
		assert.equal(chatTitle("  First line\nSecond line", []), "First line");
	},
	"full access protection allows cloud drives and external volumes while blocking secrets"() {
		const home = homedir();
		const externalPath = process.platform === "win32" ? "D:\\Drive\\report.md" : "/Volumes/Drive/report.md";
		assert.equal(protectedFromFullAccess(join(home, "Library", "Mobile Documents", "notes.md"), true), undefined);
		assert.equal(protectedFromFullAccess(join(home, "Library", "CloudStorage", "Dropbox", "a.txt"), true), undefined);
		assert.equal(protectedFromFullAccess(externalPath, true), undefined);
		assert.ok(protectedFromFullAccess(join(home, "Library", "Keychains", "login.keychain"), true));
		assert.ok(protectedFromFullAccess(join(home, ".ssh", "id_ed25519"), true));
		assert.ok(protectedFromFullAccess(join(home, "Documents", ".env"), true));
		assert.ok(protectedFromFullAccess(join(home, "Applications", "Tool.app", "Contents", "Info.plist"), true));
	},
	"writeFileAtomic writes and replaces cleanly"() {
		const dir = join(temp, "atomic");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "state.json");
		writeFileAtomic(target, '{"v":1}');
		assert.equal(readFileSync(target, "utf8"), '{"v":1}');
		writeFileAtomic(target, '{"v":2}');
		assert.equal(readFileSync(target, "utf8"), '{"v":2}');
	},
	async "model downloads auto-retry transient network failures"() {
		const file = { file: "retry-model.gguf", size: 6, sha256: createHash("sha256").update("abcdef").digest("hex") };
		const originalFetch = globalThis.fetch;
		let attempts = 0;
		try {
			globalThis.fetch = async () => {
				attempts++;
				if (attempts === 1) throw new TypeError("fetch failed");
				return new Response("abcdef", { status: 200 });
			};
			const saved = await downloadWeightFile(file, temp, new AbortController().signal, () => {}, () => {});
			assert.equal(attempts, 2);
			assert.equal(readFileSync(saved, "utf8"), "abcdef");
		} finally {
			globalThis.fetch = originalFetch;
		}
	},
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
	try {
		await test();
		console.log(`PASS ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${name}\n     ${error.message.split("\n")[0]}`);
	}
}
rmSync(temp, { recursive: true, force: true });
console.log(failed === 0 ? "\nCore tests passed." : `\n${failed} core test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
