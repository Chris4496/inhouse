import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import systemPrompt from "../../agent/SYSTEM.md";
import { protectedFromFullAccess } from "../../agent/extensions/protect.ts";
import { ANSWER_NOW_PROMPT, continuePrompt, messageText, withAttachments } from "../shared/attachments.ts";
import type { AgentEvent, CatalogModel, ChatList, ChatSummary, DialogResponse, ModelChoice, Settings, Status, Theme } from "../shared/types.ts";
import { type Agent, startAgent } from "./agent.ts";
import { writeFileAtomic } from "./files.ts";
import { type LlamaServer, llamaBinary, startLlamaServer, stopStaleServer } from "./llama.ts";
import { downloadWeightFile, findWeightFile, freeDiskBytes, getModel, modelChoices, partialWeightBytes, pickModel, summarize, weightFiles } from "./models.ts";
import { chatTitle, listChats, readAttachmentGrants, readMessages, removeAttachmentGrants, writeAttachmentGrants } from "./sessions.ts";
import { generateTitle, TitleStore } from "./titles.ts";

export interface SupervisorOptions {
	/** Directory holding agent/, llama/, python/ and bin/. */
	runtimeDir: string;
	/** Per-user data: models, sessions, logs, settings. */
	dataDir: string;
	/** Used when the user has not chosen a folder yet. */
	defaultWorkspace: string;
	node: { command: string; env: Record<string, string> };
	onStatus(status: Status): void;
	onSettings(settings: Settings): void;
	/** An event from one chat's assistant, tagged with the chat's live id. */
	onAgentEvent(chatId: string, event: AgentEvent): void;
	onChats(chats: ChatList): void;
	/** Removes a saved chat's file (the app moves it to the Trash). */
	removeFile(path: string): Promise<void>;
}

/** A chat with its own assistant process: the one on screen, plus any still working. */
interface LiveChat {
	id: string;
	agent: Agent;
	/** Settles once the assistant has started; a message sent sooner waits for it. */
	ready: Promise<void>;
	cwd: string;
	accessFile: string;
	/** Files the user attached in this chat; readable in addition to its folder. */
	attached: Set<string>;
	/** Session file that pi will write when the first reply is ready. */
	path?: string;
	title?: string;
	startedAt: number;
	/** A message has been sent and its reply is not finished. */
	busy: boolean;
	/** Stop was requested for the current reply. */
	stopping: boolean;
	answerNow?: "requested" | "interrupting" | "answering";
	/** The agent has begun working on that message. */
	replying: boolean;
	/** The latest reply stopped because the model ran out of room. */
	cutShort: boolean;
	/** Times the app has asked the model to carry on during this reply. */
	continuations: number;
	/** The user's latest message, repeated to the model when a reply is carried on. */
	request: string;
	/** Text of the latest reply. */
	reply: string;
	/** The first message of a chat begun in this run, and its reply once in; the model titles the chat from them. */
	opening?: { request: string; reply?: string };
	/** The model was asked for a title and gave nothing usable; it is not asked again. */
	titleTried: boolean;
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
	/** The models offered to the user; the one in use is among them. */
	private readonly choices: CatalogModel[];
	private readonly modelsDir: string;
	private readonly accessDir: string;
	private readonly settingsFile: string;
	private readonly sessionDir: string;
	/** This run's logs: one folder per launch, so a crash's logs survive the next one. */
	private readonly logDir: string;
	private readonly live = new Map<string, LiveChat>();
	private readonly unread = new Set<string>();
	private foreground: string | undefined;
	private nextChatId = 0;
	private llama: LlamaServer | undefined;
	private work: AbortController | undefined;
	private readonly titles: TitleStore;
	/** The title request in flight, if any. It gives way to a new message. */
	private titling: AbortController | undefined;
	private shuttingDown = false;
	/** Runs chat switches one after another, so quick clicks cannot interleave. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(options: SupervisorOptions) {
		this.options = options;
		this.modelsDir = join(options.dataDir, "models");
		this.accessDir = join(options.dataDir, "access");
		this.settingsFile = join(options.dataDir, "settings.json");
		this.sessionDir = join(options.dataDir, "sessions");
		this.titles = new TitleStore(join(options.dataDir, "titles.json"));
		this.logDir = startLogs(join(options.dataDir, "logs"));
		rmSync(this.accessDir, { recursive: true, force: true });
		mkdirSync(this.accessDir, { recursive: true });

		// INHOUSE_MODEL overrides the automatic and the saved choice (for testing other tiers).
		const override = process.env.INHOUSE_MODEL ? getModel(process.env.INHOUSE_MODEL) : undefined;
		let model = override ?? pickModel(totalmem());
		this.choices = modelChoices(totalmem());
		if (!this.choices.includes(model)) this.choices.unshift(model);

		this.settings = { workspace: options.defaultWorkspace, web: true, theme: "system", fullAccess: false, model: model.id };
		try {
			const saved = JSON.parse(readFileSync(this.settingsFile, "utf8")) as Partial<Settings>;
			if (typeof saved.workspace === "string" && isDirectory(saved.workspace)) this.settings.workspace = saved.workspace;
			if (saved.theme === "light" || saved.theme === "dark") this.settings.theme = saved.theme;
			if (saved.fullAccess === true) this.settings.fullAccess = true;
			if (!override) model = this.choices.find((choice) => choice.id === saved.model) ?? model;
			// Search is deliberately not restored: it starts on at every launch, and
			// switching it off lasts until the app is quit.
		} catch {
			// First run.
		}

		this.settings.model = model.id;
		this.model = sized(model);
	}

	/** Brings the app to "ready", or to "needs-model" if the weights are missing. */
	async start(): Promise<void> {
		this.setStatus({ phase: "checking" });
		if (!existsSync(llamaBinary(this.options.runtimeDir))) {
			this.setStatus({
				phase: "error",
				message: "Part of the app is missing.",
				detail: `No runtime found at ${this.options.runtimeDir}. Run "npm run bundle".`,
			});
			return;
		}
		try {
			const missing = weightFiles(this.model).filter((file) => !findWeightFile(file, this.modelsDir));
			if (missing.length > 0) {
				mkdirSync(this.modelsDir, { recursive: true });
				this.setStatus({
					phase: "needs-model",
					model: summarize(this.model),
					remainingBytes: missing.reduce((bytes, file) => bytes + file.size - partialWeightBytes(file, this.modelsDir), 0),
					freeDiskBytes: await freeDiskBytes(this.modelsDir),
				});
				return;
			}
		} catch (error) {
			this.setStatus({ phase: "error", message: "The model folder could not be opened.", detail: errorText(error) });
			return;
		}
		await this.launch();
	}

	async downloadModel(): Promise<void> {
		if (this.status.phase !== "needs-model") return;
		const model = summarize(this.model);
		const controller = new AbortController();
		this.work = controller;
		const files = weightFiles(this.model);
		const totalBytes = model.downloadBytes;
		const received = new Map<string, number>();
		for (const file of files) received.set(file.file, findWeightFile(file, this.modelsDir) ? file.size : partialWeightBytes(file, this.modelsDir));

		let lastEmit = 0;
		let lastBytes = 0;
		let bytesPerSecond = 0;
		const report = (force: boolean): void => {
			const now = Date.now();
			if (!force && now - lastEmit < 250) return;
			const receivedBytes = [...received.values()].reduce((sum, bytes) => sum + bytes, 0);
			if (lastEmit > 0 && now > lastEmit) {
				const instant = ((receivedBytes - lastBytes) * 1000) / (now - lastEmit);
				bytesPerSecond = bytesPerSecond === 0 ? instant : bytesPerSecond * 0.8 + instant * 0.2;
			}
			lastEmit = now;
			lastBytes = receivedBytes;
			this.setStatus({ phase: "downloading", model, receivedBytes, totalBytes, bytesPerSecond });
		};

		try {
			report(true);
			for (const file of files) {
				if (findWeightFile(file, this.modelsDir)) continue;
				await downloadWeightFile(
					file,
					this.modelsDir,
					controller.signal,
					(bytes) => {
						received.set(file.file, bytes);
						report(false);
					},
					() => this.setStatus({ phase: "verifying", model }),
				);
			}
		} catch (error) {
			if (controller.signal.aborted) {
				// A cancelled download keeps its partial file and resumes next time.
				if (!this.shuttingDown) await this.start();
				return;
			}
			this.setStatus({
				phase: "error",
				message: "The download did not finish.",
				detail: `${errorText(error)} Your progress is saved; try again to continue.`,
			});
			return;
		} finally {
			this.work = undefined;
		}
		await this.launch();
	}

	cancelDownload(): void {
		this.work?.abort();
	}

	retry(): Promise<void> {
		return this.serial(async () => {
			if (this.status.phase !== "error" || this.shuttingDown) return;
			await this.stopProcesses();
			await this.start();
		});
	}

	models(): ModelChoice[] {
		return this.choices.map((model) => ({
			...summarize(model),
			installed: weightFiles(model).every((file) => findWeightFile(file, this.modelsDir)),
		}));
	}

	/**
	 * Switches to another model. The engine holds one model at a time, so it and
	 * every chat's assistant are restarted; a model that is not on this Mac yet
	 * leads to the download screen, from which the user can also switch back.
	 */
	setModel(id: string): Promise<void> {
		return this.serial(async () => {
			const model = this.choices.find((choice) => choice.id === id);
			if (!model || model.id === this.model.id) return;
			// Not while something is in flight: a download is paused first, a reply stopped or awaited.
			const { phase } = this.status;
			if (phase !== "ready" && phase !== "needs-model" && phase !== "error") return;
			if ([...this.live.values()].some((chat) => chat.busy)) {
				throw new Error("A chat is still working. Wait for it to finish, or stop it first.");
			}
			this.titling?.abort();
			await this.stopProcesses();
			this.model = sized(model);
			this.settings = { ...this.settings, model: model.id };
			this.saveSettings();
			await this.start();
		});
	}

	chats(): ChatList {
		const saved = listChats(this.sessionDir);
		const savedPaths = new Set(saved.map((chat) => chat.path));
		const liveByPath = new Map<string, LiveChat>();
		for (const chat of this.live.values()) if (chat.path) liveByPath.set(chat.path, chat);

		const chats: ChatSummary[] = saved.map((chat) => {
			const live = liveByPath.get(chat.path);
			return {
				...chat,
				title: this.titles.get(chat.path) ?? chat.title,
				key: chat.path,
				id: live?.id,
				running: live?.busy ?? false,
				unread: this.unread.has(chat.path),
			};
		});
		// A chat whose first reply is still being written has no file on disk yet.
		for (const chat of this.live.values()) {
			if (!chat.title || (chat.path && savedPaths.has(chat.path))) continue;
			chats.push({
				key: chat.path ?? chat.id,
				id: chat.id,
				path: chat.path,
				title: chat.title,
				cwd: chat.cwd,
				modified: chat.startedAt,
				running: chat.busy,
				unread: false,
			});
		}
		chats.sort((a, b) => b.modified - a.modified);
		const foreground = this.foreground ? this.live.get(this.foreground) : undefined;
		return { chats, foreground: foreground?.id, foregroundCwd: foreground?.cwd ?? this.settings.workspace };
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
	openChat(key: string): Promise<{ id: string; messages: unknown[] | null }> {
		return this.serial(async () => {
			const live = this.findLive(key);
			if (live) {
				await this.show(live);
				return { id: live.id, messages: null };
			}
			const saved = listChats(this.sessionDir).find((chat) => chat.path === key);
			if (!saved) throw new Error("That chat is no longer available.");
			if (!isDirectory(saved.cwd)) throw new Error(`The folder for this chat is gone: ${saved.cwd}`);

			const chat = await this.createChat(saved.cwd, saved.path);
			chat.title = saved.title;
			// Read from the file rather than asked of pi: once pi has tidied a long
			// conversation it holds only a summary of the start, and the window shows it all.
			let messages: unknown[];
			try {
				messages = readMessages(saved.path);
			} catch {
				messages = await chat.agent.getMessages();
			}
			await this.show(chat);
			return { id: chat.id, messages };
		});
	}

	/**
	 * A saved chat's conversation, read straight from its file so the window can
	 * show it while the chat's assistant starts. Null when there is nothing to
	 * read ahead: the chat is live, or its file cannot be read.
	 */
	previewChat(key: string): unknown[] | null {
		if (this.findLive(key) || dirname(key) !== this.sessionDir || !key.endsWith(".jsonl")) return null;
		try {
			return readMessages(key);
		} catch {
			return null;
		}
	}

	deleteChat(key: string): Promise<void> {
		return this.serial(async () => {
			const live = this.findLive(key);
			const path = live?.path ?? key;
			if (live) {
				const wasForeground = live.id === this.foreground;
				await this.closeChat(live);
				if (wasForeground) await this.show(this.startChat(this.settings.workspace));
			}
			if (dirname(path) === this.sessionDir && path.endsWith(".jsonl") && existsSync(path)) {
				await this.options.removeFile(path);
				removeAttachmentGrants(path);
			}
			this.unread.delete(path);
			this.titles.delete(path);
			this.emitChats();
		});
	}

	renameChat(key: string, title: string): void {
		const cleaned = title.replace(/\s+/g, " ").trim().slice(0, 80);
		if (!cleaned) return;
		const live = this.findLive(key);
		const path = live?.path ?? key;
		if (live) {
			live.title = cleaned;
			live.titleTried = true;
		}
		if (dirname(path) === this.sessionDir && path.endsWith(".jsonl")) {
			this.titles.set(path, cleaned);
		}
		this.emitChats();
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
		this.titling?.abort();
		if (!chat.title) chat.opening = { request: text };
		chat.title ??= chatTitle(text, files);
		chat.reply = "";
		chat.busy = true;
		chat.stopping = false;
		chat.answerNow = undefined;
		chat.cutShort = false;
		chat.continuations = 0;
		chat.request = text;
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
				writeAttachmentGrants(chat.path, attached);
				chat.attached = attached;
			}
			if (chat.answerNow === "requested") chat.answerNow = "answering";
			this.writeAccess(chat);
			await chat.agent.prompt(withAttachments(text, files));
			// Stop pressed while pi was still taking the message: its abort found no
			// reply to stop, and the reply has begun since.
			if (chat.stopping && chat.busy) await chat.agent.abort();
		} catch (error) {
			chat.busy = false;
			if (chat.answerNow && this.live.has(chat.id)) {
				chat.answerNow = undefined;
				this.writeAccess(chat);
			}
			this.emitChats();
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
		this.live.get(chatId)?.agent.answerDialog(id, response);
	}

	/** Folders the user has worked in, most recent first. */
	knownWorkspaces(): string[] {
		return [...new Set([this.settings.workspace, ...listChats(this.sessionDir).map((chat) => chat.cwd)])];
	}

	setWeb(enabled: boolean): void {
		this.settings = { ...this.settings, web: enabled };
		this.saveSettings();
		for (const chat of this.live.values()) this.writeAccess(chat);
	}

	/** Takes effect on the next tool call, in every live chat. */
	setFullAccess(enabled: boolean): void {
		this.settings = { ...this.settings, fullAccess: enabled };
		this.saveSettings();
		for (const chat of this.live.values()) this.writeAccess(chat);
	}

	setTheme(theme: Theme): void {
		this.settings = { ...this.settings, theme };
		this.saveSettings();
	}

	/**
	 * Sets the folder for new chats. A chat keeps the folder it started in, so
	 * an empty chat on screen is replaced by one in the new folder.
	 */
	setWorkspace(workspace: string): Promise<void> {
		return this.serial(async () => {
			if (workspace === this.settings.workspace) return;
			if (!isDirectory(workspace)) throw new Error("That folder is no longer available.");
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
		for (const chat of this.live.values()) {
			const cwd = realPath(chat.cwd);
			if (within(target, cwd) || chat.attached.has(target)) return true;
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
		this.titling?.abort();
		this.work?.abort();
		await this.stopProcesses();
	}

	private async launch(): Promise<void> {
		const model = summarize(this.model);
		const controller = new AbortController();
		this.work = controller;
		try {
			this.setStatus({ phase: "starting", step: "engine", model });
			const pidFile = join(this.options.dataDir, "llama.pid");
			await stopStaleServer(pidFile);
			const weightsPath = findWeightFile(this.model.weights, this.modelsDir);
			if (!weightsPath) throw new Error("The model file is missing.");
			const llama = await startLlamaServer({
				binary: llamaBinary(this.options.runtimeDir),
				model: this.model,
				weightsPath,
				mmprojPath: this.model.mmproj ? findWeightFile(this.model.mmproj, this.modelsDir) : undefined,
				logFile: join(this.logDir, "llama.log"),
				pidFile,
				signal: controller.signal,
			});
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
			mkdirSync(this.settings.workspace, { recursive: true });
			await this.show(await this.createChat(this.settings.workspace));
			this.setStatus({ phase: "ready", model });
		} catch (error) {
			if (this.shuttingDown) return;
			await this.stopProcesses();
			this.setStatus({ phase: "error", message: "The assistant could not start.", detail: errorText(error) });
		} finally {
			this.work = undefined;
		}
	}

	/** Starts an agent for a new chat, or for a saved one when given its session file, and waits until it is up. */
	private async createChat(cwd: string, sessionPath?: string): Promise<LiveChat> {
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
	private startChat(cwd: string, sessionPath?: string): LiveChat {
		const llama = this.llama;
		if (!llama) throw new Error("The assistant is not ready yet.");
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
			workspace: cwd,
			accessFile,
			systemPrompt,
			model: this.model,
			llama,
			logFile,
			onEvent: (event) => {
				if (!this.live.has(id)) return;
				if (event.type === "agent_start") {
					chat.replying = true;
					if (chat.answerNow === "requested" && !chat.stopping) void this.interruptToAnswer(chat);
				}
				if (event.type === "message_end") {
					const message = event.message as { role?: string; stopReason?: string; content?: unknown };
					if (message.role === "assistant") {
						chat.cutShort = message.stopReason === "length";
						chat.reply = messageText(message.content) || chat.reply;
					}
				}
				// Only a settle that follows a start ends the reply.
				if (event.type === "agent_settled" && chat.replying) {
					chat.replying = false;
					if (chat.answerNow === "interrupting") return;
					if (!chat.stopping && !chat.answerNow && chat.cutShort && chat.continuations < MAX_CONTINUATIONS) {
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
		this.foreground = chat.id;
		if (chat.path) this.unread.delete(chat.path);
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
		rmSync(chat.accessFile, { force: true });
		await chat.agent.stop();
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
		const wasAnswering = chat.answerNow === "answering";
		chat.answerNow = undefined;
		if (wasAnswering) this.writeAccess(chat);
		if (chat.path && chat.id !== this.foreground && existsSync(chat.path)) this.unread.add(chat.path);
		this.emitChats();
		if (notice) this.options.onAgentEvent(chat.id, notice);
		this.options.onAgentEvent(chat.id, event);
		// Before the reap: a chat left behind is closed there, but its title can still be written.
		void this.nameChat(chat);
		void this.serial(() => this.reap());
	}

	/**
	 * Replaces the placeholder title (the first line of the first message) with
	 * one the model writes from the message and its reply. Done once per chat,
	 * after a reply, when the model server has nothing else to do.
	 */
	private async nameChat(chat: LiveChat): Promise<void> {
		const { path } = chat;
		const llama = this.llama;
		if (!path || !llama || chat.stopping || chat.titleTried || this.titles.get(path) || this.titling || !existsSync(path)) return;
		if ([...this.live.values()].some((other) => other.busy)) return;
		// A chat reopened from disk is titled from its first line alone: its latest reply may be about anything.
		if (chat.opening) chat.opening.reply ??= chat.reply;
		const request = chat.opening?.request.trim() || chat.title || "";
		if (!request) return;

		const titling = new AbortController();
		this.titling = titling;
		try {
			const title = await generateTitle(llama, this.model.id, request, chat.opening?.reply ?? "", titling.signal);
			chat.titleTried = true;
			if (!title || !existsSync(path)) return;
			this.titles.set(path, title);
			this.emitChats();
		} catch {
			// Interrupted by a new message, or the server is busy or gone. An
			// interrupted chat is tried again after its next reply.
			if (!titling.signal.aborted) chat.titleTried = true;
		} finally {
			if (this.titling === titling) this.titling = undefined;
		}
	}

	private foregroundChat(): LiveChat | undefined {
		return this.foreground ? this.live.get(this.foreground) : undefined;
	}

	private findLive(key: string): LiveChat | undefined {
		return this.live.get(key) ?? [...this.live.values()].find((chat) => chat.path === key);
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
		this.live.clear();
		this.foreground = undefined;
		this.llama = undefined;
		if (chats.length > 0 && !this.shuttingDown) this.emitChats();
		await Promise.all(chats.map((chat) => chat.agent.stop()));
		await llama?.stop();
	}

	private writeAccess(chat: LiveChat): void {
		const access = { roots: [chat.cwd], files: [...chat.attached], web: this.settings.web, full: this.settings.fullAccess, answerNow: chat.answerNow === "answering" };
		writeFileAtomic(chat.accessFile, JSON.stringify(access, undefined, "\t"), { mode: 0o600 });
	}

	private saveSettings(): void {
		writeFileAtomic(this.settingsFile, JSON.stringify({ workspace: this.settings.workspace, theme: this.settings.theme, fullAccess: this.settings.fullAccess, model: this.settings.model }, undefined, "\t"));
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
