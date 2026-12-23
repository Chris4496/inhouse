import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join, resolve, sep } from "node:path";
import systemPrompt from "../../agent/SYSTEM.md";
import { protectedFromFullAccess } from "../../agent/extensions/protect.ts";
import { ANSWER_NOW_PROMPT, continuePrompt, messageText, withAttachments } from "../shared/attachments.ts";
import type { AgentEvent, CatalogModel, ChatList, DialogResponse, HistoryPage, ModelAction, ModelChoice, ModelTask, Settings, Status, Theme } from "../shared/types.ts";
import { type Agent, startAgent } from "./agent.ts";
import { Conversations, type LiveChat } from "./conversations.ts";
import { writeFileAtomic } from "./files.ts";
import { ModelLibrary } from "./library.ts";
import { type LlamaServer, llamaBinary, startLlamaServer, stopStaleServer } from "./llama.ts";
import { compatibleModels, findWeightFile, getModel, pickModel, summarize } from "./models.ts";
import { loadPreferences, savePreferences } from "./preferences.ts";
import { chatTitle, readAttachmentGrants, writeAttachmentGrants } from "./sessions.ts";

export interface SupervisorOptions {
	/** Directory holding agent/, llama/, python/ and bin/. */
	runtimeDir: string;
	/** Per-user data: models, sessions, logs, settings. */
	dataDir: string;
	/** Used when the user has not chosen a folder yet; null or omitted starts without a folder. */
	defaultWorkspace?: string | null;
	node: { command: string; env: Record<string, string> };
	/** Controlled experiments only. The desktop process never passes these overrides. */
	benchmark?: { instructions?: string; maxContinuations?: number };
	onStatus(status: Status): void;
	onModelTask?(task?: ModelTask): void;
	onSettings(settings: Settings): void;
	/** An event from one chat's assistant, tagged with the chat's live id. */
	onAgentEvent(chatId: string, event: AgentEvent): void;
	onChats(chats: ChatList): void;
	/** Removes a saved chat's file (the app moves it to the Trash). */
	removeFile(path: string): Promise<void>;
}

/** How often a reply that ran out of room is continued before the user is asked to step in. */
const MAX_CONTINUATIONS = 3;

/**
 * Owns the app's lifecycle: find or download the model, run llama-server, and
 * run pi agents against it.
 *
 * Each live chat has its own agent process, so a reply keeps going while the
 * user reads another chat. They share the one model server, so only one chat
 * may be working on a reply at a time.
 */
export class Supervisor {
	status: Status = { phase: "checking" };
	settings: Settings;

	private readonly options: SupervisorOptions;
	private model: CatalogModel;
	private readonly library: ModelLibrary;
	private readonly accessDir: string;
	private readonly settingsFile: string;
	/** Empty internal working directory used when a chat runs without an open folder. */
	private readonly noWorkspaceDir: string;
	/** This run's logs: one folder per launch, so a crash's logs survive the next one. */
	private readonly logDir: string;
	private readonly live = new Map<string, LiveChat>();
	private foreground: string | undefined;
	private nextChatId = 0;
	private llama: LlamaServer | undefined;
	private work: AbortController | undefined;
	private readonly conversations: Conversations;
	private shuttingDown = false;
	private engineStartup?: Promise<void>;
	/** Runs chat switches one after another, so quick clicks cannot interleave. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(options: SupervisorOptions) {
		this.options = options;
		this.accessDir = join(options.dataDir, "access");
		this.settingsFile = join(options.dataDir, "settings.json");
		this.noWorkspaceDir = join(options.dataDir, "no-workspace");
		this.conversations = new Conversations(options.dataDir, this.live, () => this.emitChats(), this.noWorkspaceDir);
		this.logDir = startLogs(join(options.dataDir, "logs"));
		rmSync(this.accessDir, { recursive: true, force: true });
		mkdirSync(this.accessDir, { recursive: true });
		mkdirSync(this.noWorkspaceDir, { recursive: true });

		// INHOUSE_MODEL overrides the automatic and the saved choice (for testing other tiers).
		const override = process.env.INHOUSE_MODEL ? getModel(process.env.INHOUSE_MODEL) : undefined;
		let model = override ?? pickModel(totalmem());
		const choices = compatibleModels(totalmem());
		if (!choices.includes(model)) choices.unshift(model);
		this.library = new ModelLibrary(options.dataDir, choices);

		this.settings = loadPreferences(this.settingsFile, {
			workspace: options.defaultWorkspace ?? null, web: false, autoUpdates: false, theme: "system", fullAccess: false, rememberFullAccess: false, model: model.id,
		}, isDirectory);
		if (!override) model = this.library.choices.find((choice) => choice.id === this.settings.model) ?? model;

		this.settings.model = model.id;
		this.model = sized(model);
	}

	/** Brings the app to "ready", or to "needs-model" if the weights are missing. */
	async start(): Promise<void> {
		if (this.shuttingDown) return;
		this.setStatus({ phase: "checking" });
		await this.conversations.history.initialize();
		if (this.shuttingDown) return;
		this.emitChats();
		if (!existsSync(llamaBinary(this.options.runtimeDir))) {
			this.setStatus({
				phase: "error",
				message: "Part of the app is missing.",
				detail: `No runtime found at ${this.options.runtimeDir}. Run "npm run bundle".`,
			});
			return;
		}
		try {
			const required = await this.library.required(this.model);
			if (required) {
				this.setStatus(required);
				return;
			}
		} catch (error) {
			this.setStatus({ phase: "error", message: "The model folder could not be opened.", detail: errorText(error) });
			return;
		}
		await this.launch();
	}

	async downloadModel(): Promise<void> {
		if (this.status.phase !== "needs-model" || this.work || this.shuttingDown) return;
		const controller = new AbortController();
		this.work = controller;
		try {
			await this.library.install(this.model, controller.signal, (status) => this.setStatus(status));
		} catch (error) {
			if (controller.signal.aborted) {
				if (!this.shuttingDown) await this.start();
				return;
			}
			this.setStatus({ phase: "error", message: "The download did not finish.", detail: errorText(error) });
			return;
		} finally {
			this.work = undefined;
		}
		if (!this.shuttingDown) await this.launch();
	}

	cancelDownload(): void {
		this.work?.abort();
	}

	retry(): Promise<void> {
		return this.serial(async () => {
			if ((this.status.phase !== "error" && this.status.phase !== "needs-model") || this.shuttingDown || this.work) return;
			await this.stopProcesses();
			await this.start();
		});
	}

	models(): ModelChoice[] {
		return this.library.choices.map((model) => this.library.describe(model));
	}

	modelStorage() {
		return this.library.storage();
	}

	/** Keep the loaded model and its chats intact while downloading or checking a different one. */
	async manageModel(id: string, action: ModelAction): Promise<string> {
		const model = this.library.choices.find((entry) => entry.id === id);
		if (!model) throw new Error("Unknown model.");
		if (this.work || this.shuttingDown || !["ready", "needs-model", "error"].includes(this.status.phase)) {
			throw new Error("Wait for the current model operation to finish first.");
		}
		const current = model.id === this.model.id;
		if (action === "remove" && current && this.llama) throw new Error("Switch to another model before removing the active one.");
		if (current && action === "repair" && [...this.live.values()].some((chat) => chat.busy)) {
			throw new Error("Wait for the current reply to finish before repairing the active model.");
		}
		if (action === "download" && current && this.llama) throw new Error("Use Repair to replace an active installation.");
		const controller = new AbortController();
		this.work = controller;
		const progress = (task: ModelTask) => this.options.onModelTask?.(task);
		const restart = current && action !== "verify";
		try {
			if (action === "verify") {
				const missing = await this.library.verify(model, controller.signal, progress);
				return missing.length ? "Some files are missing or damaged. Choose Repair to download fresh copies." : "All files match the catalog checksums.";
			}
			if (restart) {
				this.conversations.cancelTitle();
				this.setStatus({ phase: "checking" });
				await this.stopProcesses();
			}
			if (action === "remove") {
				await this.library.remove(model, (path) => this.options.removeFile(path));
				return "Local model files moved to the system trash.";
			}
			const updated = await this.library.install(model, controller.signal, progress, action === "repair");
			return updated ? "Download complete. File checksums match." : "The model files are intact.";
		} catch (error) {
			if (controller.signal.aborted) return "Stopped. Partial downloads are kept for next time.";
			if (restart) this.setStatus({ phase: "error", message: "Model setup did not finish.", detail: errorText(error) });
			throw error;
		} finally {
			this.options.onModelTask?.();
			this.work = undefined;
			if (restart && !this.shuttingDown && this.status.phase === "checking") await this.start();
		}
	}

	/**
	 * Switches to another model. The engine holds one model at a time, so it and
	 * every chat's assistant are restarted; a model that is not on this Mac yet
	 * leads to the download screen, from which the user can also switch back.
	 */
	setModel(id: string): Promise<void> {
		return this.serial(async () => {
			const model = this.library.choices.find((choice) => choice.id === id);
			if (!model || model.id === this.model.id) return;
			if (this.work) throw new Error("Wait for the current model operation to finish.");
			// Not while something is in flight: a download is paused first, a reply stopped or awaited.
			const { phase } = this.status;
			if (phase !== "ready" && phase !== "needs-model" && phase !== "error") return;
			if ([...this.live.values()].some((chat) => chat.busy)) {
				throw new Error("A chat is still working. Wait for it to finish, or stop it first.");
			}
			this.conversations.cancelTitle();
			this.setStatus({ phase: "checking" });
			await this.stopProcesses();
			this.model = sized(model);
			this.settings = { ...this.settings, model: model.id };
			this.saveSettings();
			await this.start();
		});
	}

	chats(): ChatList {
		return this.conversations.list(this.foreground, this.settings.workspace);
	}

	/** Puts a fresh chat on screen. Chats that are still working keep running. */
	newChat(): Promise<void> {
		return this.serial(async () => {
			const current = this.foregroundChat();
			if (current && !current.title && current.cwd === this.settings.workspace) return;
			await this.show(this.startChat(this.settings.workspace));
		});
	}

	/**
	 * Puts a chat on screen and returns its live id. `messages` is set when the
	 * chat had to be loaded from disk, and null when it was already live (the
	 * window has been following it).
	 */
	openChat(key: string): Promise<{ id: string; messages: unknown[] | null; before?: string }> {
		return this.serial(async () => {
			const live = this.conversations.findLive(key);
			if (live) {
				await this.show(live);
				return { id: live.id, messages: null };
			}
			const saved = this.conversations.history.get(key);
			if (!saved) throw new Error("That chat is no longer available.");
			if (saved.cwd !== null && !isDirectory(saved.cwd)) throw new Error(`The folder for this chat is gone: ${saved.cwd}`);

			const chat = await this.createChat(saved.cwd, saved.path);
			chat.title = saved.title;
			// The disk branch includes messages before a compaction. The agent only has its summary.
			let page: HistoryPage;
			try {
				page = await this.conversations.history.first(saved.path, true);
			} catch {
				page = { messages: await chat.agent.getMessages() };
			}
			await this.show(chat);
			return { id: chat.id, ...page };
		});
	}

	/**
	 * A saved chat's conversation, read straight from its file so the window can
	 * show it while the chat's assistant starts. Null when there is nothing to
	 * read ahead: the chat is live, or its file cannot be read.
	 */
	async previewChat(key: string): Promise<HistoryPage | null> {
		if (this.conversations.findLive(key) || !this.conversations.history.get(key)) return null;
		return this.conversations.history.first(key).catch(() => null);
	}

	olderChat(key: string, before: string) {
		return this.conversations.history.page(key, before);
	}

	searchChats(query: string) {
		return this.conversations.history.find(query);
	}

	pinChat(key: string, value: boolean) {
		this.conversations.pin(key, value);
	}

	deleteChat(key: string): Promise<void> {
		return this.serial(async () => {
			const live = this.conversations.findLive(key);
			if (!live && !this.conversations.history.get(key)) throw new Error("That chat is no longer available.");
			const path = live?.path ?? key;
			if (live) {
				const wasForeground = live.id === this.foreground;
				await this.closeChat(live);
				if (wasForeground) await this.show(this.startChat(this.settings.workspace));
			}
			await this.conversations.remove(path, this.options.removeFile);
		});
	}

	renameChat(key: string, title: string): void {
		this.conversations.rename(key, title);
	}

	async prompt(chatId: string, text: string, files: string[]): Promise<void> {
		const chat = this.live.get(chatId);
		if (!chat) throw new Error("This chat is no longer active. Open it again from the list.");
		if (chat.busy) throw new Error("This chat is still working. Wait for it to finish, or stop it first.");
		// One reply at a time: the model server answers a single request, and a
		// second chat would only sit waiting behind the first.
		if ([...this.live.values()].some((other) => other.busy && other.id !== chatId)) {
			throw new Error("Another chat is still working. Wait for it to finish, or stop it first.");
		}
		// The model server answers one request at a time; a title can wait, a message should not.
		this.conversations.cancelTitle();
		const firstMessage = !chat.title;
		if (firstMessage) chat.opening = { request: text };
		chat.title ??= chatTitle(text, files);
		chat.reply = "";
		chat.busy = true;
		chat.stopping = false;
		chat.answerNow = undefined;
		chat.cutShort = false;
		chat.continuations = 0;
		chat.request = text;
		const requestId = ++chat.requestId;
		const previousGrants = chat.attached;
		this.emitChats();
		try {
			await chat.ready;
			if (!this.live.has(chat.id)) throw new Error("This chat is no longer active.");
			if (chat.stopping) {
				this.settled(chat, { type: "agent_settled" }, { type: "desk_cancelled" });
				return;
			}
			if (files.length > 0) {
				const attached = new Set([...chat.attached, ...files.map((file) => realpathSync(file))]);
				if (!chat.path) throw new Error("The assistant could not find the session file for this chat.");
				// The first tool can start before pi acknowledges the prompt. Scope these grants to
				// the live access file until the command succeeds, then persist them for this chat.
				chat.attached = attached;
			}
			if (chat.answerNow === "requested") chat.answerNow = "answering";
			this.writeAccess(chat);
			await chat.agent.prompt(withAttachments(text, files));
			if (chat.path && chat.attached !== previousGrants && this.live.has(chat.id) && chat.requestId === requestId) {
				try {
					writeAttachmentGrants(chat.path, chat.attached);
				} catch {
					this.options.onAgentEvent(chat.id, { type: "extension_ui_request", method: "notify", notifyType: "error",
						message: "Could not save access to the attachments. Attach them again when reopening this chat." });
				}
				this.emitChats();
			}
			// Stop pressed while pi was still taking the message: its abort found no
			// reply to stop, and the reply has begun since.
			if (chat.stopping && chat.busy) await chat.agent.abort();
		} catch (error) {
			if (chat.requestId === requestId) {
				chat.busy = false;
				chat.waitingFor = undefined;
				if (firstMessage && !chat.manualTitle && !chat.replying && (!chat.path || !existsSync(chat.path))) {
					// An unaccepted first message has no saved conversation to return to.
					chat.title = undefined;
					chat.opening = undefined;
				}
				const resetAccess = Boolean(chat.answerNow) || chat.attached !== previousGrants;
				chat.answerNow = undefined;
				chat.attached = previousGrants;
				if (resetAccess && this.live.has(chat.id)) this.writeAccess(chat);
				this.emitChats();
			}
			throw error;
		}
	}

	async stopReply(chatId: string): Promise<void> {
		const chat = this.live.get(chatId);
		if (!chat?.busy) return;
		chat.stopping = true;
		if (chat.answerNow === "interrupting") return;
		// An assistant that failed to start has no reply to stop; sending reports that failure.
		const started = await chat.ready.then(
			() => true,
			() => false,
		);
		if (started && chat.busy && this.live.has(chatId)) await chat.agent.abort();
	}

	answerNow(chatId: string): void {
		const chat = this.live.get(chatId);
		if (!chat?.busy || chat.stopping || chat.answerNow) return;
		chat.answerNow = "requested";
		this.options.onAgentEvent(chat.id, { type: "desk_answer_now" });
		if (chat.replying) void this.interruptToAnswer(chat);
	}

	answerDialog(chatId: string, id: string, response: DialogResponse): void {
		const chat = this.live.get(chatId);
		if (!chat || chat.waitingFor !== id) return;
		chat.agent.answerDialog(id, response);
		chat.waitingFor = undefined;
		this.emitChats();
	}

	/** Folders the user has worked in, most recent first. */
	knownWorkspaces(): string[] {
		const folders = [this.settings.workspace, ...this.conversations.history.list().map((chat) => chat.cwd)];
		return [...new Set(folders.filter((folder): folder is string => typeof folder === "string" && folder.length > 0))];
	}

	setWeb(enabled: boolean): void {
		this.settings = { ...this.settings, web: enabled };
		this.saveSettings();
		for (const chat of this.live.values()) this.writeAccess(chat);
	}

	/** Takes effect on the next tool call, in every live chat. */
	setFullAccess(enabled: boolean, remember = false): void {
		this.settings = { ...this.settings, fullAccess: enabled, rememberFullAccess: enabled && remember };
		this.saveSettings();
		for (const chat of this.live.values()) this.writeAccess(chat);
	}

	setAutoUpdates(enabled: boolean) {
		this.settings = { ...this.settings, autoUpdates: enabled };
		this.saveSettings();
	}

	get busy(): boolean {
		return Boolean(this.work) || [...this.live.values()].some((chat) => chat.busy);
	}

	setTheme(theme: Theme): void {
		this.settings = { ...this.settings, theme };
		this.saveSettings();
	}

	/**
	 * Sets the folder for new chats (or clears it when null). A chat keeps the
	 * folder it started in, so an empty chat on screen is replaced by one in the
	 * new folder.
	 */
	setWorkspace(workspace: string | null): Promise<void> {
		return this.serial(async () => {
			if (workspace === this.settings.workspace) return;
			if (workspace !== null && !isDirectory(workspace)) throw new Error("That folder is no longer available.");
			this.settings = { ...this.settings, workspace };
			this.saveSettings();
			const current = this.foregroundChat();
			if (this.status.phase === "ready" && !current?.title) {
				await this.show(this.startChat(workspace));
			}
		});
	}

	/** Whether the renderer may ask the OS to open this path. */
	canOpen(path: string): boolean {
		// Compared as it is on disk, so neither ".." nor a link can lead out of a folder.
		const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
		const within = (candidate: string, root: string) => {
			const c = normalize(candidate);
			const r = normalize(root);
			return c === r || c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
		};
		const target = realPath(resolve(path));
		const chat = this.foregroundChat();
		if (chat) {
			if (chat.cwd !== null && within(target, realPath(chat.cwd))) return true;
			if (chat.attached.has(target)) return true;
		}
		// With full access the assistant can save elsewhere in the home folder,
		// cloud drives under ~/Library, and external/data drives; keep the exact
		// same guard boundary (protect.ts) when deciding what "Open" may touch.
		const home = realPath(homedir());
		if (this.settings.fullAccess && normalize(target) !== normalize(home)) {
			return protectedFromFullAccess(target, true) === undefined;
		}
		return false;
	}

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		this.conversations.cancelTitle();
		this.work?.abort();
		// Closing the window can race a successful health check. Wait for that startup to
		// release its process before Electron exits.
		await Promise.all([this.stopProcesses(), this.engineStartup]);
	}

	private async launch(): Promise<void> {
		if (this.shuttingDown) return;
		const startup = this.startEngine();
		this.engineStartup = startup;
		try { await startup; }
		finally { if (this.engineStartup === startup) this.engineStartup = undefined; }
	}

	private async startEngine(): Promise<void> {
		const model = summarize(this.model);
		const controller = new AbortController();
		this.work = controller;
		try {
			this.setStatus({ phase: "starting", step: "engine", model });
			const pidFile = join(this.options.dataDir, "llama.pid");
			await stopStaleServer(pidFile);
			if (this.shuttingDown) return;
			const weightsPath = findWeightFile(this.model.weights, this.library.directory);
			if (!weightsPath) throw new Error("The model file is missing.");
			const llama = await startLlamaServer({
				binary: llamaBinary(this.options.runtimeDir),
				model: this.model,
				weightsPath,
				mmprojPath: this.model.mmproj ? findWeightFile(this.model.mmproj, this.library.directory) : undefined,
				logFile: join(this.logDir, "llama.log"),
				pidFile,
				signal: controller.signal,
			});
			if (this.shuttingDown) {
				await llama.stop();
				return;
			}
			this.llama = llama;
			void llama.exited.then(() => {
				if (this.llama !== llama || this.shuttingDown) return;
				void this.stopProcesses();
				this.setStatus({
					phase: "error",
					message: "The model engine stopped unexpectedly.",
					detail: "This can happen when the computer runs low on memory. Close some apps and try again.",
				});
			});
			// The first chat doubles as the check that the assistant itself starts.
			this.setStatus({ phase: "starting", step: "assistant", model });
			if (this.settings.workspace) mkdirSync(this.settings.workspace, { recursive: true });
			else mkdirSync(this.noWorkspaceDir, { recursive: true });
			await this.show(await this.createChat(this.settings.workspace));
			if (!this.shuttingDown && this.llama === llama) this.setStatus({ phase: "ready", model });
		} catch (error) {
			if (this.shuttingDown) return;
			await this.stopProcesses();
			this.setStatus({ phase: "error", message: "The assistant could not start.", detail: errorText(error) });
		} finally {
			this.work = undefined;
		}
	}

	/** Starts an agent for a new chat, or for a saved one when given its session file, and waits until it is up. */
	private async createChat(cwd: string | null, sessionPath?: string): Promise<LiveChat> {
		const chat = this.startChat(cwd, sessionPath);
		try {
			await chat.ready;
		} catch (error) {
			await this.closeChat(chat);
			throw error;
		}
		return chat;
	}

	/**
	 * Starts an agent without waiting for it, so an empty chat can be on screen
	 * at once. `ready` tells when it is up.
	 */
	private startChat(cwd: string | null, sessionPath?: string): LiveChat {
		const llama = this.llama;
		if (!llama || this.shuttingDown) throw new Error("The assistant is not ready yet.");
		const agentCwd = cwd ?? this.noWorkspaceDir;
		if (cwd === null) mkdirSync(this.noWorkspaceDir, { recursive: true });
		const id = `chat-${++this.nextChatId}`;
		const accessFile = join(this.accessDir, `${id}.json`);
		const logFile = join(this.logDir, `agent-${id}.log`);
		const chat: LiveChat = {
			id,
			cwd,
			accessFile,
			attached: sessionPath ? readAttachmentGrants(sessionPath) : new Set(),
			path: sessionPath,
			startedAt: Date.now(),
			busy: false,
			stopping: false,
			replying: false,
			cutShort: false,
			continuations: 0,
			request: "",
			requestId: 0,
			reply: "",
			titleTried: false,
			agent: undefined as unknown as Agent,
			ready: Promise.resolve(),
		};
		this.writeAccess(chat);
		chat.agent = startAgent({
			node: this.options.node,
			runtimeDir: this.options.runtimeDir,
			dataDir: this.options.dataDir,
			workspace: agentCwd,
			accessFile,
			systemPrompt: this.options.benchmark?.instructions ? `${systemPrompt.trimEnd()}\n\n${this.options.benchmark.instructions}` : systemPrompt,
			model: this.model,
			llama,
			logFile,
			onEvent: (event) => {
				if (!this.live.has(id)) return;
				if (event.type === "extension_ui_request" && typeof event.id === "string" &&
					(event.method === "select" || event.method === "confirm" || event.method === "input")) {
					chat.waitingFor = event.id;
					this.emitChats();
				}
				if (event.type === "agent_start") {
					chat.replying = true;
					if (chat.answerNow === "requested" && !chat.stopping) void this.interruptToAnswer(chat);
				}
				if (event.type === "message_start") chat.firstTokenAt = undefined;
				if (event.type === "message_update" && !chat.firstTokenAt) {
					const piece = event.assistantMessageEvent as { delta?: string } | undefined;
					if (piece?.delta) chat.firstTokenAt = Date.now();
				}
				if (event.type === "message_end") {
					const message = event.message as { role?: string; stopReason?: string; content?: unknown; usage?: { output?: number } };
					if (message.role === "assistant") {
						if (chat.firstTokenAt && message.usage?.output && message.stopReason === "stop") {
							this.library.recordSpeed(this.model.id, message.usage.output, Date.now() - chat.firstTokenAt);
						}
						chat.cutShort = message.stopReason === "length";
						chat.reply = messageText(message.content) || chat.reply;
					}
				}
				// Only a settle that follows a start ends the reply.
				if (event.type === "agent_settled" && chat.replying) {
					chat.replying = false;
					if (chat.answerNow === "interrupting") return;
					if (!chat.stopping && !chat.answerNow && chat.cutShort && chat.continuations < (this.options.benchmark?.maxContinuations ?? MAX_CONTINUATIONS)) {
						// The model ran out of room mid-reply. pi has tidied the
						// conversation by now, so carry on without bothering the user.
						chat.cutShort = false;
						chat.continuations++;
						void this.continueReply(chat);
						return;
					}
					const notice = chat.stopping && (chat.answerNow || chat.cutShort) ? { type: "desk_cancelled" }
						: chat.cutShort ? { type: "desk_cut_short" } : undefined;
					this.settled(chat, event, notice);
					return;
				}
				this.options.onAgentEvent(id, slim(event));
			},
		});
		this.live.set(id, chat);
		void chat.agent.exited.then(() => {
			if (!this.live.delete(id) || this.shuttingDown) return;
			// The process died under a chat that was still in use.
			rmSync(accessFile, { force: true });
			this.conversations.remember(chat);
			if (chat.busy) {
				this.options.onAgentEvent(id, { type: "desk_stopped", detail: tail(logFile) });
			}
			if (this.foreground === id) this.foreground = undefined;
			this.emitChats();
		});

		// The first command returns once pi has loaded its extensions and model.
		const starting = sessionPath ? chat.agent.switchSession(sessionPath) : chat.agent.newSession();
		chat.ready = starting
			.then(async () => {
				chat.path ??= await chat.agent.getSessionFile();
				this.conversations.onSessionReady(chat);
			})
			.catch((error) => {
				throw new Error(`The assistant could not start. ${tail(logFile) || errorText(error)}`);
			});
		// A failed start is reported to whoever waits on `ready`; nobody may be waiting yet.
		chat.ready.catch(() => undefined);
		return chat;
	}

	/** Makes a chat the one on screen and lets go of idle chats left behind. */
	private async show(chat: LiveChat): Promise<void> {
		if (!this.live.has(chat.id) || this.shuttingDown) throw new Error("The assistant stopped before this chat could open.");
		this.foreground = chat.id;
		this.conversations.markRead(chat);
		this.emitChats();
		await this.reap();
	}

	/** Stops the agents of chats that are neither on screen nor working. */
	private async reap(): Promise<void> {
		const idle = [...this.live.values()].filter((chat) => !chat.busy && chat.id !== this.foreground);
		await Promise.all(idle.map((chat) => this.closeChat(chat)));
	}

	private async closeChat(chat: LiveChat): Promise<void> {
		this.live.delete(chat.id);
		if (this.foreground === chat.id) this.foreground = undefined;
		// Revoke temporary access immediately, even on a model restart or full application quit.
		try { rmSync(chat.accessFile, { force: true }); }
		catch { /* A Windows reader may still have the file open. Retry when it exits. */ }
		await chat.agent.stop();
		if (existsSync(chat.accessFile)) rmSync(chat.accessFile, { force: true });
	}

	private async continueReply(chat: LiveChat): Promise<void> {
		try {
			await chat.agent.prompt(continuePrompt(chat.request));
		} catch {
			if (!this.live.has(chat.id)) return;
			this.settled(chat, { type: "agent_settled" }, { type: chat.stopping ? "desk_cancelled" : "desk_cut_short" });
		}
	}

	private async interruptToAnswer(chat: LiveChat): Promise<void> {
		chat.answerNow = "interrupting";
		try {
			await chat.agent.abort();
			if (!this.live.has(chat.id)) return;
			if (chat.stopping) {
				this.settled(chat, { type: "agent_settled" }, { type: "desk_cancelled" });
				return;
			}
			chat.cutShort = false;
			chat.answerNow = "answering";
			this.writeAccess(chat);
			await chat.agent.prompt(ANSWER_NOW_PROMPT);
			if (chat.stopping && chat.busy) await chat.agent.abort();
		} catch {
			if (!this.live.has(chat.id)) return;
			const notice = { type: chat.stopping ? "desk_cancelled" : "desk_answer_now_failed" };
			if (chat.replying && chat.answerNow === "interrupting") {
				chat.answerNow = undefined;
				this.options.onAgentEvent(chat.id, { type: "desk_answer_now_failed" });
			} else {
				this.settled(chat, { type: "agent_settled" }, notice);
			}
		}
	}

	/** A reply finished: release the model and flag the chat if nobody was watching. */
	private settled(chat: LiveChat, event: AgentEvent, notice?: AgentEvent): void {
		chat.replying = false;
		chat.busy = false;
		chat.waitingFor = undefined;
		const wasAnswering = chat.answerNow === "answering";
		chat.answerNow = undefined;
		if (wasAnswering) this.writeAccess(chat);
		this.conversations.remember(chat, chat.id !== this.foreground);
		this.emitChats();
		if (notice) this.options.onAgentEvent(chat.id, notice);
		this.options.onAgentEvent(chat.id, event);
		// Before the reap: a chat left behind is closed there, but its title can still be written.
		void this.conversations.name(chat, this.llama, this.model.id);
		void this.serial(() => this.reap());
	}

	private foregroundChat(): LiveChat | undefined {
		return this.foreground ? this.live.get(this.foreground) : undefined;
	}

	private serial<T>(task: () => Promise<T>): Promise<T> {
		const result = this.queue.then(task, task);
		this.queue = result.catch(() => undefined);
		return result;
	}

	private emitChats(): void {
		this.options.onChats(this.chats());
	}

	private async stopProcesses(): Promise<void> {
		const chats = [...this.live.values()];
		const llama = this.llama;
		this.foreground = undefined;
		this.llama = undefined;
		const closing = chats.map((chat) => this.closeChat(chat));
		if (chats.length > 0 && !this.shuttingDown) this.emitChats();
		await Promise.all([...closing, llama?.stop()]);
	}

	private writeAccess(chat: LiveChat): void {
		const access = { requestId: chat.requestId, roots: chat.cwd ? [chat.cwd] : [], files: [...chat.attached], web: this.settings.web, full: this.settings.fullAccess, answerNow: chat.answerNow === "answering" };
		writeFileAtomic(chat.accessFile, JSON.stringify(access, undefined, "\t"), { mode: 0o600 });
	}

	private saveSettings(): void {
		savePreferences(this.settingsFile, this.settings);
		this.options.onSettings(this.settings);
	}

	private setStatus(status: Status): void {
		this.status = status;
		this.options.onStatus(status);
	}
}

/** Launches whose logs are kept, this one included. */
const KEPT_RUNS = 10;

/** Makes a log folder for this launch, named by the time, and removes those of older launches beyond the last few. */
function startLogs(logsDir: string): string {
	mkdirSync(logsDir, { recursive: true });
	const dir = join(logsDir, new Date().toISOString().replace(/[:.]/g, "-"));
	mkdirSync(dir, { recursive: true });
	try {
		const runs = readdirSync(logsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const old of runs.slice(0, -KEPT_RUNS)) rmSync(join(logsDir, old), { recursive: true, force: true });
		// Logs from versions that kept them all in one folder.
		for (const entry of readdirSync(logsDir)) if (entry.endsWith(".log")) rmSync(join(logsDir, entry), { force: true });
	} catch {
		// Old logs that cannot be cleared do no harm.
	}
	return dir;
}

/** INHOUSE_CONTEXT shrinks the context window, to test what happens when it fills up. */
function sized(model: CatalogModel): CatalogModel {
	const context = Number(process.env.INHOUSE_CONTEXT);
	return context > 0 ? { ...model, contextWindow: context, maxTokens: Math.min(model.maxTokens, Math.floor(context / 4)) } : model;
}

/**
 * Each streamed piece of a reply carries the whole reply so far, twice (as
 * `message` and as `partial`). Passed on as is, a long reply would cost more
 * with every word; only the new piece is needed.
 */
function slim(event: AgentEvent): AgentEvent {
	if (event.type !== "message_update" || typeof event.assistantMessageEvent !== "object" || !event.assistantMessageEvent) return event;
	const { partial: _partial, ...piece } = event.assistantMessageEvent as Record<string, unknown>;
	return { type: event.type, assistantMessageEvent: piece };
}

/** The path with links resolved, or as given when nothing is there. */
function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function tail(file: string): string {
	try {
		return readFileSync(file, "utf8").trimEnd().split("\n").slice(-8).join("\n");
	} catch {
		return "";
	}
}
