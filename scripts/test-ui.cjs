#!/usr/bin/env node
/** A sandboxed Electron window and the actual preload + renderer, backed by deterministic IPC fixtures. */
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const electron = require("electron");

if (typeof electron === "string") {
	const profile = mkdtempSync(join(tmpdir(), "inhouse-ui-"));
	try {
		const env = { ...process.env, INHOUSE_TEST_PROFILE: profile };
		delete env.ELECTRON_RUN_AS_NODE;
		const result = spawnSync(electron, [__filename], { env, stdio: "inherit", timeout: 120000 });
		if (result.error) throw result.error;
		process.exitCode = result.status ?? 1;
	} finally {
		rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
	}
} else {
	const { app, BrowserWindow, ipcMain } = electron;
	app.setPath("userData", process.env.INHOUSE_TEST_PROFILE);
	app.whenReady().then(async () => {
		const root = resolve(__dirname, "../dist");
		const win = new BrowserWindow({
			width: 1080, height: 780, show: false,
			webPreferences: {
				preload: join(root, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false,
				backgroundThrottling: false,
			},
		});
		const view = win.webContents;
		const errors = [];
		view.on("console-message", (_event, details) => {
			if (details.level === "error") errors.push(details.message);
		});
		view.setWindowOpenHandler(() => ({ action: "deny" }));
		const page = (code) => view.executeJavaScript(code);
		const q = (test) => `document.querySelector('[data-testid="${test}"]')`;
		const wait = async (code, timeout = 7000) => {
			const end = Date.now() + timeout;
			while (!await page(`Boolean(${code})`)) {
				if (Date.now() > end) throw new Error(`Timed out waiting for ${code}\n${(await page("document.body.innerText")).slice(-1200)}\n${errors.join("\\n")}`);
				await new Promise((done) => setTimeout(done, 40));
			}
		};
		const click = async (test) => {
			await wait(`${q(test)} && !${q(test)}.disabled`);
			await page(`${q(test)}.click()`);
		};
		const fill = (selector, value) => page(`(() => {
			const field = ${selector};
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(value)});
			field.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		const capture = async (name) => {
			if (!process.env.INHOUSE_SMOKE_OUT) return;
			mkdirSync(process.env.INHOUSE_SMOKE_OUT, { recursive: true });
			await new Promise((done) => setTimeout(done, 300));
			const image = await view.capturePage();
			writeFileSync(join(process.env.INHOUSE_SMOKE_OUT, `${name}.png`), image.toPNG());
		};
		const mock = (name, callback) => ipcMain.handle(`desk:${name}`, (_event, ...args) => callback(...args));
		const workspace = join(process.env.INHOUSE_TEST_PROFILE, "Shared");
		const attachment = join(workspace, "confidential.txt");
		const model = { id: "demo", name: "Demo", description: "For testing", trait: "Smart", downloadBytes: 1200000000, contextWindow: 8192, installed: true, minRamGb: 8, localBytes: 1200000000, sharedBytes: 0, remainingBytes: 0, vision: true, tokensPerSecond: 34 };
		const settings = { workspace, web: false, autoUpdates: false, theme: "system", fullAccess: false, rememberFullAccess: false, model: "demo" };
		const saved = ["Contracts", "Interrupted", "Journal", "Declined", "Misplaced"].map((title, index) => ({
			key: title, title, path: title, cwd: workspace, modified: Date.now() - index, running: false, unread: false,
		}));
		let foreground = "blank";
		const chats = () => ({
			chats: saved.map((chat) => ({ ...chat, id: foreground === chat.key ? chat.key : undefined })),
			foreground, foregroundCwd: workspace, grants: foreground === "Contracts" ? [join(workspace, "first.pdf")] : [],
		});
		const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });
		const answer = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now(), stopReason: "stop", usage: { totalTokens: 800 } });
		const call = (name, id, path) => ({ role: "assistant", content: [{ type: "toolCall", name, id, arguments: { path } }] });
		const result = (toolCallId, text, details) => ({ role: "toolResult", toolCallId, isError: false, content: [{ type: "text", text }], details });
		const contracts = [
			user("Compare two contracts and save the changes."),
			call("read", "old", "first.pdf"), result("old", "Source: first.pdf\n\n1│## Page 2 (OCR)\n2│Annual fee: 980 USD\n3│Notice: 28 days\n\n[Showing lines 1-3 of 3.]"),
			call("read", "new", "amended.md"), result("new", "Source: amended.md\n\n1│Annual fee: 1250 USD\n2│Notice: 28 days\n\n[Showing lines 1-2 of 2.]"),
			call("write", "save", "changes.docx"), result("save", "Saved", { verified: true, verification: "Checked" }),
			answer("The annual fee rose from **980 USD** (first.pdf, page 2) to **1,250 USD** (amended.md:1). Notice stayed at 28 days."),
		];
		const journal = Array.from({ length: 24 }, (_, i) => [user(`Question ${i}`), answer(`Reply ${i}`)]).flat();
		const history = {
			Contracts: { messages: contracts },
			Interrupted: { messages: [user("Save the revised version."), call("write", "unfinished", "unsaved.txt")] },
			Journal: { messages: journal, before: "entry" },
			Misplaced: { messages: [
				user("Write out/terms.json."),
				call("write", "misplaced", "archive/terms.json"),
				result("misplaced", "Saved", { verified: true, path: join(workspace, "archive", "terms.json") }),
				answer("Saved to out/terms.json."),
			] },
			Declined: { messages: [
				user("Replace brief.txt with Revised. Also write totals.csv."),
				call("write", "denied", "brief.txt"),
				{ ...result("denied", "The user chose not to replace the existing file."), isError: true, toolName: "write" },
				answer("I saved everything."),
			] },
		};
		const calls = [];
		const open = async (key) => {
			const selector = `Array.from(document.querySelectorAll("[data-testid=chat-open]")).find((b)=>b.title.startsWith("${key}"))`;
			await wait(selector);
			await page(`${selector}.click()`);
			await wait(`${q("chat-title")}?.innerText === "${key}" && ${q("message-input")} && !${q("message-input")}.disabled`);
		};
		mock("snapshot", () => ({ status: { phase: "ready", model }, settings, chats: chats(), fullscreen: false, platform: "mac" }));
		const models = [model, { ...model, id: "small", name: "Compact", minRamGb: 4, installed: false, vision: false, tokensPerSecond: undefined, localBytes: 0, remainingBytes: 900000000 }];
		mock("update-state", () => ({ phase: "idle", version: "0.1.0" }));
		mock("check-updates", () => view.send("desk:updates", { phase: "available", version: "0.1.0", next: "0.2.0" }));
		mock("download-update", () => view.send("desk:updates", { phase: "ready", version: "0.1.0", next: "0.2.0" }));
		mock("list-models", () => models);
		mock("model-storage", () => ({ models, memoryGiB: 16, localBytes: model.localBytes, freeDiskBytes: 23000000000 }));
		mock("manage-model", (id, action) => {
			assert.equal(id, model.id);
			assert.equal(action, "verify");
			return "All files match the catalog checksums.";
		});
		mock("search-chats", (query) => query === "980" ? [{ key: "Contracts", excerpt: "annual fee 980 USD" }] : []);
		mock("preview-chat", (key) => history[key]);
		mock("open-chat", (key) => {
			foreground = key;
			view.send("desk:chats", chats());
			return { id: key, ...history[key] };
		});
		mock("pin-chat", (key, value) => {
			saved.find((chat) => chat.key === key).pinned = value;
			view.send("desk:chats", chats());
		});
		mock("chat-page", () => ({ messages: [user("Ancient item"), answer("Found from before the page")] }));
		mock("pick-files", () => [attachment]);
		mock("file-info", (files) => files.map((path) => ({ path, bytes: 5500 })));
		mock("open-file", (path, reveal) => calls.push({ path, reveal }));
		mock("set-web", (value) => { settings.web = value; view.send("desk:settings", settings); });
		mock("prompt", (id, text, files) => {
			calls.push({ id, text, files });
			if (text === "deliberate failure") throw new Error("Simulated send failure");
			view.send("desk:agent-event", { chatId: id, event: { type: "agent_settled" } });
		});
		await win.loadFile(join(root, "renderer", "index.html"));
		await wait(q("message-input"));
		assert.equal(await page(`${q("search-toggle")}.innerText.trim()`), "Local only");
		await click("search-toggle");
		await wait(`${q("search-toggle")}.innerText.includes("Web enabled")`);
		await click("search-toggle");
		await click("help-button");
		await wait('document.querySelector("dialog:modal")?.contains(document.activeElement)');
		await page(`${q("message-input")}.focus()`);
		assert.ok(await page('document.querySelector("dialog:modal").contains(document.activeElement)'));
		await click("help-close");
		await click("settings-button");
		await click("manage-updates");
		await wait(q("auto-updates"));
		assert.equal(await page(`${q("auto-updates")}.checked`), false);
		await click("check-updates");
		await click("download-update");
		await wait(q("install-update"));
		await page(`${q("updates-panel")}.querySelector("button").click()`);
		await wait(q("update-ready"));
		await click("settings-button");
		await click("manage-models");
		await wait(`${q("models")}?.innerText.includes("34 tokens/s")`);
		await page(`Array.from(${q("models")}.querySelectorAll("button")).find((button) => button.textContent === "Verify").click()`);
		await wait(`${q("models")}.innerText.includes("catalog checksums")`);
		assert.ok(await page(`Array.from(${q("models")}.querySelectorAll("button")).find((button) => button.textContent === "Remove").disabled`));
		await capture("models");
		await page(`${q("models")}.querySelector("button").click()`);
		await open("Contracts");
		await wait(q("generated-files"));
		await wait(`document.querySelectorAll("[data-testid=reference]").length === 2`);
		assert.equal(await page('document.querySelectorAll("[data-testid=reference]")[1].innerText'), "amended.md:1");
		await capture("contract");
		await click("find-in-chat");
		await wait(q("in-chat-search"));
		const findField = `${q("in-chat-search")}.querySelector("input")`;
		await fill(findField, "rose from 980 USD (first.pdf, page 2)");
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1")`);
		assert.equal(await page('Array.from(CSS.highlights.get("conversation-current"))[0].toString()'), "rose from 980 USD (first.pdf, page 2)");
		await fill(findField, "[.*");
		await wait(`${q("in-chat-search")}.innerText.includes("No matches")`);
		await click("find-in-chat");
		await wait(`!${q("in-chat-search")}`);
		await click("reference");
		await wait(`${q("source-view")}?.innerText.includes("Page 2")`);
		assert.ok(await page('document.querySelector("[data-highlighted=true]").innerText.includes("Page 2")'));
		await capture("source");
		await page(`${q("source-view")}.querySelector("button").click()`);
		await click("compare-sources");
		await wait(q("comparison"));
		assert.ok(await page(`${q("comparison")}.querySelector("del").innerText.includes("980") && ${q("comparison")}.querySelector("ins").innerText.includes("1250")`));
		await capture("compare");
		await page(`${q("comparison")}.querySelector("button").click()`);
		await page(`${q("generated-files")}.querySelectorAll("button")[1].click()`);
		assert.equal(calls.at(-1)?.reveal, true);
		await click("regenerate");
		await wait(q("resubmit"));
		assert.equal(calls.length, 1);
		await page(`${q("resubmit")}.querySelector("button").click()`);
		console.log("PASS privacy mode, native modal focus, source passages, differences and persistent generated files");

		await fill(q("message-input"), "Keep for contracts");
		await page('document.querySelector("button[aria-label=\\"Attach files\\"]").click()');
		await wait('document.body.innerText.includes("6 KB")');
		await open("Misplaced");
		await wait(`${q("file-problems")}?.innerText.includes("No save recorded for out/terms.json.")`);
		assert.ok(await page(`${q("generated-files")}.innerText.includes(${JSON.stringify(join("archive", "terms.json"))})`));
		assert.ok(!await page('document.body.innerText.includes("Saved to out/terms.json.")'));
		await capture("misplaced");
		console.log("PASS a confirmed save to the wrong folder shows its real location and flags the missing destination");
		await open("Declined");
		await wait(`${q("file-problems")}?.innerText.includes("Save declined for brief.txt")`);
		assert.ok(await page(`${q("file-problems")}.innerText.includes("No save recorded for totals.csv")`));
		assert.ok(!await page(q("generated-files")));
		assert.ok(!await page('document.body.innerText.includes("I saved everything.")'));
		await capture("denied");
		await click("find-in-chat");
		await wait(q("in-chat-search"));
		await fill(findField, "saved everything");
		await wait(`${q("in-chat-search")}.innerText.includes("No matches")`);
		await page(`${q("unconfirmed-reply")}.querySelector("summary").click()`);
		await wait('document.body.innerText.includes("I saved everything.")');
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1")`);
		await click("find-in-chat");
		console.log("PASS literal search spans Markdown and citations, and follows the visibility of disputed replies");
		await open("Interrupted");
		assert.equal(await page(`${q("message-input")}.value`), "");
		assert.ok(!await page('document.body.innerText.includes("confidential")'));
		assert.ok(!await page(q("generated-files")));
		await wait(`${q("thread")}.innerText.includes("unconfirmed")`);
		await click("retry");
		await wait(q("resubmit"));
		await page(`${q("resubmit")}.querySelector("button").click()`);
		await fill(q("message-input"), "Other draft");
		await open("Contracts");
		await wait(`${q("message-input")}.value === "Keep for contracts" && document.body.innerText.includes("confidential")`);
		await fill(q("message-input"), "deliberate failure");
		await click("send");
		await wait(`${q("message-input")}.value === "deliberate failure" && document.body.innerText.includes("6 KB")`);
		await open("Interrupted");
		assert.equal(await page(`${q("message-input")}.value`), "Other draft");
		await click("edit-message");
		await wait(q("resubmit"));
		await fill(`${q("resubmit")}.querySelector("textarea")`, "Different request");
		await click("resubmit-send");
		await wait(`!${q("resubmit")}`);
		assert.equal(calls.at(-1).text, "Different request");
		assert.equal(await page(`${q("message-input")}.value`), "Other draft");
		console.log("PASS draft and attachment isolation, failed send recovery, interrupted writes and resubmission");

		await fill(q("chat-search"), "980");
		await wait('document.querySelectorAll("[data-testid=chat-item]").length === 1 && document.body.innerText.includes("annual fee 980")');
		await page(`${q("chat-open")}.focus()`);
		await wait('document.querySelector("[title=\\"Rename chat\\"]").offsetParent !== null');
		await page('document.querySelector("[title=\\"Pin chat\\"]").click()');
		await wait('document.querySelector("[data-pinned=true]")');
		await click("group-by-workspace");
		await fill(q("chat-search"), "");
		await open("Journal");
		await wait(q("earlier"));
		await page(`${q("thread")}.parentElement.scrollTop = 0`);
		await wait(q("jump-to-bottom"));
		await click("jump-to-bottom");
		await click("find-in-chat");
		await wait(q("in-chat-search"));
		await fill(`${q("in-chat-search")}.querySelector("input")`, "Ancient");
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1") && !${q("earlier")}`);
		assert.equal(await page('CSS.highlights.get("conversation-current")?.size'), 1);
		await capture("history");
		await open("Interrupted");
		await wait(`${q("message-input")}.value === "Other draft"`);
		view.send("desk:status", { phase: "checking" });
		await wait(`!${q("message-input")}`);
		foreground = "fresh";
		view.send("desk:chats", chats());
		view.send("desk:status", { phase: "ready", model });
		await wait(`${q("message-input")}?.value === "Other draft" && ${q("file-problems")}?.innerText.includes("unsaved.txt")`);
		assert.equal(foreground, "Interrupted");
		console.log("PASS saved chat and draft recovery after a model restart");
		foreground = undefined;
		view.send("desk:chats", chats());
		await click("reopen-stopped");
		await wait(`${q("message-input")}?.value === "Other draft"`);
		assert.equal(foreground, "Interrupted");
		console.log("PASS reopen stopped agent with saved chat and draft intact");
		view.send("desk:status", { phase: "error", message: "Model could not load." });
		await wait(q("model-recovery"));
		await wait(`${q("other-model")}?.innerText.includes("Compact")`);
		view.send("desk:status", { phase: "needs-model", model, remainingBytes: 1e9, freeDiskBytes: 5 });
		await wait(q("refresh-disk"));
		assert.ok(await page('Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Download model").disabled'));
		assert.deepEqual(errors, []);
		console.log("PASS model library, disabled active removal, smaller model recovery and disk-space recheck");
		console.log("PASS content search, keyboard row controls, pins, grouping, jump to bottom and in-chat search across pages");
		win.destroy();
		app.exit(0);
	}).catch((error) => { console.error(error); app.exit(1); });
}
