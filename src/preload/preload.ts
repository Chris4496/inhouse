import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AgentEvent, ChatList, DeskApi, Settings, Status } from "../shared/types.ts";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
	const handler = (_event: unknown, payload: T) => listener(payload);
	ipcRenderer.on(channel, handler);
	return () => ipcRenderer.removeListener(channel, handler);
}

const api: DeskApi = {
	getSnapshot: () => ipcRenderer.invoke("desk:snapshot"),
	onStatus: (listener) => subscribe<Status>("desk:status", listener),
	onSettings: (listener) => subscribe<Settings>("desk:settings", listener),
	onAgentEvent: (listener) =>
		subscribe<{ chatId: string; event: AgentEvent }>("desk:agent-event", ({ chatId, event }) => listener(chatId, event)),
	onChats: (listener) => subscribe<ChatList>("desk:chats", listener),
	onFullscreen: (listener) => subscribe<boolean>("desk:fullscreen", listener),
	downloadModel: () => ipcRenderer.invoke("desk:download-model"),
	cancelDownload: () => ipcRenderer.invoke("desk:cancel-download"),
	retry: () => ipcRenderer.invoke("desk:retry"),
	listModels: () => ipcRenderer.invoke("desk:list-models"),
	setModel: (id) => ipcRenderer.invoke("desk:set-model", id),
	newChat: () => ipcRenderer.invoke("desk:new-chat"),
	openChat: (key) => ipcRenderer.invoke("desk:open-chat", key),
	previewChat: (key) => ipcRenderer.invoke("desk:preview-chat", key),
	deleteChat: (key) => ipcRenderer.invoke("desk:delete-chat", key),
	renameChat: (key, title) => ipcRenderer.invoke("desk:rename-chat", key, title),
	prompt: (chatId, text, files) => ipcRenderer.invoke("desk:prompt", chatId, text, files),
	stop: (chatId) => ipcRenderer.invoke("desk:stop", chatId),
	answerNow: (chatId) => ipcRenderer.invoke("desk:answer-now", chatId),
	answerDialog: (chatId, id, response) => ipcRenderer.invoke("desk:answer-dialog", chatId, id, response),
	pickFiles: () => ipcRenderer.invoke("desk:pick-files"),
	pathForFile: (file) => {
		const path = webUtils.getPathForFile(file);
		// Tells the main process this file came from the user, so a message may attach it.
		if (path) ipcRenderer.send("desk:dropped-file", path);
		return path;
	},
	chooseWorkspace: () => ipcRenderer.invoke("desk:choose-workspace"),
	setWorkspace: (path) => ipcRenderer.invoke("desk:set-workspace", path),
	setWeb: (enabled) => ipcRenderer.invoke("desk:set-web", enabled),
	setTheme: (theme) => ipcRenderer.invoke("desk:set-theme", theme),
	setFullAccess: (enabled) => ipcRenderer.invoke("desk:set-full-access", enabled),
	openWorkspace: () => ipcRenderer.invoke("desk:open-workspace"),
	openFile: (path) => ipcRenderer.invoke("desk:open-file", path),
	copyText: (text) => ipcRenderer.invoke("desk:copy-text", text),
};

contextBridge.exposeInMainWorld("desk", api);
