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
	const { app, BrowserWindow, ipcMain, nativeTheme } = electron;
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
		const press = (key) => page(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:${JSON.stringify(key)}, cancelable:true, bubbles:true}))`);
		const fill = (selector, value) => page(`(() => {
			const field = ${selector};
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, ${JSON.stringify(value)});
			field.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		const capture = async (name) => {
			if (!process.env.INHOUSE_SMOKE_OUT) return;
			mkdirSync(process.env.INHOUSE_SMOKE_OUT, { recursive: true });
			await new Promise((done) => setTimeout(done, 300));
			await page('Promise.allSettled(Array.from(document.querySelectorAll("dialog[open]")).flatMap(dialog => dialog.getAnimations().map(a => a.finished))).then(() => true)');
			const image = await view.capturePage();
			writeFileSync(join(process.env.INHOUSE_SMOKE_OUT, `${name}.png`), image.toPNG());
		};
		const size = async (width, height) => {
			win.setContentSize(width, height);
			await wait(`innerWidth === ${width} && innerHeight === ${height}`);
		};
		const fits = async (...ids) => {
			for (const id of ids) {
				const widths = await page(`[${q(id)}.clientWidth, ${q(id)}.scrollWidth]`);
				assert.ok(widths[0] > 0 && widths[1] <= widths[0] + 1, `${id} overflowed: ${widths[1]}px in ${widths[0]}px`);
			}
		};
		nativeTheme.themeSource = "dark";
		const mock = (name, callback) => ipcMain.handle(`desk:${name}`, (_event, ...args) => callback(...args));
		const workspace = join(process.env.INHOUSE_TEST_PROFILE, "Shared");
		const attachment = join(workspace, "confidential.txt");
		const model = { id: "demo", name: "Demo", description: "For testing", trait: "Smart", downloadBytes: 1200000000, contextWindow: 8192, installed: true, minRamGb: 8, localBytes: 1200000000, sharedBytes: 0, remainingBytes: 0, vision: true, tokensPerSecond: 34 };
		const settings = { workspace, web: false, autoUpdates: false, theme: "system", fullAccess: false, rememberFullAccess: false, model: "demo" };
		const saved = ["Contracts", "Interrupted", "Journal", "Declined", "Misplaced", "Workbook", "Activity", "Archive", "Online", "Citations", "Versions", "Unparsed", "Partial", "Ledger", "Revisions", "Booklet", "Conditional"].map((title, index) => ({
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
			call("write", "save", "changes.docx"), result("save", "Saved", { verified: true, bytes: 39103, verification: "Checked" }),
			answer("The annual fee rose from **980 USD** (first.pdf, page 2) to **1,250 USD** (amended.md:1). Notice stayed at 28 days."),
		];
		const journal = Array.from({ length: 24 }, (_, i) => [user(`Question ${i}`), answer(`Reply ${i}`)]).flat();
		const longRow = Array.from({ length: 52 }, (_, i) => `${i >= 26 ? "A" : ""}${String.fromCharCode(65 + i % 26)}8: ${i + 1}`).join(" | ");
		const booklet = "computer-science-final-exam-question-booklet-4.pdf";
		const history = {
			Booklet: { messages: [
				user("Summarise the attached question booklet."),
				...Array.from({ length: 10 }, (_, index) => {
					const start = index * 4 + 1;
					const id = `pages-${start}`;
					const range = index < 6 ? "1-25 of 40. Continue with page=26." : "26-40 of 40.";
					const warning = `PDF pages ${range} Excerpt only · lines ${start}–${start + 3} of 926.`;
					return [call("read", id, booklet), result(id, Array.from({ length: 4 }, (_, i) =>
						`${start + i}│## Page ${start + i}`).join("\n"), { warning })];
				}).flat(),
				answer("The booklet contains exam instructions, programming questions and a reference appendix (page 39)."),
			] },
			Contracts: { messages: contracts },
			Revisions: { messages: [
				user("Review the quotes and save a summary in each folder."),
				...["2025/quote.pdf", "notes.md", "fees.csv", "terms.txt", "2026/quote.pdf"].flatMap((path, i) =>
					[call("read", `read-${i}`, path), result(`read-${i}`, `1│Source ${i + 1}`)]),
				...["2025", "2026"].flatMap((folder) =>
					[call("write", folder, `${folder}/summary.pdf`), result(folder, "Saved", { verified: true, bytes: 4096 })]),
				answer("I saved both summaries."),
			] },
			Ledger: { messages: [
				user("Check the net amount and the last week in the ledger."),
				call("read", "ledger", "ledger.xlsx"),
				result("ledger", `1│## Sheet: Payouts\n2│A1: Invoice | B1: Discount | C1: Net\n3│A2: 1032 | C2: 850\n4│## Sheet: Weeks\n5│${longRow}`),
				answer("The net amount is 850 (Payouts!C2). The last week is 52 (Weeks!AZ8)."),
			] },
			Versions: { messages: [
				user("Save the initial reports."),
				call("write", "initial", "monthly.docx"), result("initial", "Saved", { verified: true, bytes: 27841 }),
				call("write", "detail", "drafts/notes.txt"), result("detail", "Saved", { verified: true, bytes: 56 }),
				answer("Saved both reports."),
				user("Update the monthly report and delete the drafts folder."),
				call("write", "new", "monthly.docx"), result("new", "Saved", { verified: true, bytes: 29124 }),
				call("delete", "folder", "drafts"), result("folder", "Moved", { verified: true }),
				answer("Updated the report and moved the drafts to the Trash."),
			] },
			Citations: { messages: [
				user("Which pages were used for the estimate?"),
				call("read", "agreement", "agreement.pdf"), result("agreement", "1│## Page 1\n2│Summary\n3│## Page 2\n4│Price: 100"),
				call("read", "draft", "draft.pdf"), result("draft", "1│## Page 1\n2│Price: 80"),
				answer("**agreement.pdf**, pages 1–2\n\n**draft.pdf**, page 2\n\n**unread.pdf**, page 2\n\nunread/agreement.pdf:2\n\n| agreement.pdf | draft.pdf |\n| --- | --- |\n| p. 2 | p. 2 |"),
			] },
			Online: { messages: [
				user("What is the current delivery window?"),
				{ role: "assistant", content: [{ type: "toolCall", name: "search", id: "lookup", arguments: { query: "Harbor delivery schedule" } }] },
				result("lookup", "Results", { hits: [
					{ title: "Harbor service bulletin", url: "https://harbor.example/schedule" },
					{ title: "Last season’s notice", url: "https://other.example/archive" },
					{ title: "Not a web page", url: "file:///tmp/hidden" },
				] }),
				call("read", "schedule", "https://harbor.example/schedule"),
				result("schedule", "Source: https://harbor.example/updates/current\n\n1│Delivery service bulletin\n2│Window: 09:00–12:00\n\n[Showing lines 1-2 of 2.]"),
				answer("Deliveries arrive between **09:00 and noon** (line 2)."),
			] },
			Activity: { messages: [user("Which document is current?"), answer("The signed copy is current.")] },
			Workbook: { messages: [
				user(`Attached files:\n- ${join(workspace, "sales.xlsx")}\n\nCalculate the shipment total and save both reports.`),
				{ role: "assistant", content: [{ type: "toolCall", name: "read", id: "sales", arguments: { file: "sales.xlsx" } }] },
				result("sales", "Source: sales.xlsx\n\n1│## Sheet: Shipments\n2│A1: Units | B1: Price | C1: Rebate\n3│A2: 24 | B2: 125 | C2: 80\n\n[Showing lines 1-3 of 22.]"),
				{ role: "assistant", content: [{ type: "toolCall", id: "sum", name: "calculate", arguments: { expression: "24 * 125 - 80" } }] },
				result("sum", "2920", { value: 2920 }),
				call("write", "workbook", "results/2026-11-summary-for-the-quarterly-operations-and-logistics-review.xlsx"),
				result("workbook", "Saved", { verified: true, bytes: 6400 }),
				call("write", "pdf", "results/Report.pdf"), result("pdf", "Saved", { verified: true, bytes: 170001 }),
				answer("The total is **$2,920**, based on 24 units at $125 (Shipments!B2) less the $80 rebate."),
			] },
			Archive: { messages: [
				user("Summarize the log and save an archive."),
				call("read", "log", "archive.log"), result("log", Array.from({ length: 480 }, (_, i) => `${i + 1}│Activity entry ${i + 1}`).join("\n")),
				call("write", "temporary", "draft.txt"), result("temporary", "Saved", { verified: true }),
				call("delete", "trash", "draft.txt"), result("trash", "Deleted"),
				call("write", "archive", "records.bin"), result("archive", "Saved", { verified: true, bytes: 40 }),
				answer("See archive.log#L250-L252. The rest of the record was not needed."),
			] },
			Interrupted: { messages: [user("Save the revised version."), call("write", "unfinished", "unsaved.txt")] },
			Unparsed: { messages: [user("Check the schedule."), answer("<tool_call>read<arg_key>path</arg_key>private-name</tool_call>")] },
			Journal: { messages: journal, before: "entry" },
			Conditional: { messages: [
				user("Create report.pdf only if there are errors. Otherwise just say All clear."),
				call("read", "items", "items.csv"), result("items", "1│No errors"),
				answer("All clear."),
			] },
			Misplaced: { messages: [
				user("Write out/terms.json."),
				call("write", "misplaced", "archive/terms.json"),
				result("misplaced", "Saved", { verified: true, path: join(workspace, "archive", "terms.json") }),
				answer("Saved to out/terms.json."),
			] },
			Partial: { messages: [
				user("Create report.pdf and data.xlsx."),
				call("write", "report", "report.pdf"), result("report", "Saved", { verified: true, bytes: 14021 }),
				call("write", "sheet-error", "data.xlsx"),
				{ ...result("sheet-error", "Could not save."), isError: true, toolName: "write" },
				answer("Both files are ready."),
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
		let copied;
		mock("copy-text", (text) => { copied = text; });
		mock("file-info", (files) => files.map((path) => ({ path, bytes: 5500 })));
		mock("open-file", (path, reveal) => {
			calls.push({ path, reveal });
			if (path.endsWith("Report.pdf") && !reveal) throw new Error("Simulated missing file");
		});
		mock("answer-dialog", (id, request, response) => calls.push({ id, request, response }));
		mock("set-web", (value) => { settings.web = value; view.send("desk:settings", settings); });
		mock("set-theme", (value) => { settings.theme = value; view.send("desk:settings", settings); });
		mock("prompt", (id, text, files) => {
			calls.push({ id, text, files });
			if (id === "Activity") return;
			if (text === "deliberate failure") throw new Error("Simulated send failure");
			view.send("desk:agent-event", { chatId: id, event: { type: "agent_settled" } });
		});
		await win.loadFile(join(root, "renderer", "index.html"));
		await wait(q("message-input"));
		await wait(q("starters"));
		const needsModel = { phase: "needs-model", model, remainingBytes: model.downloadBytes, freeDiskBytes: 23000000000 };
		view.send("desk:status", needsModel);
		await wait('document.querySelector("[data-phase=needs-model]") && document.querySelector("[data-testid=other-model]")');
		assert.equal(await page(`${q("download-model")}.textContent`), "Download model");
		assert.ok(!await page(`${q("download-model")}.disabled`));
		await capture("setup");
		view.send("desk:status", { ...needsModel, freeDiskBytes: 0 });
		await wait('document.querySelector("[data-phase=needs-model] button:disabled")');
		view.send("desk:status", { phase: "downloading", model, receivedBytes: 300000000, totalBytes: model.downloadBytes, bytesPerSecond: 4000000 });
		await wait('document.querySelector("[data-phase=downloading] progress")?.position === 0.25');
		await capture("download");
		view.send("desk:status", { phase: "ready", model });
		await wait(q("starters"));
		console.log("PASS first-run layout, insufficient storage and progress states with local UI fixtures");
		await fits("starters", "composer", "sidebar");
		await capture("home");
		await page(`${q("starters")}.querySelector('[aria-label="Find a file"]').click()`);
		await wait(`${q("message-input")}.value.startsWith("Find a file in the shared folder")`);
		await fill(q("message-input"), "");
		await size(640, 480);
		await fits("starters", "composer", "sidebar");
		await wait(`new Set(Array.from(${q("starters")}.querySelectorAll("button"), el => el.offsetTop)).size === 1`);
		assert.equal(await page(`getComputedStyle(${q("message-input")}).fieldSizing`), "content");
		await capture("home-narrow");
		view.send("desk:chats", { ...chats(), foregroundCwd: join(workspace, "International customer contracts and addenda for the upcoming financial year") });
		view.send("desk:settings", { ...settings, fullAccess: true });
		view.send("desk:status", { phase: "ready", model: { ...model, name: "Long model name for a small window" } });
		await wait(`${q("full-access")} && ${q("project-button")}.innerText.includes("International") && ${q("model-button")}.innerText.includes("Long model")`);
		await fits("workspace-bar");
		assert.ok(await page(`${q("project-button")}.getBoundingClientRect().right <= ${q("full-access")}.getBoundingClientRect().left &&
			${q("full-access")}.getBoundingClientRect().right <= ${q("model-button")}.getBoundingClientRect().left`));
		await capture("home-long");
		view.send("desk:chats", chats());
		view.send("desk:settings", settings);
		view.send("desk:status", { phase: "ready", model });
		await wait(`!${q("full-access")} && ${q("project-button")}.innerText.includes("Shared")`);
		await fill(q("message-input"), "A long draft\n".repeat(22));
		await wait(`${q("message-input")}.scrollHeight > ${q("message-input")}.clientHeight && ${q("message-input")}.clientHeight > 90`);
		await fill(q("message-input"), "");
		await wait(`${q("message-input")}.clientHeight < 60`);
		for (const kind of ["model", "project"]) {
			const trigger = q(`${kind}-button`);
			const menu = q(`${kind}-menu`);
			await wait(trigger);
			await page(`${trigger}.focus(); ${trigger}.click()`);
			await wait(menu);
			await press("ArrowDown");
			await wait(`document.activeElement === ${menu}.querySelector("button")`);
			await press("End");
			await wait(`document.activeElement === [...${menu}.querySelectorAll("button")].at(-1)`);
			await fits(`${kind}-menu`);
			assert.ok(await page(`${menu}.getBoundingClientRect().bottom <= innerHeight && ${menu}.getBoundingClientRect().top >= 0`));
			await capture(`narrow-${kind}-menu`);
			await press("Escape");
			await wait(`!${menu} && document.activeElement === ${trigger}`);
		}
		await click("settings-button");
		await wait(q("theme-system"));
		await fits("settings-panel", "theme-switch");
		await capture("settings-narrow");
		await page(`${q("theme-system")}.focus()`);
		await press("ArrowLeft");
		await wait(`document.activeElement === ${q("theme-dark")} && ${q("theme-dark")}.getAttribute("aria-checked") === "true"`);
		await press("ArrowRight");
		await wait(`${q("theme-system")}.getAttribute("aria-checked") === "true"`);
		await press("Escape");
		await wait(`!${q("settings-panel")} && document.activeElement === ${q("settings-button")}`);
		console.log("PASS compact folder and model menus, appearance arrows and keyboard focus on dismissal");
		await size(1080, 780);
		await click("group-by-workspace");
		await wait(`${q("group-by-workspace")}.getAttribute("aria-pressed") === "true" && ${q("sidebar")}.querySelector("h2").innerText === "Shared"`);
		await click("group-by-date");
		await wait(`${q("group-by-date")}.getAttribute("aria-pressed") === "true"`);
		await page('window.dispatchEvent(new KeyboardEvent("keydown", {key:"b", metaKey:true}))');
		await wait(`${q("sidebar-wrap")}.getBoundingClientRect().width === 0`);
		await page('window.dispatchEvent(new KeyboardEvent("keydown", {key:"k", metaKey:true}))');
		await wait(`document.activeElement === ${q("chat-search")} && ${q("sidebar-wrap")}.getBoundingClientRect().width > 260`);
		await fill(q("chat-search"), "contract");
		await page(`${q("chat-search")}.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}))`);
		await wait(`!${q("chat-search")}.value`);
		console.log("PASS starter actions, compact layout, grouping, and keyboard history search from the collapsed sidebar");
		assert.equal(await page(`${q("search-toggle")}.innerText.trim()`), "Local only");
		await click("search-toggle");
		await wait(`${q("search-toggle")}.innerText.includes("Web enabled")`);
		await click("search-toggle");
		await click("help-button");
		await wait('document.querySelector("dialog:modal")?.contains(document.activeElement)');
		assert.ok(await page(`${q("help-panel")}.innerText.includes("⌘K")`));
		await capture("help");
		await page(`${q("message-input")}.focus()`);
		assert.ok(await page('document.querySelector("dialog:modal").contains(document.activeElement)'));
		await click("help-close");
		await click("settings-button");
		await capture("settings");
		await click("manage-updates");
		await wait(q("auto-updates"));
		assert.equal(await page(`${q("auto-updates")}.checked`), false);
		await click("check-updates");
		await click("download-update");
		await wait(q("install-update"));
		await capture("update");
		await page(`${q("updates-panel")}.querySelector("button").click()`);
		await wait(q("update-ready"));
		await click("settings-button");
		await click("manage-models");
		await wait(`${q("models")}?.innerText.includes("34 tokens/s")`);
		await page(`Array.from(${q("models")}.querySelectorAll("button")).find((button) => button.textContent === "Verify").click()`);
		await wait(`${q("models")}.innerText.includes("catalog checksums")`);
		assert.ok(await page(`Array.from(${q("models")}.querySelectorAll("button")).find((button) => button.textContent === "Remove").disabled`));
		await capture("models");
		await size(640, 480);
		await page(`[...${q("models")}.querySelectorAll("[data-testid=model-library-item]")].at(-1).scrollIntoView({block:"end"})`);
		await fits("models");
		assert.ok(await page(`${q("models")}.querySelector("button").getBoundingClientRect().top >= ${q("models")}.getBoundingClientRect().top`));
		await capture("narrow-models");
		await size(1080, 780);
		await page(`${q("models")}.querySelector("button").click()`);
		await wait(`document.activeElement === ${q("settings-button")}`);
		await open("Contracts");
		await wait(q("generated-files"));
		assert.equal(await page(`${q("context")}.querySelector("meter").value`), 800);
		await wait(`document.querySelectorAll("[data-testid=reference]").length === 2`);
		assert.equal(await page('document.querySelectorAll("[data-testid=reference]")[1].innerText'), "amended.md:1");
		for (const [id, name] of [["find-in-chat", "Find in this chat"], ["regenerate", "Regenerate"], ["edit-message", "Edit message"]]) {
			assert.equal(await page(`${q(id)}.getAttribute("aria-label")`), name);
			assert.equal(await page(`${q(id)}.innerText.trim()`), "");
			assert.ok(await page(`${q(id)}.querySelector("svg[aria-hidden=true]") && ${q(id)}.title.toLowerCase().includes(${JSON.stringify(name.toLowerCase())})`));
		}
		await capture("contract");
		const excerpts = await page('Array.from(document.querySelectorAll("[data-testid=source-passage]"), el => el.getAttribute("aria-label"))');
		assert.deepEqual(excerpts, ["View excerpts from first.pdf, Page 2, OCR", "View excerpts from amended.md, Lines 1–2"]);
		await page('document.querySelectorAll("[data-testid=source-passage]")[1].click()');
		await wait(`${q("copy-excerpt")}?.title === "Copy excerpt"`);
		assert.ok(!await page(`${q("source-lines")}.querySelector("[data-highlighted=true]")`));
		await click("copy-excerpt");
		await wait(`${q("copy-excerpt")}.title === "Copied"`);
		assert.equal(copied, "Annual fee: 1250 USD\nNotice: 28 days");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		console.log("PASS source cards show recorded locations and copy the whole excerpt without implying a citation");
		await wait(`${q("steps-toggle")}.innerText.includes("Read 2 files") && ${q("generated-files")}.innerText.includes("39 KB")`);
		const threadBounds = () => page(`[${q("thread")}.getBoundingClientRect().left, ${q("thread")}.getBoundingClientRect().right]`);
		const beforeActivity = await threadBounds();
		await click("steps-toggle");
		await wait(`${q("steps")}.dataset.folded === "false"`);
		assert.ok(await page(`!document.getElementById(${q("steps-toggle")}.getAttribute("aria-controls")).inert`));
		assert.ok(await page(`${q("steps")}.innerText.includes("first.pdf · Page 2") && ${q("steps")}.innerText.includes("amended.md · Lines 1–2")`));
		await capture("steps");
		await page(`Promise.all(${q("steps")}.getAnimations({subtree:true}).map(a => a.finished)).then(() => true)`);
		assert.deepEqual(await threadBounds(), beforeActivity, "Expanding activity must not shift the conversation when the scrollbar appears");
		await click("step-source");
		await wait(`${q("source-lines")}?.querySelectorAll("[data-highlighted=true]").length === 3`);
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await click("steps-toggle");
		await wait(`${q("steps")}.querySelector("[inert]")`);
		await click("find-in-chat");
		await wait(q("in-chat-search"));
		assert.equal(await page(`${q("find-in-chat")}.getAttribute("aria-expanded")`), "true");
		const findField = `${q("in-chat-search")}.querySelector("input")`;
		await fill(findField, "rose from 980 USD (first.pdf, page 2)");
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1")`);
		assert.equal(await page('Array.from(CSS.highlights.get("conversation-current"))[0].toString()'), "rose from 980 USD (first.pdf, page 2)");
		await fill(findField, "[.*");
		await wait(`${q("in-chat-search")}.innerText.includes("No matches")`);
		await click("find-in-chat");
		await wait(`!${q("in-chat-search")}`);
		assert.equal(await page(`${q("find-in-chat")}.getAttribute("aria-expanded")`), "false");
		assert.ok(await page(`document.activeElement === ${q("message-input")}`));
		await page('window.dispatchEvent(new KeyboardEvent("keydown", {key:"f", metaKey:true}))');
		await wait(`document.activeElement === ${findField}`);
		await fill(findField, "fee");
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1")`);
		await page(`${q("in-chat-search")}.querySelector('[aria-label="Next match"]').focus()`);
		await press("Escape");
		await wait(`!${q("in-chat-search")} && document.activeElement === ${q("message-input")}`);
		console.log("PASS icon-only actions have accessible names, and keyboard search restores focus");
		await page(`${q("reference")}.focus()`);
		await click("reference");
		await wait(`${q("source-view")}?.innerText.includes("Page 2")`);
		assert.ok(await page('document.querySelector("[data-highlighted=true]").innerText.includes("Page 2")'));
		await capture("source");
		await click("copy-excerpt");
		await wait(`${q("copy-excerpt")}.title === "Copied"`);
		assert.equal(copied, "Page 2 (OCR)\nAnnual fee: 980 USD\nNotice: 28 days");
		await page(`${q("source-view")}.querySelector('[aria-label="Close"]').click()`);
		await wait(`document.activeElement === ${q("reference")}`);
		await click("compare-sources");
		await wait(q("comparison"));
		assert.ok(await page(`${q("comparison")}.querySelector("del").innerText.includes("980") && ${q("comparison")}.querySelector("ins").innerText.includes("1250")`));
		await capture("compare");
		await click("changes-only");
		await wait(`!${q("comparison")}.querySelector("[data-change=same]")`);
		await click("swap-files");
		await wait(`${q("comparison")}.querySelector("ins").innerText.includes("980")`);
		await fits("comparison", "comparison-lines");
		await page(`${q("comparison")}.querySelector("button").click()`);
		await page(`${q("generated-files")}.querySelectorAll("button")[1].click()`);
		assert.equal(calls.at(-1)?.reveal, true);
		await click("regenerate");
		await wait(q("resubmit"));
		assert.equal(calls.length, 1);
		await page(`${q("resubmit")}.querySelector("button").click()`);
		console.log("PASS privacy mode, native modal focus, source passages, differences and persistent generated files");

		await open("Unparsed");
		await wait(q("retry"));
		assert.match(await page("document.body.innerText"), /tool request the app couldn’t run/);
		assert.doesNotMatch(await page("document.body.innerText"), /tool_call|private-name/);
		assert.ok(!await page(`${q("tool-step")} || ${q("generated-files")}`));
		console.log("PASS unparsed tool requests have an explanation and retry action without a false receipt");

		await open("Online");
		await wait(`${q("source-passage")}?.innerText.includes("harbor.example/updates/current")`);
		assert.equal(await page('document.querySelectorAll("[data-testid=source-passage]").length'), 1);
		await click("steps-toggle");
		await wait(q("search-results"));
		await page(`${q("search-results")}.querySelector("summary").click()`);
		assert.deepEqual(await page(`Array.from(${q("search-results")}.querySelectorAll("a"), a => a.href)`),
			["https://harbor.example/schedule", "https://other.example/archive"]);
		assert.ok(!await page(`${q("evidence")}.innerText.includes("other.example")`));
		await capture("online");
		await click("reference");
		await wait(`${q("open-page")}?.href === "https://harbor.example/updates/current"`);
		assert.ok(await page(`${q("source-lines")}.querySelector("[data-highlighted=true]").innerText.includes("09:00")`));
		assert.ok(!await page(`${q("source-view")}.querySelector("[data-testid=reveal-file], [data-testid=open-file]")`));
		await capture("web-excerpt");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		assert.equal(calls.length, 1);
		console.log("PASS unopened results stay in search activity and read pages show recorded excerpts without invoking file actions");

		await open("Citations");
		await wait(q("reference"));
		assert.deepEqual(await page('Array.from(document.querySelectorAll("[data-testid=reference]"), link => [link.innerText, link.title])'), [
			["pages 1–2", "Show passage in agreement.pdf"], ["p. 2", "Show passage in agreement.pdf"],
		]);
		await click("reference");
		await wait(`${q("source-lines")}?.querySelectorAll("[data-highlighted=true]").length === 4`);
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		console.log("PASS inline formatting, column headings and page ranges preserve the correct source or leave the reference plain");

		await open("Versions");
		await wait('document.querySelectorAll("[data-testid=later-change]").length === 2');
		assert.match(await page('document.querySelectorAll("[data-testid=steps-toggle]")[1].innerText'), /Saved 1 file · Moved 1 item to Trash/);
		await click("steps-toggle");
		assert.ok(await page(`${q("generated-files")}.innerText.includes("Replaced later") && ${q("generated-files")}.innerText.includes("Later moved to Trash")`));
		assert.equal(await page(`${q("generated-files")}.querySelectorAll("button").length`), 0);
		assert.equal(await page(`${q("steps")}.querySelectorAll("button[aria-label^=Open]").length`), 0);
		assert.equal(await page('document.querySelectorAll("[data-testid=open-file]").length'), 1);
		await capture("versions");
		console.log("PASS historical receipts do not offer to open newer versions or items in folders moved later");

		nativeTheme.themeSource = "light";
		await open("Booklet");
		await wait(`${q("source-passage")}?.innerText.includes("40 pages")`);
		assert.equal(await page('document.querySelectorAll("[data-testid=source-passage]").length'), 1);
		assert.equal(await page('document.querySelectorAll("[data-testid=source-partial]").length'), 1);
		assert.doesNotMatch(await page(`${q("evidence")}.innerText`), /Continue with|page=|926|Excerpt only · lines/);
		assert.equal(await page(`${q("source-passage")}.clientWidth`), await page(`${q("evidence")}.clientWidth - 2`));
		await capture("booklet");
		await click("source-passage");
		await wait(q("source-view"));
		assert.doesNotMatch(await page(`${q("source-view")}.innerText`), /Continue with|page=|926/);
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		console.log("PASS ten old PDF reads fold into one full-width card without paging instructions");
		await open("Workbook");
		await wait('matchMedia("(prefers-color-scheme: light)").matches');
		await wait(`${q("source-partial")}?.innerText.includes("Excerpts only")`);
		assert.equal(await page('document.querySelectorAll("[data-testid=open-file]").length'), 2);
		await capture("workbook");
		await click("reference");
		await wait(`${q("cited-cell")}?.innerText === "B2: 125"`);
		assert.ok(await page(`${q("source-passage")}.innerText.includes("Sheet · Shipments")`));
		await capture("cell");
		assert.equal(await page(`${q("copy-excerpt")}.title`), "Copy cell value");
		await click("copy-excerpt");
		await wait(`${q("copy-excerpt")}.title === "Copied"`);
		assert.equal(copied, "125", "Copying a cell must omit the address and adjacent columns");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await page(`${q("work-record")}.querySelector("button").click()`);
		await wait(`${q("calculation")}?.innerText.includes("2920")`);
		assert.equal(await page(`${q("value-group")}.innerText.split("sales.xlsx").length`), 2, "One filename per source");
		assert.equal(await page(`${q("value-source")}.innerText`), "Shipments!A1");
		await capture("values");
		await click("value-source");
		await wait(`${q("cited-cell")}?.innerText === "A1: Units"`);
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await size(640, 480);
		await fits("thread", "evidence", "generated-files", "work-record", "turn");
		await click("find-in-chat");
		await wait(q("in-chat-search"));
		await fill(findField, "24");
		await wait(`${q("in-chat-search")}.innerText.includes("1 / 1")`);
		await fits("in-chat-search");
		await capture("narrow-find");
		await wait(`${q("jump-to-bottom")}`);
		assert.ok(await page(`(() => {
			const action = ${q("reveal-file")};
			const box = action.getBoundingClientRect();
			const jump = ${q("jump-to-bottom")}.getBoundingClientRect();
			const pane = ${q("thread")}.parentElement.getBoundingClientRect();
			if (jump.bottom > pane.top) return false;
			const y = pane.bottom - 30;
			${q("thread")}.parentElement.scrollTop += box.top + box.height / 2 - y;
			return action.contains(document.elementFromPoint(box.left + box.width / 2, y));
		})()`), "Jump to latest must leave the file action clickable at the bottom of a narrow chat");
		await page(`${q("jump-to-bottom")}.focus()`);
		await click("jump-to-bottom");
		await wait(`!${q("jump-to-bottom")} && document.activeElement === ${findField}`);
		await page(`${q("in-chat-search")}.querySelector('[aria-label="Close search"]').click()`);
		await wait(`!${q("in-chat-search")}`);
		await page(`${q("generated-files")}.scrollIntoView({block:"start"})`);
		await capture("narrow-files");
		assert.deepEqual(await page(`[window.scrollY, ${q("sidebar")}.getBoundingClientRect().top, ${q("sidebar")}.getBoundingClientRect().bottom - innerHeight]`),
			[0, 0, 0], "Bringing a file into view must scroll only the conversation");
		await click("reference");
		await wait(q("cited-cell"));
		await fits("source-view", "source-lines");
		await capture("narrow-cell");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await page(`${q("generated-files")}.querySelectorAll("[data-testid=open-file]")[1].click()`);
		await wait(`${q("generated-files")}.querySelector("[role=alert]")?.innerText.includes("may have moved")`);
		await fits("generated-files");
		await page(`${q("generated-files")}.querySelectorAll("[data-testid=reveal-file]")[1].click()`);
		await wait(`!${q("generated-files")}.querySelector("[role=alert]")`);
		assert.ok(calls.at(-1).reveal && calls.at(-1).path.endsWith("Report.pdf"));
		await open("Ledger");
		await click("reference");
		await wait(`${q("cited-cell")}?.innerText === "C2: 850"`);
		assert.equal(await page(`${q("cited-cell")}.getBoundingClientRect().left`),
			await page(`Array.from(${q("source-lines")}.querySelectorAll("span")).find(el => el.innerText === "C1").parentElement.getBoundingClientRect().left`),
			"Missing cells must not shift a net amount under the discount column");
		await capture("sparse-sheet");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await page('document.querySelectorAll("[data-testid=reference]")[1].click()');
		await wait(`${q("cited-cell")}?.innerText === "AZ8: 52"`);
		await fits("source-view", "source-lines");
		assert.ok(await page(`${q("cited-cell")}.getBoundingClientRect().bottom <= ${q("source-lines")}.getBoundingClientRect().bottom &&
			${q("cited-cell")}.getBoundingClientRect().top >= ${q("source-lines")}.getBoundingClientRect().top`), "A citation near the end of a wrapped row should be visible on opening");
		await capture("wide-sheet");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		console.log("PASS sparse spreadsheet columns stay aligned and long rows open at the cited cell");
		await open("Revisions");
		await wait(`${q("toggle-sources")}?.textContent === "Show 1 more source"`);
		const cards = 'document.querySelectorAll("[data-testid=source-passage]")';
		assert.equal(await page(`${cards}.length`), 4);
		assert.deepEqual(await page('Array.from(document.querySelectorAll("[data-testid=open-file]"), b => b.getAttribute("aria-label"))'),
			["2025", "2026"].map((year) => `Open · ${join(year, "summary.pdf")}`));
		await page(`${q("toggle-sources")}.focus()`);
		await click("toggle-sources");
		await wait(`${cards}.length === 5 && document.activeElement === ${cards}[4]`);
		await fits("thread", "evidence", "generated-files");
		assert.ok(await page(`${cards}[0].innerText.includes("2025/quote.pdf") && ${cards}[4].innerText.includes("2026/quote.pdf")`));
		await capture("many-sources");
		await page("document.activeElement.click()");
		await wait(`${q("source-lines")}?.innerText.includes("Source 5")`);
		assert.equal(await page(`${q("source-view")}.querySelector('[data-testid="open-file"]').getAttribute("aria-label")`), "Open original · 2026/quote.pdf");
		await page(`${q("source-view")}.requestClose()`);
		await wait(`document.activeElement === ${cards}[4]`);
		await click("toggle-sources");
		await wait(`${cards}.length === 4 && ${q("toggle-sources")}.getAttribute("aria-expanded") === "false"`);
		console.log("PASS large source lists focus the newly revealed file and duplicate filenames keep distinct labels");
		await open("Archive");
		await wait(q("generated-files"));
		assert.equal(await page(`${q("generated-files")}.querySelectorAll("button").length`), 1, "Removed files stay gone and unrecognized formats can only be revealed");
		await click("steps-toggle");
		assert.equal(await page(`${q("steps")}.querySelectorAll("button[aria-label^=Open]").length`), 0);
		assert.equal(await page(`${q("reference")}.textContent`), "archive.log#L250-L252");
		await click("reference");
		await wait(`${q("source-lines")}?.querySelectorAll("[data-highlighted=true]").length === 3`);
		await wait(`${q("source-lines")}.scrollTop > 0`);
		await page(`[...${q("source-view")}.querySelectorAll("button")].find(el=>el.textContent==="Later lines").click()`);
		await wait(`${q("source-view")}.innerText.includes("Back to citation")`);
		await page(`[...${q("source-view")}.querySelectorAll("button")].find(el=>el.textContent==="Back to citation").click()`);
		await wait(`${q("source-lines")}.querySelector("[data-highlighted=true]")?.innerText.includes("Activity entry 250")`);
		await page(`${q("source-view")}.requestClose()`);
		await wait(`!${q("source-view")}`);
		await open("Contracts");
		await click("compare-sources");
		await wait(q("comparison-lines"));
		await fits("comparison", "comparison-lines");
		await capture("narrow-compare");
		await page(`${q("comparison")}.requestClose()`);
		await wait(`!${q("comparison")}`);
		await size(1080, 748);
		await capture("light");
		console.log("PASS activity links, swapped comparisons, exact spreadsheet cells, multi-file results, line ranges and narrow light-mode layout");

		await open("Activity");
		await fill(q("message-input"), "Check the total and replace report.pdf.");
		await click("send");
		await wait(q("stop"));
		const event = (event) => view.send("desk:agent-event", { chatId: "Activity", event });
		event({ type: "agent_start" });
		event({ type: "tool_execution_start", toolName: "read", toolCallId: "read", args: { path: "orders.csv" } });
		event({ type: "tool_execution_end", toolName: "read", toolCallId: "read", isError: false, result: result("read", "1│Units: 24\n2│Price: 12") });
		event({ type: "tool_execution_start", toolName: "calculate", toolCallId: "math", args: { expression: "24 * 12" } });
		event({ type: "tool_execution_end", toolName: "calculate", toolCallId: "math", isError: false, result: result("math", "288", { value: 288 }) });
		event({ type: "tool_execution_start", toolName: "write", toolCallId: "save", args: { path: "report.pdf" } });
		await wait(`${q("steps")}?.innerText.includes("24 * 12 = 288") && ${q("steps")}.querySelector("[data-status=running]")`);
		assert.ok(!await page(q("generated-files")));
		await capture("working");
		await click("steps-toggle");
		await wait(`${q("steps")}.dataset.folded === "true"`);
		assert.equal(await page(`${q("steps-toggle")}.innerText.trim()`), "Saving report.pdf");
		await click("steps-toggle");
		const confirmation = { type: "extension_ui_request", method: "confirm", id: "replace", title: "Replace report.pdf?",
			message: "A file with this name already exists in Documents/Finance. Replacing it cannot be undone." };
		event(confirmation);
		await wait(q("dialog-primary"));
		assert.equal(await page(`${q("dialog-primary")}.innerText`), "Replace file");
		assert.equal(await page(`${q("dialog-cancel")}.innerText`), "Keep original");
		assert.ok(!await page(q("answer-now")));
		assert.ok(await page(`${q("steps")}.innerText.includes("Waiting for approval") && !${q("steps")}.innerText.includes("Saving report.pdf")`));
		await capture("approval");
		await size(640, 480);
		const literalTitle = `Replace **${"quarterly".repeat(18)}**.pdf?`;
		event({ ...confirmation, title: literalTitle, message: `File in ${"Finance/".repeat(40)}. Replacing it cannot be undone.` });
		await wait(`${q("dialog-title")}.innerText === ${JSON.stringify(literalTitle)}`);
		await fits("dialog", "dialog-title");
		assert.ok(await page(`${q("dialog-primary")}.getBoundingClientRect().bottom <= innerHeight && ${q("dialog-cancel")}.getBoundingClientRect().top >= 0`));
		await capture("narrow-approval");
		await fill(q("message-input"), "A very long draft\n".repeat(30));
		assert.ok(await page(`${q("dialog-title")}.getBoundingClientRect().top > 0 && ${q("stop")}.getBoundingClientRect().bottom <= innerHeight`));
		await page(`${q("confirm-body")}.scrollTop = ${q("confirm-body")}.scrollHeight`);
		assert.ok(await page(`document.getElementById("confirm-detail").getBoundingClientRect().bottom < ${q("dialog-cancel")}.getBoundingClientRect().top`));
		await fill(q("message-input"), "");
		await page(`${q("dialog")}.querySelector("button").click()`);
		await wait(`!${q("dialog")}`);
		await size(1080, 748);
		assert.deepEqual(calls.at(-1), { id: "Activity", request: "replace", response: { confirmed: false } });
		event({ type: "tool_execution_end", toolName: "write", toolCallId: "save", isError: true, result: result("save", "The user chose not to replace the existing file.") });
		event({ type: "message_start", message: { role: "assistant" } });
		event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "The total is 288. The existing file was left alone." } });
		event({ type: "message_end", message: answer("The total is 288. The existing file was left alone.") });
		event({ type: "agent_settled" });
		await wait(`${q("steps")}.dataset.folded === "true" && ${q("file-problems")}?.innerText.includes("Save declined")`);
		assert.ok(!await page(q("generated-files")));
		await capture("activity-ended");
		console.log("PASS pending writes stay unconfirmed, calculations show their results, and live activity folds after a user declines");

		await open("Contracts");
		await fill(q("message-input"), "Keep for contracts");
		await page('document.querySelector("button[aria-label=\\"Attach files\\"]").click()');
		await wait('document.body.innerText.includes("6 KB")');
		await open("Misplaced");
		await wait(q("generated-files"));
		assert.ok(await page(`!${q("file-problems")} && !${q("retry")} && !${q("unconfirmed-reply")}`));
		assert.ok(await page(`${q("generated-files")}.innerText.includes(${JSON.stringify(join("archive", "terms.json"))})`));
		assert.ok(await page('document.body.innerText.includes("Saved to out/terms.json.")'));
		await capture("misplaced");
		console.log("PASS confirmed saves show their actual destination without interpreting the request");
		await open("Conditional");
		await wait('document.body.innerText.includes("All clear.")');
		assert.ok(await page(`!${q("file-problems")} && !${q("retry")} && !${q("generated-files")}`));
		console.log("PASS a conditional request with no file operation does not report a missing save");
		await open("Partial");
		await wait(`${q("file-problems")}?.innerText.includes("Save could not be confirmed for data.xlsx.")`);
		assert.ok(await page(`${q("generated-files")}.innerText.includes("report.pdf")`));
		assert.ok(!await page('document.body.innerText.includes("Both files are ready.")'));
		assert.ok(await page(`!!${q("retry")} && !${q("regenerate")}`));
		await fits("file-problems", "generated-files");
		await capture("partial");
		console.log("PASS partial deliveries keep the saved file available and flag a failed write above the disputed reply");
		await open("Declined");
		await wait(`${q("file-problems")}?.innerText.includes("Save declined for brief.txt")`);
		assert.ok(!await page(`${q("file-problems")}.innerText.includes("totals.csv")`));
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
		await page(`${q("chat-search")}.focus()`);
		await press("ArrowDown");
		await wait(`document.activeElement === ${q("chat-open")}`);
		await press("ArrowUp");
		await wait(`document.activeElement === ${q("chat-search")}`);
		await press("ArrowDown");
		await wait('document.querySelector("[title=\\"Rename chat\\"]").offsetParent !== null');
		await page('document.querySelector("[title=\\"Pin chat\\"]").click()');
		await wait('document.querySelector("[data-pinned=true]")');
		await click("group-by-workspace");
		await fill(q("chat-search"), "");
		await open("Journal");
		await wait(q("earlier"));
		await page(`${q("thread")}.parentElement.scrollTop = 0`);
		await wait(q("jump-to-bottom"));
		await page(`${q("jump-to-bottom")}.focus()`);
		await click("jump-to-bottom");
		await wait(`!${q("jump-to-bottom")} && document.activeElement === ${q("message-input")} && (() => {
			const pane = ${q("thread")}.parentElement;
			return pane.scrollHeight - pane.scrollTop - pane.clientHeight < 2;
		})()`);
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
		assert.ok(await page(`${q("download-model")}.disabled && ${q("download-model")}.textContent === "Resume download"`));
		await size(640, 480);
		await capture("narrow-resume");
		await fits("download-model");
		assert.deepEqual(errors, []);
		console.log("PASS model library, disabled active removal, smaller model recovery and disk-space recheck");
		console.log("PASS content search, keyboard row controls, pins, grouping, jump to bottom and in-chat search across pages");
		win.destroy();
		app.exit(0);
	}).catch((error) => { console.error(error); app.exit(1); });
}
