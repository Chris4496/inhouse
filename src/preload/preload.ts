import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AgentEvent, ChatList, DeskApi, ModelTask, Settings, Status, UpdateState } from "../shared/types.ts";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
	const handler = (_event: unknown, payload: T) => listener(payload);
	ipcRenderer.on(channel, handler);
	return () => ipcRenderer.removeListener(channel, handler);
}

const api: DeskApi = {
	getSnapshot: () => ipcRenderer.invoke("desk:snapshot"),
	onStatus: (listener) => subscribe<Status>("desk:status", listener),
	updateState: () => ipcRenderer.invoke("desk:update-state"),
	onUpdates: (listener) => subscribe<UpdateState>("desk:updates", listener),
	setAutoUpdates: (enabled) => ipcRenderer.invoke("desk:auto-updates", enabled),
	checkUpdates: () => ipcRenderer.invoke("desk:check-updates"),
	downloadUpdate: () => ipcRenderer.invoke("desk:download-update"),
	installUpdate: () => ipcRenderer.invoke("desk:install-update"),
	onSettings: (listener) => subscribe<Settings>("desk:settings", listener),
	onAgentEvent: (listener) =>
		subscribe<{ chatId: string; event: AgentEvent }>("desk:agent-event", ({ chatId, event }) => listener(chatId, event)),
	onChats: (listener) => subscribe<ChatList>("desk:chats", listener),
	onFullscreen: (listener) => subscribe<boolean>("desk:fullscreen", listener),
	downloadModel: () => ipcRenderer.invoke("desk:download-model"),
	cancelDownload: () => ipcRenderer.invoke("desk:cancel-download"),
	retry: () => ipcRenderer.invoke("desk:retry"),
	modelStorage: () => ipcRenderer.invoke("desk:model-storage"),
	manageModel: (id, action) => ipcRenderer.invoke("desk:manage-model", id, action),
	onModelTask: (listener) => subscribe<ModelTask | undefined>("desk:model-task", listener),
	listModels: () => ipcRenderer.invoke("desk:list-models"),
	setModel: (id) => ipcRenderer.invoke("desk:set-model", id),
	newChat: () => ipcRenderer.invoke("desk:new-chat"),
	pinChat: (key, value) => ipcRenderer.invoke("desk:pin-chat", key, value),
	searchChats: (query) => ipcRenderer.invoke("desk:search-chats", query),
	olderChat: (key, before) => ipcRenderer.invoke("desk:chat-page", key, before),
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
	setFullAccess: (enabled, remember) => ipcRenderer.invoke("desk:set-full-access", enabled, remember),
	openWorkspace: () => ipcRenderer.invoke("desk:open-workspace"),
	openFile: (path, reveal) => ipcRenderer.invoke("desk:open-file", path, reveal),
	fileInfo: (paths) => ipcRenderer.invoke("desk:file-info", paths),
	copyText: (text) => ipcRenderer.invoke("desk:copy-text", text),
};

contextBridge.exposeInMainWorld("desk", api);
