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
import { EventEmitter } from "node:events";
import { Updates } from "../src/core/updates.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateExpression, formatResult } from "../agent/extensions/math.ts";
import { isPrivateAddress, isPrivateHost } from "../agent/extensions/net-address.ts";
import { protectedFromFullAccess } from "../agent/extensions/protect.ts";
import { loadPreferences, savePreferences } from "../src/core/preferences.ts";
import { collectSources, locate, reviewFiles } from "../src/renderer/evidence.ts";
import { draftsReducer } from "../src/renderer/drafts.ts";
import { writeFileAtomic } from "../src/core/files.ts";
import { ANSWER_NOW_PROMPT } from "../src/shared/attachments.ts";
import { ModelLibrary } from "../src/core/library.ts";
import { compatibleModels, downloadWeightFile, partialWeightBytes } from "../src/core/models.ts";
import { History, branch, historyPage } from "../src/core/history.ts";
import { chatTitle, readAttachmentGrants, removeAttachmentGrants, writeAttachmentGrants } from "../src/core/sessions.ts";
import { chatReducer, chatsReducer, initialChat } from "../src/renderer/state.ts";

const temp = mkdtempSync(join(tmpdir(), "inhouse-core-"));
const agent = (event, at = 0) => ({ type: "agent", event, at });
const run = (actions, state = initialChat) => actions.reduce(chatReducer, state);

const tests = {
	async "updates are opt-in, download separately and only install on a confirmed receipt"() {
		let checks = 0;
		let downloads = 0;
		let installs = 0;
		const driver = Object.assign(new EventEmitter(), {
			checkForUpdates: async () => {
				checks++;
				return { isUpdateAvailable: true, updateInfo: { version: "1.0.1" } };
			},
			downloadUpdate: async () => { downloads++; },
			quitAndInstall: () => { installs++; },
		});
		const history = [];
		const update = new Updates("1.0.0", (state) => history.push(state.phase), driver);
		assert.equal(driver.autoDownload, false);
		assert.equal(driver.autoInstallOnAppQuit, false);
		await update.enable(false);
		await update.download();
		update.install();
		assert.deepEqual([checks, downloads, installs], [0, 0, 0]);
		await Promise.all([update.check(), update.check()]);
		assert.equal(update.state.next, "1.0.1");
		assert.deepEqual([checks, downloads], [1, 0]);
		await update.download();
		driver.emit("download-progress", { percent: 57.7 });
		assert.equal(update.state.percent, 58);
		update.install();
		assert.equal(installs, 0);
		driver.emit("update-downloaded", { version: "1.0.1" });
		update.install();
		assert.deepEqual([checks, downloads, installs], [1, 1, 1]);
		assert.deepEqual(history, ["checking", "available", "downloading", "downloading", "ready"]);
	},
	async "automatic updates honor revocation during a check, errors and unavailable builds"() {
		const missing = new Updates("1", () => assert.fail("unsigned build changed update state"));
		await missing.enable(true);
		await missing.check();
		await missing.download();
		missing.install();
		assert.equal(missing.state.phase, "unavailable");
		let downloads = 0;
		const driver = Object.assign(new EventEmitter(), {
			checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: "2" } }),
			downloadUpdate: async () => { downloads++; throw new Error("disconnected"); },
			quitAndInstall: () => assert.fail("installed after a failed download"),
		});
		const update = new Updates("1", () => {}, driver);
		const check = update.enable(true);
		update.enable(false);
		await check;
		assert.equal(downloads, 0);
		assert.equal(update.state.phase, "available");
		await update.enable(true);
		assert.equal(downloads, 1);
		assert.equal(update.state.phase, "error");
		update.install();
		driver.checkForUpdates = async () => ({ isUpdateAvailable: false });
		await update.check();
		assert.equal(update.state.phase, "current");
	},
	"only a matching successful receipt can mark a tool complete"() {
		const call = { role: "assistant", content: [{ type: "toolCall", id: "x", name: "write", arguments: { path: "a.txt" } }] };
		const result = { role: "toolResult", toolCallId: "x", toolName: "write", isError: false, details: { verified: true, path: "/tmp/a.txt" } };
		const loaded = (...messages) => run([{ type: "load", messages: [call, ...messages] }]).items[0];
		assert.equal(loaded().status, "interrupted");
		assert.equal(loaded({ ...result, isError: undefined }).status, "interrupted");
		assert.equal(loaded({ ...result, toolName: "read" }).status, "interrupted");
		assert.equal(loaded({ ...result, toolCallId: "y" }).status, "interrupted");
		assert.equal(loaded({ ...result, isError: true }).status, "error");
		assert.equal(loaded(result).status, "done");
		assert.equal(loaded(result).verified, true);
		assert.equal(loaded({ role: "user", content: "next" }, result).status, "interrupted");
		const start = agent({ type: "tool_execution_start", toolCallId: "t", toolName: "delete", args: { path: "a" } });
		for (const type of ["agent_settled", "desk_stopped"]) {
			assert.equal(run([start, agent({ type })]).items[0].status, "interrupted");
		}
	},
	"file review tracks expected destinations and never promotes a declined or interrupted save"() {
		const save = (path, status = "done") => ({ kind: "tool", name: "write", status, args: { path } });
		const request = 'Read prior.csv. Write out/fees.csv and save "out/daily report.pdf".';
		const first = save("out/fees.csv");
		const report = save("out/daily report.pdf");
		assert.deepEqual(reviewFiles(request, [first, report], "/tmp"), { problems: [], saved: 2, requested: 2 });
		assert.deepEqual(reviewFiles(request, [save("fees.csv"), report], "/tmp").problems, ["No save recorded for out/fees.csv. Saved as fees.csv in the shared folder."]);
		assert.deepEqual(reviewFiles(request, [first, { ...report, status: "interrupted" }], "/tmp").problems, ["Save interrupted for daily report.pdf."]);
		assert.deepEqual(reviewFiles(request, [first, { ...report, status: "error" }, report], "/tmp").problems, []);
		assert.deepEqual(reviewFiles("Write out/terms.json.", [save("archive/terms.json")], "/tmp").problems, [
			"No save recorded for out/terms.json. Saved as archive/terms.json.",
		]);
		assert.equal(reviewFiles("Do not write a.txt. Summarize file.pdf.", [], "/tmp").requested, 0);
		assert.equal(reviewFiles("Save it as out/fees.csv", [save("C:\\Work\\out\\fees.csv")], "C:\\work").saved, 1);
	},
	"citations resolve against recorded passages and ambiguous references stay plain"() {
		const sources = ["a.md", "b.md"].map((name) => ({ name, rows: [{ line: 4, page: 2, text: "Seen" }] }));
		assert.equal(locate(sources, "page 2", "a.md and b.md"), undefined);
		assert.equal(locate(sources, ":4", "compare a.md to b.md").source.name, "b.md");
		assert.equal(locate(sources, ":4", "a.md at 12"), undefined);
		assert.equal(locate(sources, "line 5", "a.md"), undefined);
		assert.equal(locate(sources, "page 2", "a.md").row.text, "Seen");
		assert.equal(locate([sources[0]], ":4", "data.md"), undefined);
		assert.equal(locate([sources[0]], "page 2", "an unread.pdf, "), undefined);
		const copies = collectSources(["old", "new"].map((dir) => ({
			name: "read", status: "done", args: { path: `${dir}/report.pdf` }, excerpt: "1│## Page 2\n2│Amount due",
		})), "/work");
		assert.deepEqual(copies.map((s) => s.label), ["old/report.pdf", "new/report.pdf"]);
		assert.equal(locate(copies, "page 2", "report.pdf, "), undefined);
		assert.equal(locate(copies, "page 2", "new/report.pdf, ").source.path, "/work/new/report.pdf");
		assert.equal(locate(copies, ":2", "old/report.pdf").source.path, "/work/old/report.pdf");
	},
	"drafts, attachments and failed sends stay in their own conversation"() {
		let drafts = draftsReducer({}, { type: "text", key: "a", text: "draft" });
		drafts = draftsReducer(drafts, { type: "add", key: "a", paths: ["one", "one"] });
		drafts = draftsReducer(drafts, { type: "text", key: "b", text: "other" });
		assert.deepEqual(drafts.b, { text: "other", files: [] });
		assert.deepEqual(drafts.a, { text: "draft", files: ["one"] });
		drafts = draftsReducer(drafts, { type: "move", key: "a", to: "session" });
		assert.equal(drafts.a, undefined);
		const draft = drafts.session;
		drafts = draftsReducer(drafts, { type: "clear", key: "session" });
		drafts = draftsReducer(drafts, { type: "restore", key: "session", draft });
		assert.deepEqual(drafts.session, draft);
		assert.deepEqual(draftsReducer(drafts, { type: "restore", key: "b", draft }).b, drafts.b);
	},
	"web choice persists and full access expires without explicit consent"() {
		const file = join(temp, "settings.json");
		const defaults = { web: false, autoUpdates: false, fullAccess: false, rememberFullAccess: false, model: "test", workspace: temp, theme: "system" };
		const load = () => loadPreferences(file, defaults, () => true);
		assert.deepEqual(load(), defaults);
		writeFileSync(file, '{"fullAccess":true}');
		assert.deepEqual(load(), defaults);
		savePreferences(file, { ...defaults, autoUpdates: true, web: true, fullAccess: true });
		assert.deepEqual(load(), { ...defaults, autoUpdates: true, web: true });
		savePreferences(file, { ...defaults, fullAccess: true, rememberFullAccess: true });
		assert.deepEqual(load(), { ...defaults, fullAccess: true, rememberFullAccess: true });
		savePreferences(file, defaults);
		assert.deepEqual(load(), defaults);
	},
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
	async "a reopened chat shows every message, also after pi has tidied it"() {
		const file = join(temp, "chat.jsonl");
		const entries = [
			{ type: "session", cwd: temp },
			{ type: "message", id: "1", parentId: null, message: { role: "user", content: "first question" } },
			{ type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "text", text: "first answer" }], usage: { totalTokens: 9000 } } },
			{ type: "message", id: "3", parentId: "2", message: { role: "user", content: "second question" } },
			{ type: "compaction", id: "4", parentId: "3", firstKeptEntryId: "3", summary: "Asked twice." },
			{ type: "message", id: "5", parentId: "4", message: { role: "assistant", content: [{ type: "text", text: "second answer" }], usage: { totalTokens: 3000 } } },
		];
		const load = async (entries) => {
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			return run([{ type: "load", messages: (await historyPage(file, await branch(file))).messages }]);
		};
		const compacted = await load(entries.slice(0, -1));
		assert.equal(compacted.context, undefined);
		assert.equal(compacted.items[0].text, "first question");
		const later = await load(entries);
		assert.equal(later.context, 3000);
		assert.deepEqual(later.items.map((item) => item.kind), ["user", "assistant", "user", "assistant"]);
	},
	async "history indexes only live branches and pages without losing turn boundaries"() {
		const directory = join(temp, "sessions");
		mkdirSync(directory, { recursive: true });
		const pinFile = join(temp, "pins.json");
		const path = join(directory, "pages.jsonl");
		const rows = [{ type: "session", cwd: temp }];
		let previous = null;
		const push = (id, message) => { rows.push({ type: "message", id, parentId: previous, message }); previous = id; };
		for (let i = 0; i < 51; i++) {
			push(`q${i}`, { role: "user", content: `提問 ${i}` });
			if (i === 3) {
				push("discard", { role: "assistant", content: "discarded reply" });
				previous = "q3";
			}
			const detail = i === 27 ? `${"word ".repeat(20_000)}Ｓｕｍ\t amount\n\tEUR\n42 確認` : "";
			push(`a${i}`, { role: "assistant", content: [{ type: "thinking", thinking: "hidden thought" }, { type: "text", text: `answer ${i}${detail}` }] });
		}
		writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\r\n")}\r\n{broken`);
		writeFileSync(join(directory, "empty.jsonl"), JSON.stringify(rows[0]));
		const history = new History(directory, pinFile);
		await history.initialize();
		assert.equal(history.list().length, 1);
		assert.equal(history.list()[0].title, "提問 0");
		const page = await history.first(path);
		assert.equal(page, await history.first(path, true));
		assert.equal(page.before, "q27");
		assert.equal(page.messages.length, 48);
		const mid = await history.page(path, page.before);
		assert.equal(mid.before, "q3");
		const earlier = await history.page(path, mid.before);
		assert.equal(earlier.before, undefined);
		assert.equal(earlier.messages.length, 6);
		assert.equal(earlier.messages[0].content, "提問 0");
		assert.equal((await history.find("ANSWER 50"))[0].key, path);
		assert.equal((await history.find("提問 4"))[0].key, path);
		assert.deepEqual(await history.find("hidden thought"), []);
		assert.deepEqual(await history.find("discarded"), []);
		const superseded = history.find("word");
		const found = await history.find("sum amount\t EUR  42 確認");
		assert.deepEqual(await superseded, []);
		assert.equal(found.length, 1);
		assert.match(found[0].excerpt, /^….*Sum amount EUR 42 確認$/);
		assert.ok(found[0].excerpt.length < 100);
		await assert.rejects(history.page(path, "stale"), /changed/);
		await assert.rejects(history.page(join(temp, "other.jsonl")), /no longer/);
		history.pin(path, true);
		const restarted = new History(directory, pinFile);
		await restarted.initialize();
		assert.equal(restarted.pinned(path), true);
		restarted.remove(path);
		assert.deepEqual(restarted.list(), []);
		assert.equal(restarted.pinned(path), false);
		const latest = run([{ type: "load", ...page }]);
		const prepended = run([{ type: "prepend", ...mid, expected: page.before }], latest);
		assert.equal(prepended.items.length, 96);
		assert.equal(run([{ type: "prepend", ...mid, expected: page.before }], prepended).items.length, 96);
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
	async "model library verifies same-size corruption, repairs, measures speed and removes only owned files"() {
		const data = join(temp, "model-test");
		const folder = join(data, "models");
		mkdirSync(folder, { recursive: true });
		const file = (name, text) => ({ file: name, size: text.length, repo: "local/test", revision: "main", sha256: createHash("sha256").update(text).digest("hex") });
		const model = { id: "demo", name: "Demo", weights: file("demo.gguf", "good"), mmproj: file("image.gguf", "project"),
			input: ["text", "image"], trait: "Smart", minRamGb: 8, contextWindow: 4096 };
		assert.equal(compatibleModels(16 * 1024 ** 3).some((item) => item.id === "ling-3.0-tiny-q3"), true);
		const library = new ModelLibrary(data, [model]);
		const first = join(folder, model.weights.file);
		const second = join(folder, model.mmproj.file);
		const signal = new AbortController().signal;
		const stages = [];
		const progress = (task) => stages.push(task.phase);
		writeFileSync(first, "fake");
		writeFileSync(second, "project");
		writeFileSync(`${first}.part`, "g");
		assert.equal((await library.storage()).localBytes, 12);
		assert.equal(library.describe(model).vision, true);
		assert.deepEqual(await library.verify(model, signal, progress), [model.weights]);
		assert.equal(library.describe(model).damaged, true);
		assert.equal((await library.required(model)).phase, "needs-model");
		const original = globalThis.fetch;
		try {
			let count = 0;
			globalThis.fetch = async (url) => {
				assert.match(url, /demo\.gguf/);
				count++;
				return new Response(count === 1 ? "fail" : "good");
			};
			await assert.rejects(library.install(model, signal, progress, true), /damaged/);
			assert.equal(readFileSync(first, "utf8"), "fake");
			assert.equal(await library.install(model, signal, progress, true), true);
			assert.deepEqual(await library.verify(model, signal, progress), []);
			assert.equal(count, 2);
			assert.equal(library.describe(model).damaged, false);
			assert.equal(library.describe(model).installed, true);
			assert.ok(stages.includes("verifying") && stages.includes("downloading"));
			assert.equal(await library.required(model), undefined);
			await assert.rejects(library.verify(model, AbortSignal.abort(), progress), /abort/i);
			library.recordSpeed(model.id, 3, 200);
			assert.equal(library.describe(model).tokensPerSecond, undefined);
			library.recordSpeed(model.id, 51, 1000);
			assert.equal(new ModelLibrary(data, [model]).describe(model).tokensPerSecond, 50);
			const removed = [];
			await library.remove(model, async (path) => { removed.push(path); rmSync(path); });
			assert.deepEqual(removed, [first, second]);
			assert.equal((await library.storage()).localBytes, 0);
			assert.equal((await library.required(model)).remainingBytes, 11);
		} finally { globalThis.fetch = original; }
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
		console.log(`FAIL ${name}\n     ${error.stack ?? error.message}`);
	}
}
rmSync(temp, { recursive: true, force: true });
console.log(failed === 0 ? "\nCore tests passed." : `\n${failed} core test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
