import { type DragEvent, Fragment, type KeyboardEvent, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AppPlatform, ChatList, ChatSummary, DeskApi, DialogResponse, Settings, Status } from "../shared/types.ts";
import { fileName, Spinner, Steps, ToolRow, UserMessageBubble } from "./chat-elements.tsx";
import { ArrowUpIcon, ComposeIcon, DeleteChatDialog, FolderIcon, GlobeIcon, ModelPicker, PlusIcon, ProjectPicker, Sidebar, SidebarIcon, StopIcon } from "./chrome.tsx";
import { DialogSheet, Logo, Markdown, MessageMeta, readableText, Setup, Thought, useSlidingText } from "./components.tsx";
import { platformCopy } from "./platform.ts";
import { type ChatAction, type ChatState, chatReducer, chatsReducer, initialChat, type Item } from "./state.ts";
import { button, card, chip, cn, ghostButton, iconButton, primaryButton } from "./ui.ts";

declare global {
	interface Window {
		desk: DeskApi;
	}
}

type UserItem = Extract<Item, { kind: "user" }>;
type AssistantItem = Extract<Item, { kind: "assistant" }>;
/** One line of a turn: an assistant message's reasoning, its text, or a tool step or notice. */
type Piece = { part: "thought" | "text"; item: AssistantItem } | { part: "other"; item: Exclude<Item, { kind: "user" | "assistant" }> };
interface Turn {
	key: string;
	user?: UserItem;
	/** What the assistant did before its closing reply: reasoning, tools, remarks along the way. */
	steps: Piece[];
	/** The closing reply, once it has started. */
	reply?: AssistantItem;
	/** Anything after the reply, such as "Stopped." */
	after: Piece[];
}

/**
 * Splits the conversation into turns, each a message from the user, the steps
 * the assistant took, and its closing reply: the last text with no tool call after it.
 */
function toTurns(items: Item[]): Turn[] {
	const turns: Turn[] = [];
	let user: UserItem | undefined;
	let pieces: Piece[] = [];
	const close = () => {
		if (user || pieces.length > 0) {
			let final = pieces.findLastIndex((piece) => piece.part === "text" && !piece.item.callsTool && readableText(piece.item.text) !== "");
			if (final !== -1 && pieces.slice(final + 1).some((piece) => piece.item.kind === "tool")) final = -1;
			const reply = pieces[final];
			turns.push({
				key: user?.id ?? pieces[0]?.item.id ?? "",
				user,
				steps: reply ? pieces.slice(0, final) : pieces,
				reply: reply?.part === "text" ? reply.item : undefined,
				after: reply ? pieces.slice(final + 1) : [],
			});
		}
		pieces = [];
	};
	for (const item of items) {
		if (item.kind === "user") {
			close();
			user = item;
		} else if (item.kind === "assistant") {
			if (item.thinking || item.thought) pieces.push({ part: "thought", item });
			if (readableText(item.text) || (!item.done && !item.thinking)) pieces.push({ part: "text", item });
		} else {
			pieces.push({ part: "other", item });
		}
	}
	close();
	return turns;
}

/**
 * The one line the steps fold into, such as "Used 3 tools". It never starts
 * with "Thought", so it reads apart from the reasoning lines inside it.
 */
function stepsLabel(steps: Piece[]): string {
	const tools = steps.filter((piece) => piece.item.kind === "tool").length;
	if (tools > 0) return `Used ${tools} ${tools === 1 ? "tool" : "tools"}`;
	const thoughts = steps.filter((piece) => piece.part === "thought").length;
	return thoughts > 1 ? `Reasoned in ${thoughts} parts` : "Show steps";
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
	const [settings, setSettings] = useState<Settings>({ workspace: "", web: true, theme: "system", fullAccess: false, model: "" });
	const [chats, setChats] = useState<ChatList>({ chats: [], foregroundCwd: "" });
	const [conversations, dispatchChats] = useReducer(chatsReducer, {});
	const [draft, setDraft] = useState("");
	const [files, setFiles] = useState<string[]>([]);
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
		void window.desk.getSnapshot().then((snapshot) => {
			setStatus(snapshot.status);
			setSettings(snapshot.settings);
			setChats(snapshot.chats);
			setFullscreen(snapshot.fullscreen);
			setPlatform(snapshot.platform);
		});
		const unsubscribe = [
			window.desk.onStatus(setStatus),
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
	const chat = preview?.chat ?? ((chatId && conversations[chatId]) || initialChat);
	// Only one chat replies at a time; the others can be read meanwhile.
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
		async (text: string, attached: string[]) => {
			const message = text.trim();
			if (!message || chat.busy || busyElsewhere || !ready || !chatId || preview) return;
			pinned.current = true;
			dispatch({ type: "user", text: message, files: attached, at: Date.now() });
			setDraft("");
			setFiles([]);
			try {
				await window.desk.prompt(chatId, message, attached);
			} catch (error) {
				dispatch({ type: "failed", text: error instanceof Error ? error.message : "The message could not be sent." });
			}
		},
		[chat.busy, busyElsewhere, ready, chatId, preview, dispatch],
	);

	const addFiles = (paths: string[]) => setFiles((current) => [...new Set([...current, ...paths.filter(Boolean)])]);

	const runStarter = async (starter: Starter) => {
		if (!starter.files) {
			setDraft(starter.prompt);
			input.current?.focus();
			return;
		}
		const picked = files.length < starter.files ? await window.desk.pickFiles() : [];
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

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void send(draft, files);
		}
	};

	const onDrop = (event: DragEvent) => {
		event.preventDefault();
		dragDepth.current = 0;
		setDragging(false);
		addFiles([...event.dataTransfer.files].map((file) => window.desk.pathForFile(file)));
	};

	const answerDialog = (response: DialogResponse) => {
		if (!chat.dialog || !chatId) return;
		void window.desk.answerDialog(chatId, chat.dialog.id, response);
		dispatch({ type: "dialog-answered" });
	};

	// A reply in progress keeps going in the background when the user moves to another chat.
	const newChat = useCallback(async () => {
		setFiles([]);
		await window.desk.newChat();
		input.current?.focus();
	}, []);

	// Keyboard shortcuts: Cmd/Ctrl+N for a new chat, Cmd/Ctrl+B for the sidebar.
	useEffect(() => {
		const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
			const mod = platform === "mac" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
			if (!mod || event.altKey || event.shiftKey) return;
			const key = event.key.toLowerCase();
			if (key === "n" && ready) {
				event.preventDefault();
				void newChat();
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
	}, [platform, ready, newChat, toggleSidebar]);

	const openChat = async (saved: ChatSummary) => {
		if (saved.id && saved.id === chatId) return;
		const key = saved.key;
		setOpening(key);
		openingKey.current = key;
		// Starting the chat's assistant takes a moment; its conversation is on disk and can be shown at once.
		let shown: Item[] | undefined;
		const previewed = saved.id
			? undefined
			: window.desk.previewChat(key).then(
					(messages) => {
						if (!messages || openingKey.current !== key) return;
						const loaded = chatReducer(initialChat, { type: "load", messages });
						shown = loaded.items;
						pinned.current = true;
						setPreview({ key, chat: loaded });
					},
					() => undefined,
				);
		try {
			const opened = await window.desk.openChat(key);
			await previewed;
			if (opened.messages) dispatchChats({ type: "chat", chatId: opened.id, action: { type: "load", messages: opened.messages, shown } });
		} catch (error) {
			dispatch({ type: "failed", text: error instanceof Error ? error.message : "That chat could not be opened." });
		} finally {
			if (openingKey.current === key) {
				openingKey.current = undefined;
				setOpening(undefined);
				setPreview(undefined);
			}
		}
	};

	// Switching restarts the engine and with it every chat, so the one on screen is opened again.
	const switchModel = async (id: string) => {
		const current = chats.chats.find((entry) => entry.id === chatId);
		try {
			await window.desk.setModel(id);
		} catch (error) {
			dispatch({ type: "failed", text: error instanceof Error ? error.message : "The model could not be switched." });
			return;
		}
		if (!current?.path) return;
		try {
			const opened = await window.desk.openChat(current.key);
			if (opened.messages) dispatchChats({ type: "chat", chatId: opened.id, action: { type: "load", messages: opened.messages } });
		} catch {
			// The model has to be downloaded first; the chat is still in the list.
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
		void window.desk.deleteChat(deletingChat.key);
	}, [deletingChat]);
	const renameChat = (saved: ChatSummary, title: string) => void window.desk.renameChat(saved.key, title);
	const copy = platformCopy(platform);

	const activeKey = opening ?? chats.chats.find((entry) => entry.id === chatId)?.key;
	const workspace = chats.foregroundCwd;
	const visible = chat.items.filter((item) => item.kind !== "assistant" || readableText(item.text) || item.thought || !item.done);
	// Only the closing text of each reply gets a time and a copy button, not the
	// remarks the model makes between steps. A reply still being written has none yet.
	const finalReplies = new Set<string>();
	let closing: string | undefined;
	for (const item of chat.items) {
		if (item.kind === "user") {
			if (closing) finalReplies.add(closing);
			closing = undefined;
		} else if (item.kind === "assistant" && item.done && readableText(item.text)) {
			closing = item.id;
		}
	}
	if (closing && !chat.busy) finalReplies.add(closing);
	const last = visible.at(-1);
	const waiting = chat.busy && !chat.dialog && (!last || last.kind === "user" || (last.kind === "tool" && last.status !== "running"));
	const recentFolders = [...new Set([settings.workspace, ...chats.chats.map((saved) => saved.cwd)])];
	const model = "model" in status ? status.model : undefined;

	const slidingTitle = useSlidingText<HTMLHeadingElement>();
	/** Shown above the conversation once the chat has something in it. */
	const chatTitle = ready && !empty ? chats.chats.find((saved) => saved.key === activeKey)?.title : undefined;
	/** How much of the model's room the chat on screen takes up, known once it has a reply. */
	const contextWindow = status.phase === "ready" ? status.model.contextWindow : 0;
	const context = ready && !empty && chat.context !== undefined && contextWindow > 0 ? chat.context : undefined;

	const roundButton = "grid size-8 place-items-center !rounded-full !p-0";
	const composer = (
		<div className="w-full">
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
			<div className={cn(card, "px-3.5 pt-3 pb-2.5 focus-within:border-muted")}>
				{files.length > 0 && (
					<div className="mb-2 flex flex-wrap gap-1.5">
						{files.map((file) => (
							<span className={chip} key={file} title={file}>
								<span className="truncate">{fileName(file)}</span>
								<button
									type="button"
									className="px-0.5 leading-none text-muted hover:text-fg"
									aria-label={`Remove ${fileName(file)}`}
									onClick={() => setFiles((current) => current.filter((entry) => entry !== file))}
								>
									×
								</button>
							</span>
						))}
					</div>
				)}
				<textarea
					ref={input}
					className="block max-h-[200px] w-full resize-none bg-transparent px-0.5 pt-0.5 text-fg outline-none placeholder:text-muted"
					data-testid="message-input"
					rows={empty ? 2 : 1}
					value={draft}
					disabled={!ready}
					placeholder={busyElsewhere ? "Another chat is still working…" : empty ? "Ask anything, or drop a file here" : "Reply…"}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<div className="mt-2 flex items-center justify-between">
					<button
						type="button"
						className={cn(ghostButton, roundButton)}
						aria-label="Attach files"
						title="Attach files"
						disabled={!ready}
						onClick={() => void window.desk.pickFiles().then(addFiles)}
					>
						<PlusIcon />
					</button>
					<div className="flex items-center gap-1.5">
						{/* Web access: when on, the assistant may search the web and open pages. */}
						<button
							type="button"
							className={cn(
								"flex h-8 items-center gap-1.5 rounded-full px-3 text-[0.87rem] disabled:opacity-40",
								settings.web ? "bg-accent/15 text-accent hover:bg-accent/25" : "text-muted hover:bg-hover hover:text-fg",
							)}
							data-testid="search-toggle"
							aria-pressed={settings.web}
							disabled={!ready}
							title={settings.web ? `Web search is on. Click to keep everything on ${copy.device}.` : `Web search is off; nothing leaves ${copy.device}. Click to turn it on.`}
							onClick={() => void window.desk.setWeb(!settings.web)}
						>
							<GlobeIcon />
							Search
						</button>
						{chat.busy ? (
							<button
								type="button"
								className={cn(button, roundButton)}
								data-testid="stop"
								aria-label="Stop"
								title="Stop"
								onClick={() => chatId && void window.desk.stop(chatId)}
							>
								<StopIcon />
							</button>
						) : (
							<button
								type="button"
								className={cn(primaryButton, roundButton)}
								data-testid="send"
								aria-label="Send"
								title={busyElsewhere ? "Another chat is still working" : "Send"}
								disabled={!draft.trim() || !ready || busyElsewhere || preview !== undefined}
								onClick={() => void send(draft, files)}
							>
								<ArrowUpIcon />
							</button>
						)}
					</div>
				</div>
			</div>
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
					platform={platform}
					fullscreen={fullscreen}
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
					{context !== undefined && (
						<span
							className="no-drag ml-auto shrink-0 animate-[fade-in_0.25s_ease-out] text-[0.8rem] text-muted tabular-nums"
							data-testid="context"
							title={`This chat uses ${context.toLocaleString()} of the model’s ${contextWindow.toLocaleString()} tokens. When it fills up, older messages are summarised to make room.`}
						>
							{formatTokens(context)} / {formatTokens(contextWindow)}
						</span>
					)}
				</div>
				{!ready ? (
					<Setup status={status as Exclude<Status, { phase: "ready" }>} platform={platform} />
				) : !chatId && !preview ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
						<p role="status" className="text-muted">The assistant for this chat stopped. Reopen the chat from the sidebar or start a new one.</p>
						<button type="button" className={primaryButton} onClick={() => void newChat()}>Start a new chat</button>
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
									disabled={!ready || busyElsewhere}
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
						<div className="relative min-h-0 flex-1">
						<div
							className="h-full overflow-y-auto px-6 pt-8 pb-2"
							ref={scroller}
							onScroll={(event) => {
								const element = event.currentTarget;
								pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
							}}
						>
							<div className="mx-auto flex max-w-[720px] flex-col gap-3 pb-8" data-testid="thread">
								{toTurns(visible).map((turn) => {
									const renderPiece = (piece: Piece) => {
										if (piece.part === "thought") {
											const item = piece.item;
											return <Thought text={item.thought} active={item.thinking} ms={item.thoughtMs} key={`${item.id}-thought`} />;
										}
										if (piece.part === "text") {
											const item = piece.item;
											return (
												<div className="flex max-w-full min-w-0 flex-col gap-2" data-testid="assistant-message" key={item.id}>
													{readableText(item.text) ? <Markdown text={item.text} /> : <p className="text-muted">Writing…</p>}
													{finalReplies.has(item.id) && <MessageMeta time={item.time} text={readableText(item.text)} align="start" />}
												</div>
											);
										}
										if (piece.part !== "other") return null;
										const item = piece.item;
										if (item.kind === "tool") return <ToolRow item={item} workspace={workspace} platform={platform} onOpenFile={(path) => void window.desk.openFile(path)} key={item.id} />;
										return (
											<p className={cn("text-[0.9rem]", item.tone === "error" ? "text-danger" : "text-muted")} key={item.id}>
												{item.text}
											</p>
										);
									};
									const user = turn.user;
									return (
										<Fragment key={turn.key}>
											{user && (
												<div className="flex max-w-[85%] flex-col gap-1 self-end" data-testid="user-message" key={user.id}>
													<UserMessageBubble text={user.text} files={user.files} />
													<MessageMeta time={user.time} text={user.text} align="end" />
												</div>
											)}
											{/* Steps show as they happen and fold away as soon as the closing reply starts.
											    Reasoning alone is already one line that opens on click, so it is not folded again. */}
											{turn.steps.length === 1 && turn.steps[0]?.part === "thought" ? (
												renderPiece(turn.steps[0])
											) : turn.steps.length > 0 && (
												<Steps folded={turn.reply !== undefined} label={stepsLabel(turn.steps)} key="steps">
													{turn.steps.map(renderPiece)}
												</Steps>
											)}
											{turn.reply && renderPiece({ part: "text", item: turn.reply })}
											{turn.after.map(renderPiece)}
										</Fragment>
									);
								})}
								{(waiting || chat.activity) && (
									<p className="text-muted">
										<Spinner /> {chat.activity ?? "Working…"}
									</p>
								)}
							</div>
						</div>
							{/* Text fades out as it nears the title above and the message box below, instead of being cut off by them. */}
							<div className="pointer-events-none absolute top-0 right-2.5 left-0 h-10 bg-linear-to-b from-bg via-bg/70 to-transparent" data-testid="fade-top" />
							<div className="pointer-events-none absolute right-2.5 bottom-0 left-0 h-5 bg-linear-to-t from-bg/80 to-transparent" data-testid="fade" />
						</div>
						<footer className="shrink-0 px-6 pb-3">
							<div className="mx-auto max-w-[720px]">{composer}</div>
						</footer>
					</>
				)}
			</main>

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
