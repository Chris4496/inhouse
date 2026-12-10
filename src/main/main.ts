import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerSaveBlocker, shell } from "electron";
import { Supervisor } from "../core/supervisor.ts";
import type { AppPlatform, DialogResponse, Theme } from "../shared/types.ts";

const PLATFORM: AppPlatform = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux";

const SMOKE = Boolean(process.env.INHOUSE_SMOKE);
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

/**
 * The agent is a Node program. Electron can act as Node, and its Helper binary
 * does so without putting a second icon in the Dock.
 */
function nodeRuntime(): { command: string; env: Record<string, string> } {
	const name = basename(process.execPath);
	const helper = join(dirname(process.execPath), "..", "Frameworks", `${name} Helper.app`, "Contents", "MacOS", `${name} Helper`);
	return { command: existsSync(helper) ? helper : process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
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
	window.once("ready-to-show", () => window?.show());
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

function registerIpc(desk: Supervisor): void {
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
	ipcMain.handle("desk:list-models", () => desk.models());
	ipcMain.handle("desk:set-model", (_event, id: unknown) => desk.setModel(String(id)));
	ipcMain.handle("desk:new-chat", () => desk.newChat());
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
		const paths = files.filter(
			(file): file is string => typeof file === "string" && offeredFiles.has(file) && existsSync(file) && statSync(file).isFile(),
		);
		return desk.prompt(chatId, text, paths);
	});
	ipcMain.handle("desk:stop", (_event, chatId: unknown) => desk.stopReply(String(chatId)));
	ipcMain.handle("desk:answer-now", (_event, chatId: unknown) => desk.answerNow(String(chatId)));
	ipcMain.handle("desk:answer-dialog", (_event, chatId: unknown, id: string, response: DialogResponse) =>
		desk.answerDialog(String(chatId), id, response),
	);
	ipcMain.handle("desk:set-web", (_event, enabled: unknown) => desk.setWeb(enabled === true));
	ipcMain.handle("desk:set-full-access", async (_event, enabled: unknown) => {
		// Asked here, not in the page, so that nothing but the user can switch it on.
		if (enabled === true && !desk.settings.fullAccess) {
			if (!window) return;
			const { response } = await dialog.showMessageBox(window, {
				type: "warning",
				message: "Give the assistant full access?",
				detail:
					"It will be able to read and save files in any folder on this computer, not only the folder you chose. Passwords, keys, hidden files, app data and system files stay off limits, and it still asks before replacing a file.\n\nWith Search on, what it reads can be used in web searches.",
				buttons: ["Turn On Full Access", "Cancel"],
				defaultId: 1,
				cancelId: 1,
			});
			if (response !== 0) return;
		}
		desk.setFullAccess(enabled === true);
	});
	ipcMain.handle("desk:set-theme", (_event, theme: unknown) => {
		if (theme === "system" || theme === "light" || theme === "dark") desk.setTheme(theme);
	});
	ipcMain.handle("desk:open-workspace", () => shell.openPath(desk.chats().foregroundCwd));
	// The page is loaded from a file, where the browser's own clipboard API is unavailable.
	ipcMain.handle("desk:copy-text", (_event, text: unknown) => {
		if (typeof text === "string") return clipboard.writeText(text);
	});
	ipcMain.handle("desk:open-file", async (_event, raw: unknown) => {
		if (typeof raw !== "string") return;
		const requested = expandHome(raw);
		let path: string;
		let opens: boolean;
		try {
			path = realpathSync(requested);
			if (!desk.canOpen(path)) return;
			const info = statSync(path);
			const extension = extname(path).toLowerCase();
			// Classify the item being opened, including when the link has a different extension.
			opens = info.isDirectory() ? extension === "" : info.isFile() && OPENABLE.has(extension);
		} catch {
			return;
		}
		if (opens) await shell.openPath(path);
		else shell.showItemInFolder(path);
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
			removeFile: (path) => shell.trashItem(path),
			onAgentEvent: (chatId, event) => send("desk:agent-event", { chatId, event }),
		});
		applyTheme(supervisor.settings.theme);
		nativeTheme.on("updated", () => window?.setBackgroundColor(windowBackground()));
		registerIpc(supervisor);
		createWindow();
		void supervisor.start();
		// The UI smoke test is built separately and left out of the packaged app.
		if (SMOKE && window) {
			const { runUiSmoke } = require(join(__dirname, "smoke-ui.js")) as typeof import("./smoke-ui.ts");
			void runUiSmoke(window, supervisor);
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
