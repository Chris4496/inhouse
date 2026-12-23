#!/usr/bin/env node
/** Exercise the real supervisor, settings, history and grant files with deterministic process substitutes. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-lifecycle-")));
const data = join(root, "profile");
const folder = join(root, "files");
const sessions = join(data, "sessions");
const previousFetch = globalThis.fetch;
process.env.HF_HUB_CACHE = join(root, "empty-cache");
const bundle = join(root, "test.mjs");

const agents = [];
let unavailable = true;
let engineGate;
let engineStops = 0;
let delayed;
const title = Promise.withResolvers();
// Deliberately finish even after cancellation. A late response must not win the race.
globalThis.fetch = async (_url, options) => {
	delayed = options.signal;
	await title.promise;
	return Response.json({ choices: [{ message: { content: "Automatic result" } }] });
};
globalThis.testEngine = async () => {
	if (unavailable) throw new Error("Insufficient memory");
	if (engineGate) {
		engineGate.entered.resolve();
		await engineGate.release.promise;
	}
	const stopped = Promise.withResolvers();
	return { port: 1, apiKey: "test", exited: stopped.promise, stop: async () => { engineStops++; stopped.resolve(0); } };
};
globalThis.testAgent = (options) => {
	const stopped = Promise.withResolvers();
	const id = agents.length;
	const agent = {
		system: options.systemPrompt, workspace: options.workspace, path: join(options.dataDir, "sessions", `sample-${id}.jsonl`), access: options.accessFile, emit: options.onEvent, replies: [],
		newSession: async () => {}, switchSession: async (path) => { agent.path = path; },
		getSessionFile: async () => agent.path, getMessages: async () => [],
		exited: stopped.promise, stop: async () => stopped.resolve(0),
		prompt: async (content) => {
			if (agent.reject) throw new Error("Agent rejected the message.");
			if (!existsSync(agent.path)) {
				const entries = [
					{ type: "session", cwd: options.workspace },
					{ type: "message", id: "u", parentId: null, message: { role: "user", content } },
					{ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } },
				];
				writeFileSync(agent.path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			}
			agent.emit({ type: "agent_start" });
		},
		answerDialog: (dialog, answer) => agent.replies.push({ dialog, answer }),
		finish: () => {
			agent.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" } });
			agent.emit({ type: "agent_settled" });
		},
	};
	agents.push(agent);
	return agent;
};

let desk;
try {
	await build({
		entryPoints: ["src/core/supervisor.ts"], bundle: true, format: "esm", platform: "node", outfile: bundle, loader: { ".md": "text" },
		plugins: [{
			name: "local-process-substitutes",
			setup(builder) {
				builder.onLoad({ filter: /[/\\]core[/\\]agent\.ts$/ }, () => ({ contents: "export const startAgent = globalThis.testAgent;" }));
				builder.onLoad({ filter: /[/\\]core[/\\]llama\.ts$/ }, () => ({ contents: [
					"export const startLlamaServer = globalThis.testEngine;",
					"export const llamaBinary = () => process.execPath;",
					"export const stopStaleServer = async () => {};",
				].join("\n") }));
			},
		}],
	});
	const { Supervisor } = await import(pathToFileURL(bundle));
	mkdirSync(sessions, { recursive: true });
	mkdirSync(join(data, "models"));
	const options = {
		dataDir: data, defaultWorkspace: folder, runtimeDir: root, node: { command: process.execPath, env: {} },
		onStatus() {}, onSettings() {}, onChats() {}, onAgentEvent() {},
		removeFile: async (path) => rmSync(path),
	};
	desk = new Supervisor(options);
	// Only a six-byte model lives in this temp directory.
	const weights = { file: "tiny.bin", repo: "fixture/local", size: 6, sha256: createHash("sha256").update("sample").digest("hex") };
	desk.model = { ...desk.model, weights, mmproj: undefined };
	desk.library.choices = [desk.model];
	writeFileSync(join(data, "models", weights.file), "sample");
	await desk.start();
	assert.equal(desk.status.phase, "error");
	assert.match(desk.status.detail, /Insufficient memory/);
	unavailable = false;
	await desk.retry();
	assert.equal(desk.status.phase, "ready");
	console.log("PASS startup failure and retry without a real engine");

	const first = agents[0];
	const id = desk.chats().foreground;
	const attachment = join(root, "quote.txt");
	writeFileSync(attachment, "test");
	first.reject = true;
	await assert.rejects(desk.prompt(id, "Never accepted", [attachment]), /rejected/);
	assert.equal(desk.chats().chats.length, 0);
	assert.ok(!desk.canOpen(attachment));
	assert.ok(!existsSync(`${first.path}.attachments.json`));
	first.reject = false;
	console.log("PASS a rejected first message keeps the blank chat available without an orphaned title or grant");
	await desk.prompt(id, "Read the quote", [attachment]);
	assert.ok(desk.canOpen(attachment));
	first.finish();
	assert.ok(delayed);
	desk.renameChat(first.path, "  My   quote ");
	assert.equal(delayed.aborted, true);
	title.resolve();
	await tick();
	assert.equal(desk.chats().chats[0].title, "My quote");
	assert.equal(JSON.parse(readFileSync(join(data, "titles.json"), "utf8"))["sample-0.jsonl"], "My quote");
	console.log("PASS manual rename survives a late automatic title response");

	await desk.prompt(id, "Confirm first", []);
	first.emit({ type: "extension_ui_request", method: "confirm", id: "confirmation" });
	await desk.newChat();
	assert.equal(desk.chats().chats.find((chat) => chat.id === id).waiting, true);
	assert.ok(!desk.canOpen(attachment));
	assert.deepEqual(desk.chats().grants, []);
	await assert.rejects(desk.prompt(desk.chats().foreground, "another", []), /Another chat/);
	desk.answerDialog(id, "expired", { confirmed: true });
	assert.equal(first.replies.length, 0);
	desk.answerDialog(id, "confirmation", { confirmed: false });
	desk.answerDialog(id, "confirmation", { confirmed: true });
	assert.deepEqual(first.replies, [{ dialog: "confirmation", answer: { confirmed: false } }]);
	first.finish();
	const opened = await desk.openChat(first.path);
	assert.equal(opened.messages.length, 2);
	assert.equal(desk.chats().chats[0].title, "My quote");
	assert.deepEqual(desk.chats().grants, [attachment]);
	assert.equal(desk.canOpen(attachment), true);
	console.log("PASS background approvals, duplicate responses and foreground file grants");

	const extra = join(root, "private.txt");
	writeFileSync(extra, "test");
	agents.at(-1).reject = true;
	await assert.rejects(desk.prompt(opened.id, "Unsent", [extra]), /rejected/);
	assert.equal(desk.canOpen(extra), false);
	assert.deepEqual(desk.chats().grants, [attachment]);
	assert.deepEqual(JSON.parse(readFileSync(`${first.path}.attachments.json`, "utf8")), [attachment]);
	assert.deepEqual(JSON.parse(readFileSync(agents.at(-1).access, "utf8")).files, [attachment]);
	console.log("PASS a rejected message grants no additional access");
	await desk.deleteChat(first.path);
	assert.ok(!existsSync(first.path));
	assert.ok(!existsSync(`${first.path}.attachments.json`));
	assert.equal(desk.chats().chats.length, 0);
	console.log("PASS chat deletion removes grants and history");
	const active = agents.at(-1);
	assert.ok(existsSync(active.access));
	const model = desk.model;
	await desk.shutdown();
	assert.ok(!existsSync(active.access));
	assert.equal(engineStops, 1);
	assert.equal(desk.chats().foreground, undefined);

	const events = [];
	desk = new Supervisor({ ...options, benchmark: { instructions: "TEST VARIANT", maxContinuations: 0 },
		onAgentEvent: (_id, event) => events.push(event.type) });
	desk.model = model;
	await desk.start();
	const short = agents.at(-1);
	assert.ok(short.system.endsWith("TEST VARIANT"));
	assert.ok(!first.system.includes("TEST VARIANT"));
	await desk.prompt(desk.chats().foreground, "Short reply", []);
	short.emit({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
	short.emit({ type: "agent_settled" });
	assert.deepEqual(events.slice(-2), ["desk_cut_short", "agent_settled"]);
	assert.ok(!desk.busy);
	await desk.shutdown();
	assert.equal(engineStops, 2);
	console.log("PASS benchmark prompt variants and continuation budgets are scoped to the experiment");

	engineGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
	desk = new Supervisor(options);
	desk.model = model;
	const count = agents.length;
	const starting = desk.start();
	await engineGate.entered.promise;
	let finished = false;
	const closing = desk.shutdown().then(() => { finished = true; });
	await tick();
	assert.equal(finished, false);
	engineGate.release.resolve();
	await Promise.all([starting, closing]);
	assert.equal(engineStops, 3);
	assert.equal(agents.length, count);
	assert.equal(desk.chats().foreground, undefined);
	assert.ok(!agents.some((agent) => existsSync(agent.access)));
	console.log("PASS shutdown revokes temporary permissions and waits for a late-starting engine to stop");

	// Starting, persisting, and reopening a chat without any workspace folder.
	const folderlessData = join(root, "profile-folderless");
	mkdirSync(join(folderlessData, "sessions"), { recursive: true });
	mkdirSync(join(folderlessData, "models"), { recursive: true });
	writeFileSync(join(folderlessData, "models", weights.file), "sample");
	const folderlessOptions = { ...options, dataDir: folderlessData, defaultWorkspace: null };
	desk = new Supervisor(folderlessOptions);
	desk.model = model;
	await desk.start();
	assert.equal(desk.settings.workspace, null);
	assert.equal(desk.chats().foregroundCwd, null);
	const noFolderAgent = agents.at(-1);
	assert.deepEqual(JSON.parse(readFileSync(noFolderAgent.access, "utf8")).roots, []);
	await desk.prompt(desk.chats().foreground, "Quick question without a folder", []);
	noFolderAgent.finish();
	assert.equal(desk.chats().chats[0].cwd, null);
	await desk.setWorkspace(folder);
	assert.equal(desk.settings.workspace, folder);
	await desk.newChat();
	assert.equal(desk.chats().foregroundCwd, folder);
	await desk.setWorkspace(null);
	assert.equal(desk.settings.workspace, null);
	assert.equal(desk.chats().foregroundCwd, null);
	await desk.shutdown();

	// Reopening the folderless chat in a fresh Supervisor preserves cwd === null and empty roots.
	desk = new Supervisor({ ...folderlessOptions, defaultWorkspace: folder });
	desk.model = model;
	await desk.start();
	assert.equal(desk.settings.workspace, null);
	assert.equal(desk.chats().chats.length, 1);
	assert.equal(desk.chats().chats[0].cwd, null);
	const reopenedFolderless = await desk.openChat(desk.chats().chats[0].key);
	assert.equal(reopenedFolderless.messages.length, 2);
	assert.equal(desk.chats().foregroundCwd, null);
	assert.deepEqual(JSON.parse(readFileSync(agents.at(-1).access, "utf8")).roots, []);
	await desk.shutdown();
	console.log("PASS chats can start, persist, switch, and reopen without an open folder");
} finally {
	title.resolve();
	engineGate?.release.resolve();
	await desk?.shutdown();
	globalThis.fetch = previousFetch;
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
