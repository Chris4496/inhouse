import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChatList, ChatSummary } from "../shared/types.ts";
import type { Agent } from "./agent.ts";
import { History } from "./history.ts";
import type { LlamaServer } from "./llama.ts";
import { removeAttachmentGrants } from "./sessions.ts";
import { generateTitle, TitleStore } from "./titles.ts";

/** A chat with its own assistant process: the one on screen, plus any still working. */
export interface LiveChat {
	id: string;
	agent: Agent;
	/** Settles once the assistant has started; a message sent sooner waits for it. */
	ready: Promise<void>;
	cwd: string | null;
	accessFile: string;
	/** Files the user attached in this chat; readable in addition to its folder. */
	attached: Set<string>;
	/** Session file that pi will write when the first reply is ready. */
	path?: string;
	title?: string;
	startedAt: number;
	/** A message has been sent and its reply is not finished. */
	busy: boolean;
	waitingFor?: string;
	firstTokenAt?: number;
	/** Rename or pin while the first session is still starting. */
	manualTitle?: string;
	pinned?: boolean;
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
	requestId: number;
	/** Text of the latest reply. */
	reply: string;
	/** The first message of a chat begun in this run, and its reply once in; the model titles the chat from them. */
	opening?: { request: string; reply?: string };
	/** The model was asked for a title and gave nothing usable; it is not asked again. */
	titleTried: boolean;
}

/** Reconcile live chats with the saved index. The supervisor owns opening and closing processes. */
export class Conversations {
	readonly history: History;
	private readonly titles: TitleStore;
	private readonly sessionDir: string;
	private readonly live: ReadonlyMap<string, LiveChat>;
	private readonly unread = new Set<string>();
	private readonly changed: () => void;
	private titling?: AbortController;
	private titlingPath?: string;

	constructor(dataDir: string, live: ReadonlyMap<string, LiveChat>, changed: () => void, noWorkspaceDir?: string) {
		this.live = live;
		this.changed = changed;
		this.sessionDir = join(dataDir, "sessions");
		this.history = new History(this.sessionDir, join(dataDir, "pins.json"), noWorkspaceDir);
		this.titles = new TitleStore(join(dataDir, "titles.json"));
	}

	list(active: string | undefined, workspace: string | null): ChatList {
		const saved = this.history.list();
		const savedPaths = new Set(saved.map((chat) => chat.path));
		const liveByPath = new Map<string, LiveChat>();
		for (const chat of this.live.values()) if (chat.path) liveByPath.set(chat.path, chat);

		const chats: ChatSummary[] = saved.map((chat) => {
			const live = liveByPath.get(chat.path);
			return {
				...chat,
				title: this.titles.get(chat.path) ?? chat.title,
				pinned: this.history.pinned(chat.path),
				key: chat.path,
				id: live?.id,
				running: live?.busy ?? false,
				waiting: Boolean(live?.waitingFor),
				unread: this.unread.has(chat.path),
			};
		});
		// A chat whose first reply is still being written has no file on disk yet.
		for (const chat of this.live.values()) {
			if (!chat.title || (chat.path && savedPaths.has(chat.path))) continue;
			chats.push({
				key: chat.path ?? chat.id,
				pinned: chat.path ? this.history.pinned(chat.path) : chat.pinned,
				id: chat.id,
				path: chat.path,
				title: chat.title,
				cwd: chat.cwd,
				modified: chat.startedAt,
				running: chat.busy,
				waiting: Boolean(chat.waitingFor),
				unread: false,
			});
		}
		chats.sort((a, b) => b.modified - a.modified);
		const foreground = active ? this.live.get(active) : undefined;
		return { chats, foreground: foreground?.id, foregroundCwd: foreground ? foreground.cwd : workspace, grants: [...(foreground?.attached ?? [])] };
	}

	findLive(key: string): LiveChat | undefined {
		return this.live.get(key) ?? [...this.live.values()].find((chat) => chat.path === key);
	}

	pin(key: string, value: boolean) {
		const live = this.findLive(key);
		if (!live && !this.history.get(key)) throw new Error("That chat is no longer available.");
		if (live) live.pinned = value;
		const path = live?.path ?? this.history.get(key)?.path;
		if (path) this.history.pin(path, value);
		this.changed();
	}

	rename(key: string, title: string): void {
		const cleaned = title.replace(/\s+/g, " ").trim().slice(0, 80);
		if (!cleaned) return;
		const live = this.findLive(key);
		if (!live && !this.history.get(key)) throw new Error("That chat is no longer available.");
		const path = live?.path ?? key;
		this.cancelTitle(path);
		if (live) {
			live.manualTitle = cleaned;
			live.title = cleaned;
			live.titleTried = true;
		}
		if (dirname(path) === this.sessionDir && path.endsWith(".jsonl")) {
			this.titles.set(path, cleaned);
		}
		this.changed();
	}

	/** A message, rename, deletion or model change takes priority over a generated title. */
	cancelTitle(path?: string) {
		if (path && path !== this.titlingPath) return;
		this.titling?.abort();
		this.titling = undefined;
		this.titlingPath = undefined;
	}

	async remove(path: string, removeFile: (path: string) => Promise<void>) {
		this.cancelTitle(path);
		if (dirname(path) === this.sessionDir && path.endsWith(".jsonl")) {
			if (existsSync(path)) await removeFile(path);
			removeAttachmentGrants(path);
			this.unread.delete(path);
			this.history.remove(path);
			this.titles.delete(path);
		}
		this.changed();
	}

	onSessionReady(chat: LiveChat) {
		if (!chat.path || !this.live.has(chat.id)) return;
		if (chat.manualTitle) this.titles.set(chat.path, chat.manualTitle);
		if (chat.pinned !== undefined) this.history.pin(chat.path, chat.pinned);
	}

	markRead(chat: LiveChat) {
		if (chat.path) this.unread.delete(chat.path);
	}

	/** Update one record at the end of a turn. A blank session has no disk entry yet. */
	remember(chat: LiveChat, unread = false): void {
		if (!chat.path || !chat.title || !existsSync(chat.path)) return;
		if (unread) this.unread.add(chat.path);
		this.history.note({ path: chat.path, title: chat.title, cwd: chat.cwd, modified: Date.now() });
	}

	/**
	 * Replaces the placeholder title (the first line of the first message) with
	 * one the model writes from the message and its reply. Done once per chat,
	 * after a reply, when the model server has nothing else to do.
	 */
	async name(chat: LiveChat, llama: LlamaServer | undefined, modelId: string): Promise<void> {
		const { path } = chat;
		if (!path || !llama || chat.stopping || chat.titleTried || this.titles.get(path) || this.titling || !existsSync(path)) return;
		if ([...this.live.values()].some((other) => other.busy)) return;
		// A chat reopened from disk is titled from its first line alone: its latest reply may be about anything.
		if (chat.opening) chat.opening.reply ??= chat.reply;
		const request = chat.opening?.request.trim() || chat.title || "";
		if (!request) return;

		const titling = new AbortController();
		this.titling = titling;
		this.titlingPath = path;
		try {
			const title = await generateTitle(llama, modelId, request, chat.opening?.reply ?? "", titling.signal);
			chat.titleTried = true;
			if (!title || titling.signal.aborted || this.titles.get(path) || !existsSync(path)) return;
			this.titles.set(path, title);
			this.changed();
		} catch {
			// Interrupted by a new message, or the server is busy or gone. An
			// interrupted chat is tried again after its next reply.
			if (!titling.signal.aborted) chat.titleTried = true;
		} finally {
			if (this.titling === titling) {
				this.titling = undefined;
				this.titlingPath = undefined;
			}
		}
	}

}
