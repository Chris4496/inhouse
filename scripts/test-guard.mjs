#!/usr/bin/env node
/**
 * Deterministic checks of agent/extensions/guard.ts, driven with a fake pi.
 * The model is not involved, so this covers the limits a live run rarely hits.
 *
 *   npm run test:guard     (needs build/runtime for jiti)
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(ROOT, "build", "runtime", "agent", "package.json"));
const { createJiti } = require("jiti");
const guard = (await createJiti(import.meta.url).import(join(ROOT, "agent", "extensions", "guard.ts"))).default;

const temp = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-guard-")));
const workspace = join(temp, "shared");
mkdirSync(workspace);
writeFileSync(join(workspace, "notes.txt"), "hello");
writeFileSync(join(temp, "secret.txt"), "secret");
const accessFile = join(temp, "access.json");
const setAccess = (access) => writeFileSync(accessFile, JSON.stringify(access));
setAccess({ roots: [workspace], files: [], web: true });
process.env.PIDESK_ACCESS_FILE = accessFile;

const ALL_TOOLS = ["read", "ls", "find", "search"];
const PROMPT = "You are Pi Desk.\n\nTools:\n- read: open a file.\n- search: search the web. One search per step.\n- ls: list a folder.";

function createHarness() {
	const handlers = {};
	const state = { activeTools: [...ALL_TOOLS], aborted: false, notices: [], confirmAnswer: false, entries: [] };
	const pi = {
		on: (event, handler) => {
			handlers[event] = handler;
		},
		getActiveTools: () => state.activeTools,
		setActiveTools: (tools) => {
			state.activeTools = tools;
		},
	};
	const ctx = {
		// The chat's entries; the guard reads them to see which web note came last.
		sessionManager: { getBranch: () => state.entries },
		cwd: workspace,
		hasUI: true,
		signal: undefined,
		abort: () => {
			state.aborted = true;
		},
		ui: { notify: (message) => state.notices.push(message), confirm: async () => state.confirmAnswer },
	};
	guard(pi);
	return {
		state,
		start: () => handlers.before_agent_start({ type: "before_agent_start", systemPrompt: PROMPT }, ctx),
		call: (toolName, input) => handlers.tool_call({ type: "tool_call", toolName, input }, ctx),
	};
}

const tests = {
	async "allows files inside the shared folder"() {
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
		assert.equal(await guarded.call("ls", {}), undefined);
	},
	async "refuses paths outside it, including through .. and symlink-free absolute paths"() {
		const guarded = createHarness();
		assert.equal((await guarded.call("read", { path: "../secret.txt" })).block, true);
		assert.equal((await guarded.call("ls", { path: temp })).block, true);
		assert.equal((await guarded.call("write", { path: join(temp, "new.txt"), content: "x" })).block, true);
	},
	async "attached files are readable but not writable"() {
		setAccess({ roots: [workspace], files: [join(temp, "secret.txt")], web: true });
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: join(temp, "secret.txt") }), undefined);
		assert.equal((await guarded.call("write", { path: join(temp, "secret.txt"), content: "x" })).block, true);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "folder listings are capped"() {
		const guarded = createHarness();
		const unlimited = {};
		const large = { path: ".", limit: 5000 };
		const small = { pattern: "*.txt", limit: 20 };
		await guarded.call("ls", unlimited);
		await guarded.call("ls", large);
		await guarded.call("find", small);
		assert.deepEqual([unlimited.limit, large.limit, small.limit], [100, 100, 20]);
	},
	async "refuses tools the app does not offer"() {
		const guarded = createHarness();
		assert.equal((await guarded.call("bash", { command: "ls" })).block, true);
	},
	async "web switch and local addresses"() {
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: "https://example.com/page" }), undefined);
		assert.equal((await guarded.call("read", { path: "http://127.0.0.1:8080/" })).block, true);
		assert.equal((await guarded.call("read", { path: "http://192.168.1.1/" })).block, true);
		setAccess({ roots: [workspace], files: [], web: false });
		guarded.start();
		assert.equal((await guarded.call("search", { query: "x" })).block, true);
		assert.equal((await guarded.call("read", { path: "https://example.com/" })).block, true);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "with web access off, search is not offered and the prompt says why"() {
		const guarded = createHarness();
		setAccess({ roots: [workspace], files: [], web: false });
		const result = guarded.start();
		assert.deepEqual(guarded.state.activeTools, ["read", "ls", "find"]);
		assert.ok(!result.systemPrompt.includes("- search:") && result.systemPrompt.includes("- read:"));
		assert.match(result.systemPrompt, /Turn on the Search button/);
		assert.equal(result.message.display, false);
		// pi records the note in the chat; turning Search back on is then announced once.
		guarded.state.entries.push({ type: "custom_message", customType: result.message.customType });
		setAccess({ roots: [workspace], files: [], web: true });
		const back = guarded.start();
		assert.match(back.message.content, /switched on again/);
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		guarded.state.entries.push({ type: "custom_message", customType: back.message.customType });
		assert.equal(guarded.start(), undefined);
	},
	async "replacing a file needs the user's yes"() {
		const guarded = createHarness();
		assert.equal((await guarded.call("write", { path: "notes.txt", content: "x" })).block, true);
		guarded.state.confirmAnswer = true;
		assert.equal(await guarded.call("write", { path: "notes.txt", content: "y" }), undefined);
		assert.equal(await guarded.call("write", { path: "brand-new.txt", content: "y" }), undefined);
	},
	async "third refusal switches tools off; the next request restores them"() {
		const guarded = createHarness();
		guarded.start();
		const first = await guarded.call("ls", { path: join(temp, "a") });
		const second = await guarded.call("ls", { path: join(temp, "b") });
		assert.ok(!first.reason.includes("switched off") && !second.reason.includes("switched off"));
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		const third = await guarded.call("ls", { path: join(temp, "c") });
		assert.ok(third.reason.includes("Tools are now switched off"));
		assert.deepEqual(guarded.state.activeTools, []);
		assert.equal(guarded.state.aborted, false);
		guarded.start();
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
	},
	async "sixth refusal stops the reply"() {
		const guarded = createHarness();
		guarded.start();
		for (let i = 0; i < 5; i++) await guarded.call("ls", { path: join(temp, `dir-${i}`) });
		assert.equal(guarded.state.aborted, false);
		await guarded.call("ls", { path: join(temp, "dir-5") });
		assert.equal(guarded.state.aborted, true);
		assert.equal(guarded.state.notices.length, 1);
	},
	async "the same call a third time is refused"() {
		const guarded = createHarness();
		guarded.start();
		assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
		assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
		assert.match((await guarded.call("read", { path: "notes.txt" })).reason, /already tried/);
		assert.equal(await guarded.call("read", { path: "notes.txt", offset: 10 }), undefined);
	},
	async "a request is limited to 25 tool calls"() {
		const guarded = createHarness();
		guarded.start();
		for (let i = 0; i < 25; i++) assert.equal(await guarded.call("read", { path: "notes.txt", offset: i + 1 }), undefined);
		const over = await guarded.call("read", { path: "notes.txt", offset: 99 });
		assert.ok(over.block && over.reason.includes("switched off"));
		assert.deepEqual(guarded.state.activeTools, []);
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
console.log(failed === 0 ? "\nGuard tests passed." : `\n${failed} guard test(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);
