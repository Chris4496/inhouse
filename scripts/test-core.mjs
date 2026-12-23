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
import { extractionNote } from "../agent/extensions/documents/records.ts";
import { isPrivateAddress, isPrivateHost } from "../agent/extensions/net-address.ts";
import { endPrompt } from "../agent/extensions/prompt-end.ts";
import { protectedFromFullAccess } from "../agent/extensions/protect.ts";
import { TOOL_CATALOG, toolDescription, toolsFor } from "../agent/extensions/tool-catalog.ts";
import { loadPreferences, savePreferences } from "../src/core/preferences.ts";
import { activitySummary, collectSources, excerptLabel, fieldReference, inReference, laterFileChanges, locate, readReference, referenceText, reviewFiles, savedFiles } from "../src/renderer/evidence.ts";
import { pageAddress, searchHits, webAddress } from "../src/renderer/web-sources.ts";
import { draftsReducer } from "../src/renderer/drafts.ts";
import { writeFileAtomic } from "../src/core/files.ts";
import { ANSWER_NOW_PROMPT } from "../src/shared/attachments.ts";
import { ModelLibrary } from "../src/core/library.ts";
import { compatibleModels, downloadWeightFile, partialWeightBytes } from "../src/core/models.ts";
import { History, branch, historyPage } from "../src/core/history.ts";
import { chatTitle, readAttachmentGrants, removeAttachmentGrants, writeAttachmentGrants } from "../src/core/sessions.ts";
import { chatReducer, chatsReducer, initialChat, itemsFromMessages } from "../src/renderer/state.ts";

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
		assert.equal(loaded({ ...result, details: { bytes: 0 } }).bytes, 0);
		assert.equal(loaded({ ...result, details: { bytes: -1 } }).bytes, undefined);
		assert.equal(loaded({ role: "user", content: "next" }, result).status, "interrupted");
		const start = agent({ type: "tool_execution_start", toolCallId: "t", toolName: "delete", args: { path: "a" } });
		for (const type of ["agent_settled", "desk_stopped"]) {
			assert.equal(run([start, agent({ type })]).items[0].status, "interrupted");
		}
	},
	"stopped tools and replies stay distinct from genuine errors, live and after reopening"() {
		const start = { type: "tool_execution_start", toolName: "write", toolCallId: "x", args: { path: "report.pdf" } };
		const call = { role: "assistant", content: [{ type: "toolCall", id: "x", name: start.toolName, arguments: start.args }] };
		for (const [errorMessage, stopped] of [
			["AbortError: This operation was aborted", true],
			["The operation was aborted.", true],
			["The operation was aborted because the disk is full", false],
			["Could not open the model", false],
		]) {
			const result = { role: "toolResult", toolCallId: "x", toolName: "write", isError: true, content: errorMessage };
			const message = { role: "assistant", content: [], stopReason: "error", errorMessage };
			const live = run([agent(start), agent({ ...result, type: "tool_execution_end", result }), agent({ type: "message_end", message })]);
			const replay = run([{ type: "load", messages: [call, result, message] }]);
			for (const { items } of [live, replay]) {
				assert.equal(items[0].status, stopped ? "interrupted" : "error");
				assert.equal(items.some((item) => item.kind === "notice" && item.tone === "error"), !stopped);
				assert.deepEqual(savedFiles(items, "/tmp"), []);
			}
		}
	},
	"file review only reports recorded file operations and clears failures after a successful retry"() {
		const save = (path, status = "done") => ({ kind: "tool", name: "write", status, args: { path } });
		const first = save("out/fees.csv");
		const report = save("out/daily report.pdf");
		assert.deepEqual(reviewFiles([], "/tmp"), { problems: [], declined: 0 });
		assert.deepEqual(reviewFiles([first, report], "/tmp"), { problems: [], declined: 0 });
		assert.deepEqual(reviewFiles([first, { ...report, status: "interrupted" }], "/tmp").problems, ["Save interrupted for daily report.pdf."]);
		assert.deepEqual(reviewFiles([first, { ...report, status: "error" }, report], "/tmp").problems, []);
		assert.deepEqual(reviewFiles([first, { ...report, name: "delete", status: "error" }], "/tmp").problems, ["Deletion could not be confirmed for daily report.pdf."]);
	},
	"file results use the last receipt and account for moved folders without matching siblings"() {
		const write = (path) => ({ name: "write", args: { path }, status: "done" });
		const one = write("out/first.csv");
		const two = write("outgoing/second.csv");
		const trash = { name: "delete", args: { path: "out/" }, status: "done" };
		const tools = [one, two, trash];
		assert.deepEqual(savedFiles(tools, "/tmp"), [{ item: two, path: "/tmp/outgoing/second.csv" }]);
		assert.equal(savedFiles([...tools, one], "/tmp").length, 2);
		assert.deepEqual(savedFiles([one, { ...one, status: "interrupted" }], "/tmp"), []);
		const newer = write("C:\\Work\\OUT\\FIRST.csv");
		assert.deepEqual(savedFiles([one, newer], "C:\\work"), [{ item: newer, path: newer.args.path }]);
		const declined = { ...newer, status: "error", note: "The user chose not to replace the existing file." };
		assert.equal(laterFileChanges([one, declined], "C:\\work").size, 0);
		assert.deepEqual(savedFiles([one, declined], "C:\\work"), [{ item: one, path: "C:\\work\\out/first.csv" }]);
		assert.equal(reviewFiles([one, declined], "C:\\work").declined, 1);
		assert.equal(activitySummary([two, trash], "/tmp", "Recycle Bin").summary, "Saved 1 file · Moved 1 item to Recycle Bin");
		assert.equal(laterFileChanges([one, newer], "C:\\work").get(one), newer);
		const moved = laterFileChanges([one, two, trash], "/tmp");
		assert.equal(moved.get(one), trash);
		assert.equal(moved.has(two), false);
		const stopped = { ...one, status: "interrupted" };
		assert.equal(laterFileChanges([one, stopped], "/tmp").get(one), stopped);
		assert.deepEqual(reviewFiles([declined], "C:\\work"),
			{ declined: 1, problems: ["Save declined for FIRST.csv."] });
		assert.equal(activitySummary([declined], "/tmp").issues, 0);
		assert.equal(activitySummary([{ ...declined, note: "Save failed. The user chose not to…" }], "/tmp").issues, 1);
	},
	"source cards reconcile older pagination, keep real extraction issues and support both file spellings"() {
		const legacy = (range, note, page, line) => ({
			name: "read", status: "done", args: { path: "notes.pdf" },
			excerpt: `${line}│## Page ${page}`, warning: `PDF pages ${range} ${note}`,
		});
		const first = legacy("1-25 of 40. Continue with page=26.", "Excerpt only · lines 1–75 of 100.", 1, 1);
		const second = legacy("1-25 of 40. Continue with page=26.", "Excerpt only · lines 70–100 of 100.", 19, 70);
		const last = legacy("26-40 of 40.", "", 26, 1);
		const source = (...steps) => collectSources(steps, "/tmp")[0];
		const complete = source(second, first, last);
		assert.equal(complete.partial, false);
		assert.deepEqual(complete.warnings, []);
		assert.equal(source(first, last).partial, true);
		assert.equal(source(second, first).partial, true);
		assert.equal(readReference(complete, first).source.partial, true);
		const issue = "Page 7 could not be fully extracted. Check the original.";
		const damaged = { ...first, warning: `${first.warning} ${issue}` };
		assert.deepEqual(source(damaged, damaged, second, last).warnings, [issue]);
		const recent = { ...first, args: { file: "notes.pdf" }, excerpt: "1│## Page 1\n\n[Showing lines 1-1 of 1.]", warning: undefined };
		assert.equal(source(first, recent).partial, false);
		assert.equal(collectSources([recent, first], "/tmp").length, 1);
		assert.equal(source({ ...recent, warning: "More spreadsheet rows available. Continue with page=2." }).partial, true);
	},
	"source cards reassemble long lines and distinguish complete files from search excerpts"() {
		const read = (excerpt) => ({ name: "read", status: "done", args: { file: "wide.txt" }, excerpt, warning: extractionNote(excerpt) });
		const first = read("1│a🌍\n\n[Showing lines 1-1 of 1. Line 1, part 1 continues. Repeat this read for more.]");
		const last = read("1│鍵b\n\n[Showing lines 1-1 of 1. Line 1, part 2 ends. End of results.]");
		const source = (...steps) => collectSources(steps, "/tmp")[0];
		assert.equal(source(first).partial, true);
		assert.equal(source(last).partial, true);
		const complete = source(first, last);
		assert.equal(complete.partial, false);
		assert.deepEqual(complete.warnings, []);
		assert.deepEqual(complete.rows.map((row) => row.text), ["a🌍鍵b"]);
		assert.equal(readReference(complete, first).source.rows[0].text, "a🌍");
		const query = read("2│two\n\n[Excerpts only: Matching lines 1-1 of 1.]");
		const opening = read("1│one\n\n[Showing lines 1-1 of 2. Repeat this read for more.]");
		const ending = read("2│two\n\n[Showing lines 2-2 of 2. End of results.]");
		assert.equal(source(query, opening).partial, true);
		assert.equal(source(query, opening, ending).partial, false);
	},
	"overlapping reads keep distinct activity links, page ranges and exact workbook cells"() {
		const read = (path, excerpt) => ({ name: "read", status: "done", args: { path }, excerpt });
		const first = read("scan.pdf", "1│## Page 1 (OCR)\n2│Fee: 100\n3│Notice: 21");
		const later = read("C:\\Work\\SCAN.pdf", "Heading (line 1): Page 1 (OCR)\n3│Notice: 21\n4│## Page 2\n5│End");
		const book = read("costs.xlsx", "1│## Sheet: First\n2│A1: 8 | B1: 9\n3│## Sheet: Second\n4│B1: 12");
		const tools = [first, later, book];
		const sources = collectSources(tools, "C:\\work");
		assert.deepEqual(activitySummary(tools, "C:\\work"), { summary: "Read 2 files", issues: 0, declined: 0, completed: 3 });
		const [scan, costs] = sources;
		assert.equal(scan.rows.length, 5);
		assert.ok(scan.rows[0].ocr);
		assert.equal(readReference(scan, later).row.line, 3);
		assert.deepEqual(readReference(scan, later).source.rows.map((row) => row.line), [3, 4, 5]);
		assert.equal(referenceText(readReference(scan, later)), "Notice: 21", "Earlier reads on the same page must not bleed into a step");
		const included = (label) => scan.rows.filter((row) => inReference(locate(sources, label, "scan.pdf"), row)).map((row) => row.line);
		assert.deepEqual(included("page 1–2"), [1, 2, 3, 4, 5]);
		assert.deepEqual(included("lines 2–3"), [2, 3]);
		assert.deepEqual(included("#L2-L3"), [2, 3]);
		assert.deepEqual(included(":2-3"), [2, 3]);
		assert.deepEqual(included("line 2"), [2]);
		assert.equal(locate(sources, "pages 1–3", "scan.pdf"), undefined);
		assert.equal(locate(sources, "lines 3–1", "scan.pdf"), undefined);
		assert.equal(locate(sources, "lines 2–999999999", "scan.pdf"), undefined);
		assert.equal(locate(collectSources([read("log.txt", "1│One\n3│Three")], "/tmp"), "lines 1–3", "log.txt"), undefined);
		const field = { key: "B1", value: "12", line: 4, sheet: "Second" };
		assert.deepEqual(fieldReference(costs, field), locate(sources, "Second!$B$1", "costs.xlsx"));
		assert.equal(fieldReference(costs, { ...field, sheet: "First" }), undefined);
		assert.equal(fieldReference(costs, { ...field, value: "13" }), undefined);
		assert.equal(fieldReference(costs, { ...field, value: "1" }), undefined);
		const changed = read("costs.xlsx", "3│## Sheet: Second\n4│B1: 99");
		assert.equal(locate(collectSources([book, changed], "/tmp"), "Second!B1", "costs.xlsx"), undefined,
			"A changed cell has two recorded values and cannot identify a unique citation");
		const revised = read("scan.pdf", "1│## Page 1 (OCR)\n2│Fee: 125\n3│Notice: 21");
		const conflicting = collectSources([first, revised], "/tmp");
		assert.ok(referenceText(readReference(conflicting[0], first)).includes("Fee: 100"));
		assert.ok(!referenceText(readReference(conflicting[0], first)).includes("Fee: 125"));
		assert.match(conflicting[0].warnings[0], /changed between reads/);
		assert.equal(locate(conflicting, "page 1", "scan.pdf"), undefined);
		assert.equal(locate(conflicting, "lines 1–3", "scan.pdf"), undefined);
		assert.equal(locate(conflicting, "line 3", "scan.pdf").row.text, "Notice: 21");
	},
	"source cards label actual locations and copy gaps, line ranges, and cells accurately"() {
		const read = (path, excerpt) => ({ name: "read", status: "done", args: { path }, excerpt });
		const sources = collectSources([
			read("log.txt", "2│second\n3│third\n8│eighth"),
			read("fees.pdf", "1│## Page 3\n2│Fee\n3│## Page 5 (OCR)\n4│Notice"),
			read("totals.xlsx", "1│## Sheet: First\n2│A1: East | West | B1: 125\n3│## Sheet: Second\n4│C1: 80"),
		], "/work");
		assert.deepEqual(sources.map(excerptLabel), ["3 lines", "2 pages", "2 sheets"]);
		const overview = { source: sources[0], row: sources[0].rows[0], overview: true };
		assert.equal(referenceText(overview), "second\nthird\n…\neighth");
		assert.ok(!sources[0].rows.some((row) => inReference(overview, row)));
		assert.equal(referenceText(locate(sources, "lines 2–3", "log.txt")), "second\nthird");
		assert.equal(referenceText(locate(sources, "page 5", "fees.pdf")), "Page 5 (OCR)\nNotice");
		assert.equal(referenceText(locate(sources, "First!A1", "totals.xlsx")), "East | West");
		assert.equal(referenceText(locate(sources, "Second!C1", "totals.xlsx")), "80");
	},
	"web sources come from successful page reads and preserve the recorded destination"() {
		const landing = "https://example.test/new";
		const request = "https://example.test/old";
		const excerpt = `Source: ${landing}\n\n1│Heading\n2│Price: 125`;
		assert.equal(pageAddress(request, excerpt), landing);
		assert.equal(pageAddress("local.txt", excerpt), undefined);
		assert.equal(pageAddress(request, `1│Source: ${landing}`), request);
		assert.equal(pageAddress(request, "Source: javascript:bad()\n\n1│text"), request);
		for (const url of ["file:///tmp/hidden", "javascript:bad()", "https://user@example.test", "https://a b", "https://", null]) {
			assert.equal(webAddress(url), undefined);
		}
		const hit = { url: request, title: "Status" };
		const hits = searchHits([hit, hit, { url: "data:text/html,skip" }, null]);
		assert.deepEqual(hits, [{ ...hit, host: "example.test" }]);
		const query = { name: "search", args: {}, status: "done", hits };
		const read = { name: "read", args: { path: request }, status: "done", resolvedPath: landing, excerpt };
		const paths = collectSources([query, read, { ...read, status: "error" },
			{ ...read, resolvedPath: "https://example.test/New" }, { ...read, resolvedPath: "https://user@example.test" }], "C:\\Users");
		assert.deepEqual(paths.map((s) => s.url), [landing, "https://example.test/New"]);
		assert.equal(collectSources([query], "/tmp").length, 0);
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
		assert.equal(locate(copies, ":2", "old/report.pdf:2 and new/report.pdf").source.path, "/work/new/report.pdf");
		assert.equal(locate([copies[0]], ":2", "other/report.pdf"), undefined);
		assert.equal(locate([copies[0]], "page 2", "missing/report.pdf, "), undefined);
		assert.equal(locate([copies[0]], ":2", "/elsewhere/old/report.pdf"), undefined);
		assert.equal(locate([copies[0]], ":2", "./old/report.pdf").source.path, "/work/old/report.pdf");
		assert.equal(locate([copies[0]], ":2", "/work/old/report.pdf").source.path, "/work/old/report.pdf");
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
	"unparsed final tool requests explain an empty reply without claiming an action"() {
		const text = "<tool_call>write<arg_key>path</arg_key>private-name</tool_call>";
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] };
		const live = run([
			agent({ type: "message_start", message: { role: "assistant" } }),
			agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } }),
			agent({ type: "message_end", message }),
		]);
		for (const items of [live.items, itemsFromMessages([message])]) {
			assert.equal(items.at(-1).kind, "notice");
			assert.equal(items.at(-1).tone, "error");
			assert.match(items.at(-1).text, /tool request/);
			assert.doesNotMatch(items.at(-1).text, /private-name/);
			assert.ok(!items.some((item) => item.kind === "tool"));
		}
		for (const other of [{ ...message, stopReason: "length" }, { ...message, stopReason: "aborted" },
			{ ...message, content: [...message.content, { type: "text", text: "There is a readable reply." }] },
			{ ...message, content: [...message.content, { type: "toolCall", id: "actual", name: "read" }] }]) {
			assert.ok(!itemsFromMessages([other]).some((item) => item.kind === "notice"));
		}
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
	async "history treats the internal no-workspace folder as null while preserving real folders"() {
		const sessionDir = join(temp, "sessions-folderless");
		const noWorkspaceDir = join(temp, "no-workspace");
		const projectDir = join(temp, "project");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(noWorkspaceDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		const writeSession = (name, cwd, text) => {
			const entries = [
				{ type: "session", cwd },
				{ type: "message", id: "1", parentId: null, message: { role: "user", content: text } },
			];
			writeFileSync(join(sessionDir, name), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		};
		writeSession("folderless.jsonl", noWorkspaceDir, "Hello without a folder");
		writeSession("empty-cwd.jsonl", "", "Empty cwd session");
		writeSession("with-folder.jsonl", projectDir, "Hello with a folder");

		const history = new History(sessionDir, join(temp, "folderless-pins.json"), noWorkspaceDir);
		await history.initialize();
		const byTitle = new Map(history.list().map((chat) => [chat.title, chat.cwd]));
		assert.equal(byTitle.get("Hello without a folder"), null);
		assert.equal(byTitle.get("Empty cwd session"), null);
		assert.equal(byTitle.get("Hello with a folder"), projectDir);

		const prefsFile = join(temp, "folderless-settings.json");
		const defaults = { workspace: projectDir, web: false, autoUpdates: false, fullAccess: false, rememberFullAccess: false, model: "test", theme: "system" };
		savePreferences(prefsFile, { ...defaults, workspace: null });
		assert.equal(loadPreferences(prefsFile, defaults, () => true).workspace, null);
	},
	"endPrompt omits the working directory when no folder is open"() {
		const raw = "You are Inhouse.\n\n<cwd>\n/tmp/no-workspace\n</cwd>\n";
		assert.equal(endPrompt(raw, null, "2026-10-22"), "You are Inhouse.\n\nCurrent date: 2026-10-22");
		assert.equal(
			endPrompt(raw, "/tmp/work", "2026-10-22"),
			"You are Inhouse.\n\nCurrent date: 2026-10-22\nCurrent working directory: /tmp/no-workspace",
		);
	},
	"tool catalog limits file tools when no folder is open"() {
		const names = (access) => toolsFor(access).map((tool) => tool.name);
		assert.deepEqual(names({ roots: [], files: [], web: true, full: false }), ["read", "search", "calculate", "ask"]);
		assert.deepEqual(names({ roots: [], files: ["/a.pdf"], web: false, full: false }), ["read", "calculate", "ask"]);
		assert.deepEqual(names({ roots: [], files: [], web: false, full: false }), ["calculate", "ask"]);
		assert.deepEqual(names({ roots: [], files: [], web: true, full: true }), TOOL_CATALOG.map((tool) => tool.name));
		assert.deepEqual(names({ roots: ["/work"], files: [], web: true, full: false }), TOOL_CATALOG.map((tool) => tool.name));

		const readTool = TOOL_CATALOG.find((tool) => tool.name === "read");
		const writeTool = TOOL_CATALOG.find((tool) => tool.name === "write");
		assert.match(toolDescription(readTool, { roots: [], files: [], web: true, full: false }), /attachment/);
		assert.match(toolDescription(writeTool, { roots: [], files: [], web: true, full: true }), /full path/);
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
