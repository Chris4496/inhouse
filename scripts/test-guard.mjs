#!/usr/bin/env node
/**
 * Deterministic checks of agent/extensions/guard.ts, driven with a fake pi.
 * The model is not involved, so this covers the limits a live run rarely hits.
 *
 *   npm run test:guard     (needs build/runtime for jiti)
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(ROOT, "build", "runtime", "agent", "package.json"));
const { createJiti } = require("jiti");
const guard = (await createJiti(import.meta.url, { alias: { typebox: require.resolve("typebox") } }).import(join(ROOT, "agent", "extensions", "guard.ts"))).default;
const localModel = (await createJiti(import.meta.url).import(join(ROOT, "agent", "extensions", "local-model.ts"))).default;

const temp = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-guard-")));
const workspace = join(temp, "shared");
mkdirSync(workspace);
writeFileSync(join(workspace, "notes.txt"), "hello");
writeFileSync(join(temp, "secret.txt"), "secret");
const accessFile = join(temp, "access.json");
const trash = join(temp, "trash");
mkdirSync(trash);
process.env.INHOUSE_TEST_TRASH = trash;
const setAccess = (access) => writeFileSync(accessFile, JSON.stringify(access));
setAccess({ roots: [workspace], files: [], web: true });
process.env.INHOUSE_ACCESS_FILE = accessFile;
// A stand-in home folder, for the checks of what full access still protects.
const home = join(temp, "home");
for (const folder of [".ssh", "Documents", "Library/Keychains", "Library/Mobile Documents", "AppData/Roaming"]) mkdirSync(join(home, folder), { recursive: true });
writeFileSync(join(home, ".ssh", "id_ed25519"), "key");
writeFileSync(join(home, "Documents", "report.txt"), "report");
process.env.HOME = home;
process.env.USERPROFILE = home;

const ALL_TOOLS = ["read", "grep", "find", "ls", "write", "delete", "search", "calculate", "ask"];
const TRASH_NAME = process.platform === "win32" ? "Recycle Bin" : "Trash";
const PROMPT = "You are Inhouse.\n\nTools:\n{{tools}}";

function createHarness() {
	const handlers = {};
	const state = { activeTools: [...ALL_TOOLS], aborted: false, notices: [], confirmAnswer: false, entries: [] };
	const tools = new Map();
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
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
		ctx,
		start: (systemPrompt = PROMPT) =>
			handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "", systemPrompt }, ctx),
		// A run that an extension message starts, not the user.
		startCustom: (systemPrompt = PROMPT) =>
			handlers.before_agent_start({ type: "before_agent_start", messageType: "custom", message: {}, systemPrompt }, ctx),
		execute: (toolName, input, signal) => tools.get(toolName).execute("test", input, signal, undefined, ctx),
		call: (toolName, input) => handlers.tool_call({ type: "tool_call", toolCallId: "test", toolName, input }, ctx),
		result: (input, text) => handlers.tool_result({
			type: "tool_result", toolName: "read", input, content: [{ type: "text", text }], isError: false,
		}, ctx),
	};
}

const tests = {
	async "Answer now disables thinking and tools for one reply"() {
		const guarded = createHarness();
		let beforeRequest;
		localModel({ on: (_event, handler) => { beforeRequest = handler; } });
		const payload = { chat_template_kwargs: { enable_thinking: true, other: "kept" } };
		setAccess({ roots: [workspace], web: true, answerNow: true });
		assert.match(guarded.start().systemPrompt, /Give the final answer directly/);
		assert.deepEqual(guarded.state.activeTools, []);
		assert.equal((await guarded.call("read", { path: "notes.txt" })).block, true);
		assert.deepEqual(beforeRequest({ payload }), {
			chat_template_kwargs: { enable_thinking: false, other: "kept" }, parallel_tool_calls: false, tool_choice: "none",
		});
		setAccess({ roots: [workspace], files: [], web: true });
		guarded.start();
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.deepEqual(beforeRequest({ payload }), { ...payload, parallel_tool_calls: false });
	},
	async "benchmark-only inference controls preserve application defaults and model limits"() {
		let provider;
		localModel({ on: (_event, handler) => { provider = handler; } });
		const options = { INHOUSE_BENCH_THINKING: "off", INHOUSE_BENCH_SEED: "0", INHOUSE_BENCH_TEMPERATURE: "0.25", INHOUSE_BENCH_MAX_OUTPUT: "256" };
		const payload = { chat_template_kwargs: { other: true }, max_tokens: 512 };
		Object.assign(process.env, options);
		try {
			assert.deepEqual(provider({ payload }), {
				max_tokens: 256, chat_template_kwargs: { other: true, enable_thinking: false }, seed: 0, temperature: 0.25, parallel_tool_calls: false,
			});
			assert.equal(provider({ payload: { max_completion_tokens: 128 } }).max_completion_tokens, 128);
		} finally {
			for (const key of Object.keys(options)) delete process.env[key];
		}
		assert.deepEqual(provider({ payload }), { ...payload, parallel_tool_calls: false });
	},
	async "a narrower benchmark tool list limits both the prompt and execution"() {
		process.env.INHOUSE_BENCH_TOOLS = "read,calculate,search";
		setAccess({ roots: [workspace], web: false });
		try {
			const guarded = createHarness();
			const result = guarded.start();
			assert.deepEqual(guarded.state.activeTools, ["read", "calculate"]);
			assert.ok(!result.systemPrompt.includes("- write:"));
			assert.ok(!result.systemPrompt.includes("- delete:"));
			assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
			assert.match((await guarded.call("write", { path: "new.txt", content: "x" })).reason, /not available/);
			assert.match((await guarded.call("search", { query: "local" })).reason, /switched off/);
		} finally {
			delete process.env.INHOUSE_BENCH_TOOLS;
			setAccess({ roots: [workspace], web: true });
		}
		const normal = createHarness();
		normal.start();
		assert.deepEqual(normal.state.activeTools, ALL_TOOLS);
	},
	async "allows files inside the shared folder"() {
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: "notes.txt" }), undefined);
		assert.equal(await guarded.call("ls", {}), undefined);
	},
	async "uses the built-in tools' file URL resolution"() {
		const guarded = createHarness();
		assert.equal(await guarded.call("grep", { path: pathToFileURL(join(workspace, "notes.txt")).href }), undefined);
	},
	async "refuses paths outside it, including through .. and symlink-free absolute paths"() {
		const guarded = createHarness();
		assert.equal((await guarded.call("read", { path: "../secret.txt" })).block, true);
		assert.equal((await guarded.call("read", { file: "../secret.txt", path: "notes.txt" })).block, true);
		assert.equal((await guarded.call("ls", { path: temp })).block, true);
		assert.equal((await guarded.call("write", { path: join(temp, "new.txt"), content: "x" })).block, true);
	},
	async "attached files are readable but not writable"() {
		setAccess({ roots: [workspace], files: [join(temp, "secret.txt")], web: true });
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { file: join(temp, "secret.txt"), query: "Appendix" }), undefined);
		const search = await guarded.call("grep", { path: join(temp, "secret.txt"), pattern: "Appendix" });
		assert.equal(search.block, true);
		assert.match(search.reason, /read with file and query/);
		assert.equal((await guarded.call("write", { path: join(temp, "secret.txt"), content: "x" })).block, true);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "full access opens other folders and saves in the home folder"() {
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: join(temp, "secret.txt") }), undefined);
		assert.equal(await guarded.call("read", { path: "~/Documents/report.txt" }), undefined);
		assert.equal(await guarded.call("ls", { path: "/Applications" }), undefined);
		assert.equal(await guarded.call("read", { path: join(home, "Library", "Mobile Documents", "notes.txt") }), undefined);
		assert.equal(await guarded.call("write", { path: "~/Documents/new.txt", content: "x" }), undefined);
		// Replacing a file still needs the user's yes.
		assert.equal((await guarded.call("write", { path: "~/Documents/report.txt", content: "x" })).block, true);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "full access keeps passwords, app data and system locations off limits"() {
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		const refused = async (tool, path) => {
			// A fresh harness each time, so the refusal budget does not interfere.
			const result = await createHarness().call(tool, { path, content: "x" });
			assert.match(result?.reason ?? "", /is protected/, `${tool} ${path}`);
		};
		await refused("read", "~/.ssh/id_ed25519");
		await refused("read", "~/.SSH/id_ed25519");
		await refused("ls", "~/Library/Keychains");
		await refused("ls", "~/AppData/Roaming");
		await refused("read", "~/Documents/.env");
		await refused("write", "~/.zshrc");
		await refused("write", "~/Documents/.hidden/file.txt");
		await refused("write", "~/Library/LaunchAgents/run.plist");
		await refused("write", "~/Applications/Tool.app/Contents/Info.plist");
		await refused("write", "/etc/hosts");
		await refused("write", join(temp, "new.txt"));
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "full access is explained in the prompt"() {
		const prompt = `${PROMPT}\n- You can only reach the shared folder and files the user attached.`;
		const guarded = createHarness();
		assert.match(guarded.start(prompt).systemPrompt, /You can only reach/);
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		const result = guarded.start(prompt);
		assert.ok(!result.systemPrompt.includes("You can only reach") && result.systemPrompt.includes("stay off limits"));
		assert.equal(result.message, undefined);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "every delete asks, and a no leaves the file alone"() {
		const guarded = createHarness();
		const asked = [];
		guarded.ctx.ui.confirm = async (title) => {
			asked.push(title);
			return guarded.state.confirmAnswer;
		};
		assert.match((await guarded.call("delete", { path: "notes.txt" })).reason, /chose not to delete/);
		guarded.state.confirmAnswer = true;
		assert.match((await guarded.call("delete", { path: "notes.txt" })).reason, /already declined/);
		assert.equal(asked.length, 1);
		guarded.start();
		assert.equal(await guarded.call("delete", { path: "notes.txt" }), undefined);
		assert.deepEqual(asked, [`Move notes.txt to the ${TRASH_NAME}?`, `Move notes.txt to the ${TRASH_NAME}?`]);
		// Nothing there: no question; the tool itself reports it.
		assert.equal(await guarded.call("delete", { path: "missing.txt" }), undefined);
		assert.equal(asked.length, 2);
	},
	async "a delete confirmation covers only the same revision, scope and request once"() {
		const guarded = createHarness();
		guarded.state.confirmAnswer = true;
		const input = { path: "review.txt" };
		const file = join(workspace, input.path);
		const remove = (signal) => guarded.execute("delete", input, signal);
		const confirm = async () => {
			guarded.start();
			assert.equal(await guarded.call("delete", input), undefined);
		};
		await confirm(); // Missing at the time of the request. No question was shown.
		writeFileSync(file, "original");
		await assert.rejects(remove(), /matching confirmation/);
		await confirm();
		writeFileSync(file, "a newer revision");
		await assert.rejects(remove(), /matching confirmation/);
		await confirm();
		guarded.start();
		await assert.rejects(remove(), /matching confirmation/);
		await confirm();
		setAccess({ roots: [] });
		try { await assert.rejects(remove(), /Permission changed/); }
		finally { setAccess({ roots: [workspace], web: true }); }
		await confirm();
		await assert.rejects(remove(AbortSignal.abort()), /aborted/i);
		assert.equal(readFileSync(file, "utf8"), "a newer revision");
		await confirm();
		const result = await remove();
		assert.equal(result.details.verified, true);
		assert.equal(result.details.path, file);
		assert.ok(!existsSync(file));
		assert.equal(readFileSync(join(trash, input.path), "utf8"), "a newer revision");
		writeFileSync(file, "recreated");
		await assert.rejects(remove(), /matching confirmation/);
		assert.equal(readFileSync(file, "utf8"), "recreated");
		rmSync(file);
	},
	async "a screenshot name typed with an ordinary space finds the file"() {
		// macOS puts a narrow no-break space before AM and PM.
		const onDisk = "Screenshot 2025-12-14 at 10.00.05\u202FPM.png";
		writeFileSync(join(workspace, onDisk), "png");
		const guarded = createHarness();
		const asked = [];
		guarded.ctx.ui.confirm = async (title) => {
			asked.push(title);
			return true;
		};
		assert.equal(await guarded.call("delete", { path: join(workspace, "Screenshot 2025-12-14 at 10.00.05 PM.png") }), undefined);
		assert.deepEqual(asked, [`Move ${onDisk} to the ${TRASH_NAME}?`]);
		rmSync(join(workspace, onDisk));
	},
	async "delete is held to the shared folder, and never takes a main folder"() {
		setAccess({ roots: [workspace], files: [join(temp, "secret.txt")], web: true });
		const refused = async (path, pattern) => {
			const guarded = createHarness();
			guarded.state.confirmAnswer = true;
			assert.match((await guarded.call("delete", { path }))?.reason ?? "", pattern, path);
		};
		await refused(join(temp, "secret.txt"), /outside the folder/);
		await refused(".", /main folder/);
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		await refused("~", /main folder/);
		await refused("~/Documents", /main folder/);
		await refused("~/.ssh/id_ed25519", /is protected/);
		await refused(join(temp, "secret.txt"), /is protected/);
		const guarded = createHarness();
		guarded.state.confirmAnswer = true;
		assert.equal(await guarded.call("delete", { path: "~/Documents/report.txt" }), undefined);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "a folder that holds the shared folder cannot be deleted"() {
		const shared = join(home, "Documents", "Work", "Inhouse");
		mkdirSync(shared, { recursive: true });
		for (const full of [false, true]) {
			setAccess({ roots: [shared], files: [], web: true, full });
			const guarded = createHarness();
			guarded.state.confirmAnswer = true;
			assert.match((await guarded.call("delete", { path: "~/Documents/Work" }))?.reason ?? "", full ? /main folder/ : /outside the folder/);
		}
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "with the home folder shared, keys, settings and app data stay off limits"() {
		writeFileSync(join(home, ".zshrc"), "export PATH");
		writeFileSync(join(home, "Documents", ".env"), "TOKEN=x");
		for (const full of [false, true]) {
			setAccess({ roots: [home], files: [], web: true, full });
			const refused = async (tool, path) => {
				const result = await createHarness().call(tool, { path, content: "x" });
				assert.match(result?.reason ?? "", /is protected/, `${tool} ${path} (full access ${full})`);
			};
			await refused("read", "~/.ssh/id_ed25519");
			await refused("grep", "~/.ssh");
			await refused("read", "~/.zshrc");
			await refused("write", "~/.zshrc");
			await refused("write", "~/.ssh/authorized_keys");
			await refused("read", "~/Documents/.env");
			await refused("ls", "~/Library/Keychains");
			await refused("ls", "~/AppData/Roaming");
			const guarded = createHarness();
			assert.equal(await guarded.call("read", { path: "~/Documents/report.txt" }), undefined);
			assert.equal(await guarded.call("read", { path: join(home, "Library", "Mobile Documents") }), undefined);
			assert.equal(await guarded.call("grep", { pattern: "x", path: "~" }), undefined, "grep leaves protected files out itself");
		}
		// A folder the user shared inside a protected place on purpose stays usable.
		const appFolder = join(home, "Library", "Application Support", "Notes");
		mkdirSync(appFolder, { recursive: true });
		setAccess({ roots: [appFolder], files: [], web: true });
		assert.equal(await createHarness().call("write", { path: join(appFolder, "todo.txt"), content: "x" }), undefined);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "full access reads ordinary files but no hidden ones"() {
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		const guarded = createHarness();
		assert.equal(await guarded.call("read", { path: "~/Documents/report.txt" }), undefined);
		for (const path of ["~/.ssh/id_ed25519", "~/.zsh_history", "~/.config/some-tool/token.json", "~/Documents/.env.local", "~/Library/Keychains"]) {
			assert.match((await guarded.call("read", { path }))?.reason ?? "", /is protected/, path);
		}
		assert.equal(await guarded.call("read", { path: "~/Library/Mobile Documents/notes.txt" }), undefined);
		setAccess({ roots: [workspace], files: [], web: true });
	},
	async "hidden files inside the shared folder stay readable"() {
		writeFileSync(join(workspace, ".notes"), "x");
		setAccess({ roots: [workspace], files: [], web: true, full: true });
		assert.equal(await createHarness().call("read", { path: ".notes" }), undefined);
		setAccess({ roots: [workspace], files: [], web: true });
		rmSync(join(workspace, ".notes"));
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
		for (const path of ["http://100.100.1.1/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "http://printer.local/", "http://router.lan./", "http://[fd00::1]/"]) {
			assert.equal((await guarded.call("read", { path }))?.block, true, path);
		}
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
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS.filter((name) => name !== "search"));
		assert.ok(!result.systemPrompt.includes("- search:") && result.systemPrompt.includes("- read:"));
		assert.match(result.systemPrompt, /Select Local only/);
		assert.equal(result.message.display, false);
		// pi records the note in the chat; turning Search back on is then announced once.
		guarded.state.entries.push({ type: "custom_message", customType: result.message.customType });
		setAccess({ roots: [workspace], files: [], web: true });
		const back = guarded.start();
		assert.match(back.message.content, /switched on again/);
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		guarded.state.entries.push({ type: "custom_message", customType: back.message.customType });
		assert.equal(guarded.start().message, undefined);
	},
	async "all tools are offered without collection restrictions, including calculate"() {
		const guarded = createHarness();
		const { systemPrompt } = guarded.start();
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.match(systemPrompt, /- calculate:/);
		assert.equal(await guarded.call("calculate", { expression: "2 + 2" }), undefined);
	},
	async "replacing a file needs the user's yes"() {
		const guarded = createHarness();
		assert.equal((await guarded.call("write", { path: "notes.txt", content: "x" })).block, true);
		guarded.state.confirmAnswer = true;
		assert.equal((await guarded.call("write", { path: "notes.txt", content: "y" })).block, true);
		guarded.start();
		assert.equal(await guarded.call("write", { path: "notes.txt", content: "y" }), undefined);
		assert.equal(await guarded.call("write", { path: "brand-new.txt", content: "y" }), undefined);
	},
	async "an automatic continuation cannot undo a declined change"() {
		const guarded = createHarness();
		setAccess({ roots: [workspace], requestId: 1 });
		guarded.start();
		assert.equal((await guarded.call("write", { path: "notes.txt", content: "x" })).block, true);
		guarded.state.confirmAnswer = true;
		guarded.start();
		assert.match((await guarded.call("delete", { path: "./notes.txt" })).reason, /already declined/);
		setAccess({ roots: [workspace], requestId: 2 });
		guarded.start();
		assert.equal(await guarded.call("write", { path: "notes.txt", content: "y" }), undefined);
		setAccess({ roots: [workspace], web: true });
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
	async "repeating an advancing read or reading changed content keeps the tools available"() {
		const guarded = createHarness();
		guarded.start();
		const input = { file: "notes.txt" };
		for (const text of ["a", "b", "c", "c", "c", "d", "d", "d", "e"]) {
			assert.equal(await guarded.call("read", input), undefined);
			guarded.result(input, text);
		}
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
	},
	async "a cycle of old results gets a hint, then stops until a new request"() {
		const guarded = createHarness();
		guarded.start();
		const result = (file) => guarded.result({ file }, `Source: ${file}\n\n1│Total: 30\n\n[Showing lines 1-1 of 1.]`);
		result("a");
		result("b");
		result("a");
		const hint = result("b");
		assert.match(hint.content[0].text, /different approach/);
		assert.equal(hint.details.values[0].value, "30");
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.match(result("a").content[0].text, /Tools are off/);
		guarded.startCustom();
		assert.deepEqual(guarded.state.activeTools, []);
		assert.equal((await guarded.call("read", { file: "b" })).block, true);
		guarded.start();
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.equal(result("a").content, undefined);
	},
	async "a request is limited to 25 tool calls"() {
		const guarded = createHarness();
		guarded.start();
		for (let i = 0; i < 25; i++) assert.equal(await guarded.call("read", { path: "notes.txt", offset: i + 1 }), undefined);
		const over = await guarded.call("read", { path: "notes.txt", offset: 99 });
		assert.ok(over.block && over.reason.includes("switched off"));
		assert.deepEqual(guarded.state.activeTools, []);
	},

	async "a chat without a folder disables folder tools, allows web and attached files, and blocks file access"() {
		const prompt = `${PROMPT}\n- The shared folder is your current working directory. Do not try to look above it.\n- You can only reach the shared folder and files the user attached.`;
		const guarded = createHarness();
		setAccess({ roots: [], files: [], web: true, full: false });
		const started = guarded.start(prompt);
		assert.deepEqual(guarded.state.activeTools, ["read", "search", "calculate", "ask"]);
		assert.match(started.systemPrompt, /No folder is open in this chat/);
		assert.ok(!started.systemPrompt.includes("The shared folder is your current working directory."));

		const refusedList = await guarded.call("ls", {});
		assert.equal(refusedList.block, true);
		assert.match(refusedList.reason, /No folder is open in this chat/);
		assert.ok(!refusedList.reason.includes(workspace));

		const refusedRead = await guarded.call("read", { path: "notes.txt" });
		assert.equal(refusedRead.block, true);
		assert.match(refusedRead.reason, /No folder is open in this chat/);

		assert.equal(await guarded.call("read", { path: "https://example.com/page" }), undefined);
		assert.equal(await guarded.call("search", { query: "hello" }), undefined);
		assert.equal(await guarded.call("calculate", { expression: "2 + 2" }), undefined);

		setAccess({ roots: [], files: [join(temp, "secret.txt")], web: false, full: false });
		guarded.start(prompt);
		assert.deepEqual(guarded.state.activeTools, ["read", "calculate", "ask"]);
		assert.equal(await guarded.call("read", { path: join(temp, "secret.txt") }), undefined);
		assert.match((await guarded.call("grep", { path: join(temp, "secret.txt"), pattern: "secret" })).reason, /use read with file and query/);
		assert.equal((await guarded.call("write", { path: join(temp, "secret.txt"), content: "x" })).block, true);

		setAccess({ roots: [], files: [], web: false, full: false });
		guarded.start(prompt);
		assert.deepEqual(guarded.state.activeTools, ["calculate", "ask"]);

		setAccess({ roots: [workspace], files: [], web: true, full: false });
	},
	async "a chat without a folder with full access requires full paths and still protects secrets"() {
		const prompt = `${PROMPT}\n- The shared folder is your current working directory. Do not try to look above it.\n- You can only reach the shared folder and files the user attached.`;
		setAccess({ roots: [], files: [], web: true, full: true });
		const guarded = createHarness();
		const started = guarded.start(prompt);
		assert.deepEqual(guarded.state.activeTools, ALL_TOOLS);
		assert.match(started.systemPrompt, /do not use relative paths/);

		assert.match((await guarded.call("ls", {})).reason, /relative paths/);
		assert.match((await guarded.call("read", { path: "notes.txt" })).reason, /relative paths/);
		assert.match((await guarded.call("write", { path: "new.txt", content: "x" })).reason, /relative paths/);

		assert.equal(await guarded.call("read", { path: "~/Documents/report.txt" }), undefined);
		assert.equal(await guarded.call("write", { path: "~/Documents/new.txt", content: "x" }), undefined);
		assert.match((await guarded.call("read", { path: "~/.ssh/id_ed25519" })).reason, /is protected/);

		setAccess({ roots: [workspace], files: [], web: true, full: false });
	},
	async "a run an extension starts keeps the request's budget"() {
		const guarded = createHarness();
		guarded.start();
		for (let i = 0; i < 25; i++) assert.equal(await guarded.call("read", { path: "notes.txt", offset: i + 1 }), undefined);
		guarded.startCustom();
		const over = await guarded.call("read", { path: "notes.txt", offset: 99 });
		assert.ok(over?.block, "the 26th call is still refused");
		guarded.start();
		assert.equal(await guarded.call("read", { path: "notes.txt", offset: 99 }), undefined, "the user's next message starts afresh");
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
