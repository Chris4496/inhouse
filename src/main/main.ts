import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, powerSaveBlocker, shell } from "electron";
import { Supervisor } from "../core/supervisor.ts";
import type { DialogResponse } from "../shared/types.ts";
import { runUiSmoke } from "./smoke-ui.ts";

const SMOKE = Boolean(process.env.PIDESK_SMOKE);
if (process.env.PIDESK_DATA_DIR) app.setPath("userData", process.env.PIDESK_DATA_DIR);

// PIDESK_THEME=light|dark overrides the system appearance (for screenshots).
if (process.env.PIDESK_THEME === "light" || process.env.PIDESK_THEME === "dark") nativeTheme.themeSource = process.env.PIDESK_THEME;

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
		titleBarStyle: "hiddenInset",
		trafficLightPosition: { x: 16, y: 16 },
		// Matches --bg in styles.css so the window does not flash while loading.
		backgroundColor: nativeTheme.shouldUseDarkColors ? "#141413" : "#faf9f6",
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
	ipcMain.handle("desk:snapshot", () => ({ status: desk.status, settings: desk.settings, chats: desk.chats() }));
	ipcMain.handle("desk:download-model", () => void desk.downloadModel());
	ipcMain.handle("desk:cancel-download", () => desk.cancelDownload());
	ipcMain.handle("desk:retry", () => void desk.retry());
	ipcMain.handle("desk:new-chat", () => desk.newChat());
	ipcMain.handle("desk:open-chat", (_event, key: unknown) => desk.openChat(String(key)));
	ipcMain.handle("desk:delete-chat", (_event, key: unknown) => desk.deleteChat(String(key)));
	ipcMain.handle("desk:prompt", (_event, chatId: unknown, text: unknown, files: unknown) => {
		if (typeof chatId !== "string" || typeof text !== "string" || !Array.isArray(files)) throw new Error("Invalid message.");
		// Only real files the user picked or dropped become readable.
		const paths = files.filter((file): file is string => typeof file === "string" && existsSync(file) && statSync(file).isFile());
		return desk.prompt(chatId, text, paths);
	});
	ipcMain.handle("desk:stop", (_event, chatId: unknown) => desk.stopReply(String(chatId)));
	ipcMain.handle("desk:answer-dialog", (_event, chatId: unknown, id: string, response: DialogResponse) =>
		desk.answerDialog(String(chatId), id, response),
	);
	ipcMain.handle("desk:set-web", (_event, enabled: unknown) => desk.setWeb(enabled === true));
	ipcMain.handle("desk:open-workspace", () => shell.openPath(desk.chats().foregroundCwd));
	// The page is loaded from a file, where the browser's own clipboard API is unavailable.
	ipcMain.handle("desk:copy-text", (_event, text: unknown) => {
		if (typeof text === "string") return clipboard.writeText(text);
	});
	ipcMain.handle("desk:open-file", async (_event, path: unknown) => {
		if (typeof path === "string" && desk.canOpen(path) && existsSync(path)) await shell.openPath(path);
	});
	ipcMain.handle("desk:pick-files", async () => {
		if (!window) return [];
		const result = await dialog.showOpenDialog(window, {
			title: "Attach files",
			defaultPath: desk.chats().foregroundCwd,
			properties: ["openFile", "multiSelections"],
		});
		return result.canceled ? [] : result.filePaths;
	});
	ipcMain.handle("desk:set-workspace", async (_event, path: unknown) => {
		// Only folders the user already picked once can be selected without the system dialog.
		if (typeof path === "string" && desk.knownWorkspaces().includes(path) && existsSync(path)) await desk.setWorkspace(path);
	});
	ipcMain.handle("desk:choose-workspace", async () => {
		if (!window) return;
		const result = await dialog.showOpenDialog(window, {
			title: "Choose the folder Pi Desk can use",
			message: "Pi Desk can read and save files in this folder.",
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
		const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build");
		supervisor = new Supervisor({
			runtimeDir: process.env.PIDESK_RUNTIME ?? join(resources, "runtime"),
			dataDir: app.getPath("userData"),
			defaultWorkspace: process.env.PIDESK_WORKSPACE ?? join(app.getPath("documents"), "Pi Desk"),
			node: nodeRuntime(),
			onStatus: (status) => {
				// Loading the model is heavy work too.
				working.starting = status.phase === "starting" || status.phase === "verifying";
				updateBlocker();
				send("desk:status", status);
			},
			onSettings: (settings) => send("desk:settings", settings),
			onChats: (chats) => {
				working.replying = chats.chats.some((chat) => chat.running);
				updateBlocker();
				send("desk:chats", chats);
			},
			removeFile: (path) => shell.trashItem(path),
			onAgentEvent: (chatId, event) => send("desk:agent-event", { chatId, event }),
		});
		registerIpc(supervisor);
		createWindow();
		void supervisor.start();
		if (SMOKE && window) void runUiSmoke(window, supervisor);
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
