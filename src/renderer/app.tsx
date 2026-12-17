import { type DragEvent, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AppPlatform, ChatList, ChatSummary, DeskApi, DialogResponse, Settings, Status, UpdateState } from "../shared/types.ts";
import { fileName } from "./chat-elements.tsx";
import { ComposeIcon, DeleteChatDialog, FolderIcon, ModelPicker, ProjectPicker, SidebarIcon } from "./chrome.tsx";
import { DialogSheet, Logo, Setup, useSlidingText } from "./components.tsx";
import { Conversation } from "./conversation.tsx";
import { Composer } from "./composer.tsx";
import { blank, draftsReducer } from "./drafts.ts";
import { UpdatePanel } from "./updates.tsx";
import { Models } from "./models.tsx";
import { Sidebar } from "./sidebar.tsx";
import { platformCopy } from "./platform.ts";
import { type ChatAction, type ChatState, chatReducer, chatsReducer, initialChat, type Item } from "./state.ts";
import { button, cn, ghostButton, iconButton, primaryButton } from "./ui.ts";

declare global {
	interface Window {
		desk: DeskApi;
	}
}

interface Starter {
	title: string;
	/** Number of files to ask for before sending. */
	files?: number;
	prompt: string;
}

const STARTERS: Starter[] = [
	{
		title: "Summarise a document",
		files: 1,
		prompt: "Summarise the attached document. Give the main points, any decisions, and any actions with owners and dates.",
	},
	{
		title: "Compare two documents",
		files: 2,
		prompt: "Read both attached files, one at a time. Compare what stayed the same and what changed or conflicts in a table. Name both files in the column headers. Cite the line numbers before │ for the changed items.",
	},
	{ title: "Research a topic", prompt: "Research this and give me a short briefing with sources: " },
	{ title: "Find a file", prompt: "Find a file in the shared folder: " },
	{ title: "Draft an email", prompt: "Draft a short, polite email to [who] about [what]. " },
];

function greeting(): string {
	const hour = new Date().getHours();
	if (hour < 5) return "Working late";
	if (hour < 12) return "Good morning";
	if (hour < 18) return "Good afternoon";
	return "Good evening";
}

/** A token count kept short: 84, 13.1k. */
function formatTokens(count: number): string {
	return count < 1000 ? String(count) : `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
}

function readCollapsed(): boolean {
	try {
		return localStorage.getItem("sidebar") === "collapsed";
	} catch {
		return false;
	}
}

function App() {
	const [status, setStatus] = useState<Status>({ phase: "checking" });
	const [settings, setSettings] = useState<Settings>({ workspace: "", web: false, autoUpdates: false, theme: "system", fullAccess: false, rememberFullAccess: false, model: "" });
	const [chats, setChats] = useState<ChatList>({ chats: [], foregroundCwd: "", grants: [] });
	const [conversations, dispatchChats] = useReducer(chatsReducer, {});
	const [drafts, changeDraft] = useReducer(draftsReducer, {});
	const keys = useRef(new Map<string, string>());
	const sending = useRef(false);
	const foregroundId = useRef<string>(undefined);
	const [models, setModels] = useState(false);
	const [updates, setUpdates] = useState<UpdateState>({ phase: "unavailable", version: "" });
	const [showUpdates, setShowUpdates] = useState(false);
	const [find, setFind] = useState(false);
	const [error, setError] = useState<string>();
	const [dragging, setDragging] = useState(false);
	const dragDepth = useRef(0);
	const [collapsed, setCollapsed] = useState(readCollapsed);
	const [fullscreen, setFullscreen] = useState(false);
	const [platform, setPlatform] = useState<AppPlatform>("mac");
	/** Chat the user just clicked, highlighted while its assistant starts. */
	const [opening, setOpening] = useState<string>();
	/** The latest chat clicked, so a slower earlier click cannot undo it. */
	const openingKey = useRef<string>(undefined);
	/** A saved chat read from disk, shown until its assistant has started. */
	const [preview, setPreview] = useState<{ key: string; chat: ChatState }>();
	/** Chat awaiting confirmation before moving to the Trash. */
	const [pendingDelete, setPendingDelete] = useState<ChatSummary>();
	const scroller = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const pinned = useRef(true);

	useEffect(() => {
		void window.desk.updateState().then(setUpdates);
		void window.desk.getSnapshot().then((snapshot) => {
			setStatus(snapshot.status);
			setSettings(snapshot.settings);
			setChats(snapshot.chats);
			setFullscreen(snapshot.fullscreen);
			setPlatform(snapshot.platform);
		});
		const unsubscribe = [
			window.desk.onStatus(setStatus),
			window.desk.onUpdates(setUpdates),
			window.desk.onSettings(setSettings),
			window.desk.onChats(setChats),
			window.desk.onFullscreen(setFullscreen),
			window.desk.onAgentEvent((chatId, event) => dispatchChats({ type: "chat", chatId, action: { type: "agent", event, at: Date.now() } })),
		];
		return () => {
			for (const off of unsubscribe) off();
		};
	}, []);

	// Scrollbars appear only while something is scrolling: mark the scrolling
	// element as "on", and as "off" shortly after the last movement.
	useEffect(() => {
		const timers = new WeakMap<Element, number>();
		const onScroll = (event: Event) => {
			const element = event.target;
			if (!(element instanceof HTMLElement)) return;
			element.dataset.scrolling = "on";
			window.clearTimeout(timers.get(element));
			timers.set(
				element,
				// "off" rather than removing it: the attribute carries the fade-out.
				window.setTimeout(() => {
					element.dataset.scrolling = "off";
				}, 800),
			);
		};
		// Scroll events do not bubble, so listen in the capture phase.
		document.addEventListener("scroll", onScroll, true);
		return () => document.removeEventListener("scroll", onScroll, true);
	}, []);

	const ready = status.phase === "ready";
	const chatId = chats.foreground;
	foregroundId.current = chatId;
	const active = chatId ? chats.chats.find((entry) => entry.id === chatId) : undefined;
	const draftKey = active?.key ?? `new:${chats.foregroundCwd}`;
	const { text: draft, files } = drafts[draftKey] ?? blank;
	const setDraft = (text: string) => changeDraft({ type: "text", key: draftKey, text });
	// A first message gives a draft a durable session path. A chat reopened
	// later has a different live id but the same path.
	useLayoutEffect(() => {
		const bind = (id: string, key: string) => {
			const previous = keys.current.get(id);
			if (previous && previous !== key) changeDraft({ type: "move", key: previous, to: key });
			keys.current.set(id, key);
		};
		const live = new Set<string>();
		for (const entry of chats.chats) {
			if (!entry.id) continue;
			bind(entry.id, entry.key);
			live.add(entry.id);
		}
		// A rejected first send can also move back from a temporary session to a blank chat.
		if (chatId) {
			live.add(chatId);
			bind(chatId, draftKey);
		}
		if (!sending.current) for (const id of keys.current.keys()) if (!live.has(id)) keys.current.delete(id);
	}, [chats, chatId, draftKey]);
	const chat = preview?.chat ?? ((chatId && conversations[chatId]) || initialChat);
	// Only one chat replies at a time; the others can be read meanwhile.
	const question = chats.chats.find((entry) => entry.waiting && entry.id !== chatId);
	const busyElsewhere = chats.chats.some((entry) => entry.running && entry.id !== chatId);
	const dispatch = useCallback(
		(action: ChatAction) => {
			if (chatId) dispatchChats({ type: "chat", chatId, action });
		},
		[chatId],
	);

	// A restarted engine has no live chats.
	useEffect(() => {
		if (!ready) {
			dispatchChats({ type: "clear" });
			setPendingDelete(undefined);
		}
	}, [ready]);

	// Conversations are kept only for chats that still have an assistant running.
	useEffect(() => {
		const ids = chats.chats.flatMap((entry) => (entry.id ? [entry.id] : []));
		if (chats.foreground) ids.push(chats.foreground);
		dispatchChats({ type: "keep", ids });
	}, [chats]);

	// Follow new output unless the user has scrolled up to read.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs whenever the conversation changes
	useEffect(() => {
		const element = scroller.current;
		if (element && pinned.current) element.scrollTop = element.scrollHeight;
	}, [chat]);

	// Switching chats lands at the latest message, ready to type.
	useEffect(() => {
		pinned.current = true;
		setFind(false);
		if (chatId) input.current?.focus();
	}, [chatId]);

	const empty = chat.items.length === 0;
	// Stay at the latest message while the conversation's box changes height, as
	// it does when the strip above it grows to hold a title.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the box is replaced when these change, so it is observed again
	useEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const observer = new ResizeObserver(() => {
			if (pinned.current) element.scrollTop = element.scrollHeight;
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [ready, empty]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the box is sized again when its text changes or it moves
	useEffect(() => {
		const element = input.current;
		if (!element) return;
		element.style.height = "auto";
		element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
	}, [draft, empty]);

	const toggleSidebar = useCallback(() => {
		setCollapsed((value) => {
			try {
				localStorage.setItem("sidebar", value ? "open" : "collapsed");
			} catch {
				// Remembering the choice is optional.
			}
			return !value;
		});
	}, []);

	const send = useCallback(
		async (text: string, attached: string[], preserveDraft = false): Promise<boolean> => {
			const message = text.trim();
			if (!message || chat.busy || busyElsewhere || !ready || !chatId || opening || sending.current || foregroundId.current !== chatId) return false;
			sending.current = true;
			pinned.current = true;
			dispatch({ type: "user", text: message, files: attached, at: Date.now() });
			if (!preserveDraft) changeDraft({ type: "clear", key: draftKey });
			try {
				await window.desk.prompt(chatId, message, attached);
				return true;
			} catch (error) {
				if (!preserveDraft) changeDraft({ type: "restore", key: keys.current.get(chatId) ?? draftKey, draft: { text, files: attached } });
				dispatch({ type: "failed", text: error instanceof Error ? error.message : "The message could not be sent." });
				return false;
			} finally {
				sending.current = false;
			}
		},
		[chat.busy, busyElsewhere, ready, chatId, opening, dispatch, draftKey],
	);

	const resubmit = useCallback((text: string, files: string[]) => send(text, files, true), [send]);
	const addFiles = (paths: string[]) => changeDraft({ type: "add", key: (chatId && keys.current.get(chatId)) || draftKey, paths });
	const loadEarlier = useCallback(async (before: string) => {
		if (!chatId || !active?.path) return;
		const page = await window.desk.olderChat(active.path, before);
		if (foregroundId.current === chatId) dispatch({ type: "prepend", ...page, expected: before });
	}, [active?.path, chatId, dispatch]);

	const runStarter = async (starter: Starter) => {
		if (!starter.files) {
			setDraft(starter.prompt);
			input.current?.focus();
			return;
		}
		const picked = files.length < starter.files ? await window.desk.pickFiles() : [];
		if (foregroundId.current !== chatId || openingKey.current) { addFiles(picked); return; }
		const attached = [...new Set([...files, ...picked])];
		if (attached.length === 0) return;
		if (attached.length < starter.files) {
			// Not enough files yet: keep them and let the user add the rest.
			addFiles(picked);
			setDraft(starter.prompt);
			input.current?.focus();
			return;
		}
		await send(starter.prompt, attached);
	};

	const onDrop = (event: DragEvent) => {
		event.preventDefault();
		dragDepth.current = 0;
		setDragging(false);
		if (!ready || !chatId || opening) return;
		addFiles([...event.dataTransfer.files].map((file) => window.desk.pathForFile(file)));
	};

	const answerDialog = (response: DialogResponse) => {
		if (!chat.dialog || !chatId) return;
		void window.desk.answerDialog(chatId, chat.dialog.id, response);
		dispatch({ type: "dialog-answered" });
	};

	// A reply in progress keeps going in the background when the user moves to another chat.
	const newChat = useCallback(async () => {
		try { await window.desk.newChat(); input.current?.focus(); } catch { setError("Could not start a new chat. Try again."); }
	}, []);

	// Keyboard shortcuts: Cmd/Ctrl+N for a new chat, Cmd/Ctrl+B for the sidebar.
	useEffect(() => {
		const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
			const mod = platform === "mac" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
			if (!mod || event.altKey || event.shiftKey) return;
			const key = event.key.toLowerCase();
			if (document.querySelector("dialog[open], [aria-modal=true]")) return;
			if (key === "n" && ready) {
				event.preventDefault();
				void newChat();
			} else if (key === "f" && ready && !empty) {
				event.preventDefault();
				setFind(true);
				document.querySelector<HTMLInputElement>("[data-testid=in-chat-search] input")?.select();
			} else if (key === "b") {
				event.preventDefault();
				toggleSidebar();
			}
		};
		const clearDrag = () => {
			dragDepth.current = 0;
			setDragging(false);
		};
		window.addEventListener("keydown", onGlobalKeyDown);
		window.addEventListener("blur", clearDrag);
		return () => {
			window.removeEventListener("keydown", onGlobalKeyDown);
			window.removeEventListener("blur", clearDrag);
		};
	}, [platform, ready, newChat, toggleSidebar, empty]);

	const openChat = useCallback(async (saved: ChatSummary) => {
		if (saved.id && saved.id === chatId) return;
		const key = saved.key;
		setOpening(key);
		openingKey.current = key;
		// Starting the chat's assistant takes a moment; its conversation is on disk and can be shown at once.
		let shown: Item[] | undefined;
		const previewed = saved.id
			? undefined
			: window.desk.previewChat(key).then(
					(page) => {
						if (!page || openingKey.current !== key) return;
						const loaded = chatReducer(initialChat, { type: "load", ...page });
						shown = loaded.items;
						pinned.current = true;
						setPreview({ key, chat: loaded });
					},
					() => undefined,
				);
		try {
			const opened = await window.desk.openChat(key);
			await previewed;
			if (opened.messages) dispatchChats({ type: "chat", chatId: opened.id, action: { type: "load", before: opened.before, messages: opened.messages, shown } });
		} catch (error) {
			setError(error instanceof Error ? error.message : "That chat could not be opened.");
		} finally {
			if (openingKey.current === key) {
				openingKey.current = undefined;
				setOpening(undefined);
				setPreview(undefined);
			}
		}
	}, [chatId]);

	// Every restart creates a blank agent. Restore the last saved conversation once the new
	// engine is ready, including a repair or a model switch that needed a download first.
	const previousSession = useRef<string | undefined>(undefined);
	const restart = useRef(false);
	useLayoutEffect(() => {
		if (!ready) {
			restart.current = true;
			return;
		}
		if (!chatId) return;
		if (restart.current) {
			restart.current = false;
			const previous = chats.chats.find((entry) => entry.path && entry.path === previousSession.current);
			if (previous && !active) void openChat(previous);
		}
		previousSession.current = active?.path;
	}, [ready, chatId, active, chats.chats, openChat]);

	const switchModel = async (id: string) => {
		try {
			await window.desk.setModel(id);
		} catch (error) {
			setError(error instanceof Error ? error.message : "The model could not be switched.");
		}
	};

	const deleteChat = (saved: ChatSummary) => setPendingDelete(saved);
	const deletingChat = pendingDelete
		? chats.chats.find((entry) => entry.key === pendingDelete.key || (pendingDelete.id !== undefined && entry.id === pendingDelete.id))
		: undefined;
	useEffect(() => {
		if (pendingDelete && !deletingChat) setPendingDelete(undefined);
	}, [pendingDelete, deletingChat]);
	const cancelDelete = useCallback(() => setPendingDelete(undefined), []);
	const confirmDelete = useCallback(() => {
		if (!deletingChat) return;
		setPendingDelete(undefined);
		void window.desk.deleteChat(deletingChat.key).then(() => changeDraft({ type: "clear", key: deletingChat.key }),
			() => setError("Could not move the chat to the Trash. It is still in your history."));
	}, [deletingChat]);
	const renameChat = (saved: ChatSummary, title: string) => void window.desk.renameChat(saved.key, title).catch(() => setError("The new title could not be saved."));
	const copy = platformCopy(platform);

	const activeKey = opening ?? active?.key;
	const stopped = !chatId ? chats.chats.find((entry) => entry.path && entry.path === previousSession.current) : undefined;
	const workspace = (preview && chats.chats.find((entry) => entry.key === preview.key)?.cwd) || chats.foregroundCwd;
	const recentFolders = [...new Set([settings.workspace, ...chats.chats.map((saved) => saved.cwd)])];
	const model = "model" in status ? status.model : undefined;

	const slidingTitle = useSlidingText<HTMLHeadingElement>();
	/** Shown above the conversation once the chat has something in it. */
	const chatTitle = ready && !empty ? chats.chats.find((saved) => saved.key === activeKey)?.title : undefined;
	/** How much of the model's room the chat on screen takes up, known once it has a reply. */
	const contextWindow = status.phase === "ready" ? status.model.contextWindow : 0;
	const context = ready && !empty && chat.context !== undefined && contextWindow > 0 ? chat.context : undefined;

	const composer = (
		<div className="w-full">
			{question && (
				<button type="button" className={cn(button, "mb-2 block w-full truncate text-sm text-accent")} data-testid="return-to-question" onClick={() => void openChat(question)}>
					Waiting for your answer in “{question.title}” →
				</button>
			)}
			{/* A question from the assistant, such as confirming a delete, sits above the message box. */}
			{chat.dialog && (
				<div className="mb-2">
					<DialogSheet dialog={chat.dialog} onAnswer={answerDialog} key={chat.dialog.id} />
				</div>
			)}
			{chat.busy && chatId && !preview && !chat.answeringNow && (
				<div className="mb-2 flex justify-end">
					<button
						type="button"
						className={cn(button, "px-3 py-1.5 text-sm")}
						data-testid="answer-now"
						title="Stop this attempt and answer with thinking off"
						onClick={() => void window.desk.answerNow(chatId)}
					>
						Answer now
					</button>
				</div>
			)}
			<Composer
				key={chatId}
				input={input}
				draft={opening ? blank : drafts[draftKey] ?? blank}
				grants={opening ? [] : chats.grants}
				platform={platform}
				settings={settings}
				empty={empty}
				busy={chat.busy}
				busyElsewhere={busyElsewhere}
				disabled={!ready || Boolean(opening)}
				setText={setDraft}
				addFiles={addFiles}
				removeFile={(path) => changeDraft({ type: "remove", key: draftKey, path })}
				send={() => void send(draft, files)}
				stop={() => { if (chatId) void window.desk.stop(chatId); }}
			/>
			<div className="flex items-center justify-between gap-2 px-1.5 pt-1.5 text-[0.87rem] text-muted">
				<div className="flex min-w-0 items-center gap-1.5">
				{empty ? (
					<ProjectPicker workspace={workspace} recent={recentFolders} disabled={!ready} platform={platform} />
				) : (
					<button
						type="button"
						className={cn(ghostButton, "flex max-w-[260px] items-center gap-1.5")}
						title={`Show ${workspace} in ${copy.fileManager}`}
						onClick={() => void window.desk.openWorkspace()}
					>
						<FolderIcon />
						<span className="truncate">{fileName(workspace)}</span>
					</button>
				)}
				{settings.fullAccess && (
					<span
						className="shrink-0 rounded-full bg-danger/10 px-2 py-px text-[0.8rem] text-danger"
						data-testid="full-access"
						title={`The assistant can read and save files in any folder on ${copy.device}. Turn this off in Settings.`}
					>
						Full access
					</span>
				)}
				</div>
				<ModelPicker label={model?.trait ?? ""} name={model?.name ?? ""} description={model?.description ?? ""} current={settings.model} disabled={!ready || chat.busy || busyElsewhere} platform={platform} onChoose={(id) => void switchModel(id)} />
			</div>
		</div>
	);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: files can be dropped anywhere on the window; the + button does the same for keyboards
		<div
			className="flex h-full"
			onDragEnter={(event) => {
				if (!ready || !event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				dragDepth.current += 1;
				setDragging(true);
			}}
			onDragOver={(event) => {
				if (!ready || !event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
			}}
			onDragLeave={(event) => {
				if (!event.dataTransfer.types.includes("Files")) return;
				dragDepth.current = Math.max(0, dragDepth.current - 1);
				if (dragDepth.current === 0) setDragging(false);
			}}
			onDrop={onDrop}
		>
			{/* The sidebar slides shut: its wrapper narrows to nothing while the sidebar keeps its width. */}
			<div
				className={cn("flex shrink-0 overflow-hidden transition-[width] duration-200 ease-out", collapsed ? "w-0" : "w-[264px]")}
				data-testid="sidebar-wrap"
				data-collapsed={collapsed}
				inert={collapsed}
			>
				<Sidebar
					chats={chats.chats}
					activeKey={activeKey}
					enabled={ready}
					theme={settings.theme}
					fullAccess={settings.fullAccess}
					rememberFullAccess={settings.rememberFullAccess}
					platform={platform}
					fullscreen={fullscreen}
					onModels={() => setModels(true)}
					onUpdates={() => setShowUpdates(true)}
					updateReady={updates.phase === "ready"}
					onToggle={toggleSidebar}
					onNew={() => void newChat()}
					onOpen={(saved) => void openChat(saved)}
					onRename={renameChat}
					onDelete={deleteChat}
				/>
			</div>

			<main className="relative flex min-w-0 flex-1 flex-col">
				{/*
				  The strip above the conversation. It names the chat on screen, and with the
				  sidebar hidden its two buttons move up here, next to the window buttons.
				*/}
				<div
					className={cn(
						"drag flex shrink-0 items-center gap-2 pr-6 transition-[height] duration-200 ease-out",
						collapsed || chatTitle || context !== undefined ? "h-12" : "h-7",
						collapsed ? (fullscreen ? "pl-2.5" : "pl-[84px]") : "pl-6",
					)}
				>
					{collapsed && (
						<div className="flex shrink-0 animate-[fade-in_0.25s_ease-out] items-center gap-1">
							<button type="button" className={cn(iconButton, "no-drag")} title="Show sidebar" aria-label="Show sidebar" onClick={toggleSidebar}>
								<SidebarIcon />
							</button>
							<button type="button" className={cn(iconButton, "no-drag")} title="New chat" aria-label="New chat" disabled={!ready} onClick={() => void newChat()}>
								<ComposeIcon />
							</button>
						</div>
					)}
					{chatTitle && (
						// no-drag: a region that drags the window gets no pointer events, so the title could not slide.
						<h1
							className="no-drag min-w-0 truncate text-[0.92rem] font-medium"
							data-testid="chat-title"
							ref={slidingTitle.ref}
							onMouseEnter={slidingTitle.start}
							onMouseLeave={slidingTitle.stop}
						>
							{chatTitle}
						</h1>
					)}
					{ready && !empty && <button type="button" className={cn(ghostButton, "no-drag ml-auto shrink-0 text-sm")} data-testid="find-in-chat" aria-label="Find in this chat" onClick={() => setFind(!find)}>Find</button>}
					{context !== undefined && (
						<span
							className="no-drag shrink-0 animate-[fade-in_0.25s_ease-out] text-[0.8rem] text-muted tabular-nums"
							data-testid="context"
							title={`This chat uses ${context.toLocaleString()} of the model’s ${contextWindow.toLocaleString()} tokens. When it fills up, older messages are summarised to make room.`}
						>
							{formatTokens(context)} / {formatTokens(contextWindow)}
						</span>
					)}
				</div>
				{error && (
					<div role="alert" className="mx-5 flex items-center justify-between gap-2 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
						<span className="[overflow-wrap:anywhere]">{error}</span>
						<button type="button" className={ghostButton} onClick={() => setError(undefined)}>Dismiss</button>
					</div>
				)}
				{!ready ? (
					<Setup status={status as Exclude<Status, { phase: "ready" }>} current={settings.model} platform={platform} onModels={() => setModels(true)} />
				) : !chatId && !preview ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
						<p role="status" className="text-muted">The assistant for this chat stopped. Saved conversations are still available.</p>
						{stopped && <button type="button" data-testid="reopen-stopped" className={primaryButton} disabled={Boolean(opening)}
							onClick={() => void openChat(stopped)}>Reopen last chat</button>}
						<button type="button" className={stopped ? button : primaryButton} onClick={() => void newChat()}>Start a new chat</button>
					</div>
				) : empty ? (
					// Auto margins above the greeting and the footnote centre the group between them.
					<div className="flex flex-1 flex-col items-center overflow-y-auto px-6 py-4">
						<h1 className="mt-auto mb-6 w-full max-w-[680px] text-center font-serif text-[2.1rem] leading-tight tracking-tight" data-testid="greeting">
							<Logo className="mr-[0.35em]" />
							{greeting()}
						</h1>
						<div className="w-full max-w-[680px]">{composer}</div>
						<div className="mt-6 flex w-full max-w-[680px] flex-wrap justify-center gap-2">
							{STARTERS.map((starter) => (
								<button
									type="button"
									key={starter.title}
									className="rounded-full border border-line px-3.5 py-1 text-[0.88rem] text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
									disabled={!ready || busyElsewhere || Boolean(opening)}
									onClick={() => void runStarter(starter)}
								>
									{starter.title}
								</button>
							))}
						</div>
						<p className="mt-auto w-full pt-6 text-center text-[0.78rem] text-muted">Runs on {copy.device}. Answers can be wrong, so check what matters.</p>
					</div>
				) : (
					<>
						<Conversation key={preview?.key ?? chatId} chat={chat} workspace={workspace} platform={platform}
							locked={chat.busy || busyElsewhere || Boolean(opening)} scroller={scroller} pinned={pinned}
							resubmit={resubmit} find={find && !opening}
							closeFind={() => { setFind(false); input.current?.focus(); }} loadEarlier={loadEarlier} />
						<footer className="shrink-0 px-6 pb-3">
							<div className="mx-auto max-w-[720px]">{composer}</div>
						</footer>
					</>
				)}
			</main>

			{showUpdates && <UpdatePanel state={updates} automatic={settings.autoUpdates}
				busy={chat.busy || busyElsewhere || ["downloading", "starting", "verifying"].includes(status.phase)} close={() => setShowUpdates(false)} />}
			{models && <Models current={settings.model} ready={ready} busy={chat.busy || busyElsewhere}
				close={() => setModels(false)} choose={switchModel} />}
			{deletingChat && <DeleteChatDialog chat={deletingChat} platform={platform} onCancel={cancelDelete} onConfirm={confirmDelete} />}

			{dragging && (
				<div className="pointer-events-none fixed inset-0 grid place-items-center border-2 border-dashed border-accent bg-bg/90 font-semibold text-accent">
					<p>Drop files to attach them</p>
				</div>
			)}
		</div>
	);
}

const container = document.getElementById("root");
if (container) createRoot(container).render(<App />);
