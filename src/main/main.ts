import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerSaveBlocker, shell } from "electron";
import { Updates } from "../core/updates.ts";
import { Supervisor } from "../core/supervisor.ts";
import type { AppPlatform, DialogResponse, Theme } from "../shared/types.ts";

const PLATFORM: AppPlatform = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux";

declare const __INHOUSE_SIGNED_UPDATES__: boolean;
const SMOKE = !app.isPackaged && Boolean(process.env.INHOUSE_SMOKE);
const PACKAGED_SMOKE = app.isPackaged && process.env.INHOUSE_PACKAGED_SMOKE === "1" && Boolean(process.env.INHOUSE_DATA_DIR);
const IS_MAC = process.platform === "darwin";
if (process.env.INHOUSE_DATA_DIR) app.setPath("userData", process.env.INHOUSE_DATA_DIR);

// INHOUSE_THEME=light|dark overrides the system appearance and the saved choice (for screenshots).
const FORCED_THEME = process.env.INHOUSE_THEME === "light" || process.env.INHOUSE_THEME === "dark" ? process.env.INHOUSE_THEME : undefined;

// Matches --bg in styles.css so the window does not flash while loading or resizing.
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? "#141413" : "#faf9f6");

/** The page follows the window's appearance (prefers-color-scheme), so this switches its colours too. */
function applyTheme(theme: Theme): void {
	nativeTheme.themeSource = FORCED_THEME ?? theme;
}

/**
 * File types "Open" hands to their app. Anything else is shown in Finder
 * instead: some files run commands when opened (.terminal, .command,
 * .webloc and the like), and the assistant can save files of any type.
 */
const OPENABLE = new Set(
	[
		"txt", "md", "markdown", "rtf", "csv", "tsv", "json", "log",
		"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "pages", "numbers", "key",
		"png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp",
	].map((extension) => `.${extension}`),
);

/** A path as the assistant may write it, with ~ for the home folder. */
function expandHome(path: string): string {
	if (path === "~") return homedir();
	return path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(2)) : path;
}

/** Files the user picked or dropped in this run: the only ones a message may attach. */
const offeredFiles = new Set<string>();

let window: BrowserWindow | undefined;
let supervisor: Supervisor | undefined;
let quitting = false;
let smokeCopy = "";

/**
 * The agent is a Node program. Electron can act as Node, and its Helper binary
 * does so without putting a second icon in the Dock.
 */
function nodeRuntime(): { command: string; env: Record<string, string> } {
	const name = basename(process.execPath);
	const helper = join(dirname(process.execPath), "..", "Frameworks", `${name} Helper.app`, "Contents", "MacOS", `${name} Helper`);
	const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1" };
	if (SMOKE && process.env.INHOUSE_SMOKE_TRASH) env.INHOUSE_TEST_TRASH = process.env.INHOUSE_SMOKE_TRASH;
	return { command: existsSync(helper) ? helper : process.execPath, env };
}

/**
 * macOS throttles a background app together with its child processes (App Nap),
 * which slows the model to a crawl as soon as the user switches to another
 * window. Hold a power-save blocker for as long as the assistant is working.
 */
let blocker: number | undefined;
const working = { starting: false, replying: false };
function updateBlocker(): void {
	const busy = working.starting || working.replying;
	if (busy && blocker === undefined) {
		blocker = powerSaveBlocker.start("prevent-app-suspension");
	} else if (!busy && blocker !== undefined) {
		powerSaveBlocker.stop(blocker);
		blocker = undefined;
	}
}

function send(channel: string, payload: unknown): void {
	if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

function createWindow(): void {
	window = new BrowserWindow({
		width: 1120,
		height: 760,
		minWidth: 640,
		minHeight: 480,
		show: false,
		...(IS_MAC
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 16 } }
			: { autoHideMenuBar: true, ...(!app.isPackaged && { icon: join(app.getAppPath(), "build-resources", "icon.png") }) }),
		backgroundColor: windowBackground(),
		webPreferences: {
			preload: join(__dirname, "preload.js"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			// The smoke run screenshots a window that may be behind others.
			backgroundThrottling: !SMOKE,
		},
	});
	if (!PACKAGED_SMOKE) window.once("ready-to-show", () => window?.show());
	// On macOS full screen hides the traffic-light buttons, and the page closes the gap left for them.
	if (IS_MAC) {
		window.on("enter-full-screen", () => send("desk:fullscreen", true));
		window.on("leave-full-screen", () => send("desk:fullscreen", false));
	}
	// The window only ever shows the bundled page; links open in the browser.
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	window.webContents.on("will-navigate", (event, url) => {
		event.preventDefault();
		if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
	});
	void window.loadFile(join(__dirname, "renderer", "index.html"));
}

function registerIpc(desk: Supervisor, updates: Updates): void {
	ipcMain.handle("desk:update-state", () => updates.state);
	ipcMain.handle("desk:auto-updates", (_event, enabled: unknown) => {
		if (typeof enabled !== "boolean" || updates.state.phase === "unavailable") return;
		desk.setAutoUpdates(enabled);
		void updates.enable(enabled);
	});
	ipcMain.handle("desk:check-updates", () => updates.check());
	ipcMain.handle("desk:download-update", () => updates.download());
	ipcMain.handle("desk:install-update", async () => {
		if (!window || quitting || updates.state.phase !== "ready") return;
		if (desk.busy) throw new Error("Wait for replies and model tasks to finish first.");
		const choice = await dialog.showMessageBox(window, {
			type: "question", message: "Restart Inhouse and install the update?",
			detail: "Conversations are saved. Unsent drafts and pending attachments will be lost when the app restarts.",
			buttons: ["Later", "Restart and install"], defaultId: 0, cancelId: 0,
		});
		if (choice.response !== 1 || desk.busy || quitting || updates.state.phase !== "ready") return;
		quitting = true;
		await desk.shutdown();
		updates.install();
	});
	ipcMain.handle("desk:snapshot", () => ({
		status: desk.status,
		settings: desk.settings,
		chats: desk.chats(),
		fullscreen: !IS_MAC || (window?.isFullScreen() ?? false),
		platform: PLATFORM,
	}));
	ipcMain.handle("desk:download-model", () => void desk.downloadModel());
	ipcMain.handle("desk:cancel-download", () => desk.cancelDownload());
	ipcMain.handle("desk:retry", () => void desk.retry());
	ipcMain.handle("desk:model-storage", () => desk.modelStorage());
	ipcMain.handle("desk:manage-model", async (_event, id: unknown, action: unknown) => {
		if (typeof id !== "string" || (action !== "verify" && action !== "remove" && action !== "download" && action !== "repair")) {
			throw new Error("Invalid model action.");
		}
		const model = desk.models().find((entry) => entry.id === id);
		if (!model) throw new Error("Unknown model.");
		if (action === "remove") {
			if (!window || !model.localBytes) return "No local copy to remove.";
			const response = await dialog.showMessageBox(window, {
				type: "warning", message: `Remove ${model.name} from Inhouse?`,
				detail: `Local files will move to the ${IS_MAC ? "Trash" : "Recycle Bin"}. Shared model caches and conversations will be kept.`,
				buttons: ["Cancel", "Remove"], defaultId: 0, cancelId: 0,
			});
			if (response.response !== 1) return "Model kept.";
		}
		return desk.manageModel(id, action);
	});
	ipcMain.handle("desk:list-models", () => desk.models());
	ipcMain.handle("desk:set-model", (_event, id: unknown) => desk.setModel(String(id)));
	ipcMain.handle("desk:new-chat", () => desk.newChat());
	ipcMain.handle("desk:chat-page", (_event, key: unknown, before: unknown) => desk.olderChat(String(key), String(before)));
	ipcMain.handle("desk:search-chats", (_event, query: unknown) => desk.searchChats(typeof query === "string" ? query.slice(0, 256) : ""));
	ipcMain.handle("desk:pin-chat", (_event, key: unknown, pinned: unknown) => {
		if (typeof key !== "string" || typeof pinned !== "boolean") throw new Error("Invalid chat.");
		desk.pinChat(key, pinned);
	});
	ipcMain.handle("desk:open-chat", (_event, key: unknown) => desk.openChat(String(key)));
	ipcMain.handle("desk:preview-chat", (_event, key: unknown) => desk.previewChat(String(key)));
	ipcMain.handle("desk:delete-chat", (_event, key: unknown) => desk.deleteChat(String(key)));
	ipcMain.handle("desk:rename-chat", (_event, key: unknown, title: unknown) => {
		if (typeof key !== "string" || typeof title !== "string") return;
		desk.renameChat(key, title);
	});
	ipcMain.handle("desk:prompt", (_event, chatId: unknown, text: unknown, files: unknown) => {
		if (typeof chatId !== "string" || typeof text !== "string" || !Array.isArray(files)) throw new Error("Invalid message.");
		// Only files the user picked or dropped become readable, whatever the page sends.
		const granted = desk.chats();
		if (granted.foreground !== chatId) throw new Error("This chat is no longer on screen. Open it again to send your message.");
		for (const file of files) {
			if (typeof file !== "string" || (!offeredFiles.has(file) && !granted.grants.includes(file)) ||
				!statSync(file, { throwIfNoEntry: false })?.isFile()) {
				throw new Error("An attachment is unavailable. Remove it or attach it again before sending.");
			}
		}
		return desk.prompt(chatId, text, files);
	});
	ipcMain.handle("desk:file-info", async (_event, files: unknown) => {
		if (!Array.isArray(files)) return [];
		const { grants } = desk.chats();
		const picked = files.filter((file): file is string => typeof file === "string" && (offeredFiles.has(file) || grants.includes(file)));
		return Promise.all(picked.map(async (path) => {
			const info = await stat(path).catch(() => undefined);
			return { path, bytes: info?.isFile() ? info.size : undefined };
		}));
	});
	ipcMain.handle("desk:stop", (_event, chatId: unknown) => desk.stopReply(String(chatId)));
	ipcMain.handle("desk:answer-now", (_event, chatId: unknown) => desk.answerNow(String(chatId)));
	ipcMain.handle("desk:answer-dialog", (_event, chatId: unknown, id: string, response: DialogResponse) =>
		desk.answerDialog(String(chatId), id, response),
	);
	ipcMain.handle("desk:set-web", (_event, enabled: unknown) => desk.setWeb(enabled === true));
	ipcMain.handle("desk:set-full-access", async (_event, enabled: unknown, remember: unknown) => {
		// Asked here, not in the page, so that nothing but the user can switch it on.
		if (enabled === true && (!desk.settings.fullAccess || (remember === true && !desk.settings.rememberFullAccess))) {
			if (!window) return;
			const { response, checkboxChecked } = await dialog.showMessageBox(window, {
				type: "warning",
				message: "Give the assistant full access?",
				detail:
					"It will be able to read and save files in any folder on this computer, not only the folder you chose. Passwords, keys, hidden files, app data and system files stay off limits, and it still asks before replacing a file.\n\nWith Search on, what it reads can be used in web searches.",
				checkboxLabel: "Remember full access after quitting Inhouse",
				checkboxChecked: remember === true,
				buttons: ["Turn On Full Access", "Cancel"],
				defaultId: 1,
				cancelId: 1,
			});
			if (response !== 0) return;
			desk.setFullAccess(true, checkboxChecked);
			return;
		}
		desk.setFullAccess(enabled === true, remember === true);
	});
	ipcMain.handle("desk:set-theme", (_event, theme: unknown) => {
		if (theme === "system" || theme === "light" || theme === "dark") desk.setTheme(theme);
	});
	ipcMain.handle("desk:open-workspace", () => shell.openPath(desk.chats().foregroundCwd));
	// The page is loaded from a file, where the browser's own clipboard API is unavailable.
	ipcMain.handle("desk:copy-text", (_event, text: unknown) => {
		if (typeof text !== "string") return;
		if (SMOKE) smokeCopy = text;
		else clipboard.writeText(text);
	});
	ipcMain.handle("desk:open-file", async (_event, raw: unknown, reveal: unknown) => {
		if (typeof raw !== "string") return;
		const requested = expandHome(raw);
		let path: string;
		let opens: boolean;
		try {
			path = realpathSync(requested);
			if (!desk.canOpen(path)) throw new Error("This file isn’t available to the current chat.");
			const info = statSync(path);
			const extension = extname(path).toLowerCase();
			// Classify the item being opened, including when the link has a different extension.
			opens = info.isDirectory() ? extension === "" : info.isFile() && OPENABLE.has(extension);
		} catch {
			throw new Error("This file is missing or no longer available to this chat.");
		}
		if (opens && reveal !== true) {
			const failure = await shell.openPath(path);
			if (failure) throw new Error(failure);
		} else shell.showItemInFolder(path);
	});
	ipcMain.handle("desk:pick-files", async () => {
		if (!window) return [];
		const result = await dialog.showOpenDialog(window, {
			title: "Attach files",
			defaultPath: desk.chats().foregroundCwd,
			properties: ["openFile", "multiSelections"],
		});
		if (result.canceled) return [];
		for (const path of result.filePaths) offeredFiles.add(path);
		return result.filePaths;
	});
	// The preload script reports each file dropped on the window; the page itself cannot.
	ipcMain.on("desk:dropped-file", (_event, path: unknown) => {
		if (typeof path === "string" && path) offeredFiles.add(path);
	});
	ipcMain.handle("desk:set-workspace", async (_event, path: unknown) => {
		// Only folders the user already picked once can be selected without the system dialog.
		if (typeof path === "string" && desk.knownWorkspaces().includes(path) && existsSync(path)) await desk.setWorkspace(path);
	});
	ipcMain.handle("desk:choose-workspace", async () => {
		if (!window) return;
		const result = await dialog.showOpenDialog(window, {
			title: "Choose the folder Inhouse can use",
			message: "Inhouse can read and save files in this folder.",
			defaultPath: desk.chats().foregroundCwd,
			properties: ["openDirectory", "createDirectory"],
		});
		const folder = result.filePaths[0];
		if (!result.canceled && folder) await desk.setWorkspace(folder);
	});
}

/** An isolated packaged smoke run has an empty model cache and must stop at setup. */
async function packagedSmoke(win: BrowserWindow) {
	try {
		const deadline = Date.now() + 45_000;
		while (Date.now() < deadline) {
			if (!win.webContents.isLoading() && await win.webContents.executeJavaScript(
				'Boolean(window.desk && document.querySelector(\'[data-phase="needs-model"]\'))',
			)) {
				const updates = await win.webContents.executeJavaScript("window.desk.updateState()");
				// Windows GUI binaries may have no stdout. Report the actual preload response in the isolated profile.
				writeFileSync(join(app.getPath("userData"), "packaged-smoke.json"), JSON.stringify(updates), { flag: "wx" });
				console.log("PASS packaged setup screen and preload");
				app.quit();
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("Packaged app did not reach first-run setup.");
	} catch (error) {
		console.error(error);
		await supervisor?.shutdown();
		app.exit(1);
	}
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});

	void app.whenReady().then(() => {
		// The packaged app gets its icon from the bundle; a run from source would show Electron's.
		if (IS_MAC && !app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), "build-resources", "icon.png"));
		if (!IS_MAC) Menu.setApplicationMenu(null);
		const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build");
		supervisor = new Supervisor({
			runtimeDir: process.env.INHOUSE_RUNTIME ?? join(resources, "runtime"),
			dataDir: app.getPath("userData"),
			defaultWorkspace: process.env.INHOUSE_WORKSPACE ?? join(app.getPath("documents"), "Inhouse"),
			node: nodeRuntime(),
			onModelTask: (task) => send("desk:model-task", task),
			onStatus: (status) => {
				// Loading the model is heavy work too.
				working.starting = status.phase === "starting" || status.phase === "verifying";
				updateBlocker();
				send("desk:status", status);
			},
			onSettings: (settings) => {
				applyTheme(settings.theme);
				send("desk:settings", settings);
			},
			onChats: (chats) => {
				working.replying = chats.chats.some((chat) => chat.running);
				updateBlocker();
				send("desk:chats", chats);
			},
			removeFile: (path) => {
				// The development smoke driver supplies a disposable profile. Keep the test
				// transcript there and never let a test move a real cached model.
				if (SMOKE && process.env.INHOUSE_SMOKE_TRASH) {
					if (dirname(path) !== join(app.getPath("userData"), "sessions")) throw new Error("Unexpected smoke deletion.");
					return rename(path, join(process.env.INHOUSE_SMOKE_TRASH, basename(path)));
				}
				return shell.trashItem(path);
			},
			onAgentEvent: (chatId, event) => send("desk:agent-event", { chatId, event }),
		});
		applyTheme(supervisor.settings.theme);
		nativeTheme.on("updated", () => window?.setBackgroundColor(windowBackground()));
		const signed = app.isPackaged && __INHOUSE_SIGNED_UPDATES__ && (IS_MAC || process.platform === "win32");
		const driver = signed ? (require("electron-updater") as typeof import("electron-updater")).autoUpdater : undefined;
		const updates = new Updates(app.getVersion(), (state) => send("desk:updates", state), driver);
		registerIpc(supervisor, updates);
		if (!PACKAGED_SMOKE) void updates.enable(supervisor.settings.autoUpdates);
		createWindow();
		void supervisor.start();
		if (PACKAGED_SMOKE && window) void packagedSmoke(window);
		// The UI smoke test is built separately and left out of the packaged app.
		if (SMOKE && window) {
			const { runUiSmoke } = require(join(__dirname, "smoke-ui.js")) as typeof import("./smoke-ui.ts");
			void runUiSmoke(window, supervisor, () => smokeCopy);
		}
	});

	// The model holds several gigabytes of memory, so closing the window quits.
	app.on("window-all-closed", () => app.quit());

	app.on("before-quit", (event) => {
		if (quitting || !supervisor) return;
		event.preventDefault();
		quitting = true;
		void supervisor.shutdown().finally(() => app.quit());
	});
}
