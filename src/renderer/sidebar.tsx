import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { AppPlatform, ChatSummary, Theme } from "../shared/types.ts";
import { fileName, Spinner } from "./chat-elements.tsx";
import { ComposeIcon, HelpButton, Icon, SettingsMenu, SidebarIcon } from "./chrome.tsx";
import { Logo, useSlidingText } from "./components.tsx";
import { CalendarIcon, FolderIcon, SearchIcon } from "./icons.tsx";
import { platformCopy } from "./platform.ts";
import { cn, ghostButton, iconButton, segment, segments, shortcut } from "./ui.ts";

const CloseIcon = () => (
	<Icon size={12}>
		<path d="m4 4 8 8M12 4l-8 8" />
	</Icon>
);
const PencilIcon = () => (
	<Icon size={12}>
		<path d="M11.3 2.7a1.4 1.4 0 0 1 2 2L5.5 12.5l-3 .7.7-3z" />
	</Icon>
);

function dayLabel(timestamp: number): string {
	const date = new Date(timestamp);
	const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
	const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
	if (days <= 0) return "Today";
	if (days === 1) return "Yesterday";
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
}

function groupsFor(chats: ChatSummary[], workspace: boolean) {
	const groups = new Map<string, { key: string; label: string; chats: ChatSummary[] }>();
	for (const chat of chats) {
		const key = chat.pinned ? "pinned" : workspace ? (chat.cwd ? `folder:${chat.cwd}` : "folder:none") : dayLabel(chat.modified);
		const label = chat.pinned ? "Pinned" : workspace ? (chat.cwd ? fileName(chat.cwd) || chat.cwd : "No folder") : key;
		if (!groups.has(key)) groups.set(key, { key, label, chats: [] });
		groups.get(key)?.chats.push(chat);
	}
	return [...groups.values()];
}

/** One chat in the sidebar. A title too long for the row slides along while the pointer is on the row. */
function ChatRow(props: {
	chat: ChatSummary;
	excerpt?: string;
	onPin(chat: ChatSummary): void;
	active: boolean;
	enabled: boolean;
	platform: AppPlatform;
	onOpen(chat: ChatSummary): void;
	onNavigate(event: KeyboardEvent<HTMLButtonElement>): void;
	onRename(chat: ChatSummary, title: string): void;
	onDelete(chat: ChatSummary): void;
}) {
	const { chat, active } = props;
	const title = useSlidingText<HTMLSpanElement>();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(chat.title);
	const copy = platformCopy(props.platform);

	const beginRename = () => {
		setDraft(chat.title);
		setEditing(true);
	};
	const commitRename = () => {
		setEditing(false);
		const trimmed = draft.trim();
		if (trimmed && trimmed !== chat.title) props.onRename(chat, trimmed);
	};

	return (
		<li
			className={cn("group flex items-center rounded-lg", props.excerpt ? "h-14" : "h-9", active ? "bg-accent/10 text-accent" : "hover:bg-hover")}
			data-testid="chat-item"
			data-active={active}
			data-pinned={Boolean(chat.pinned)}
			data-running={chat.running}
			onMouseEnter={title.start}
			onMouseLeave={title.stop}
		>
			{editing ? (
				<form
					className="flex h-full min-w-0 flex-1 items-center px-1.5"
					onSubmit={(event) => {
						event.preventDefault();
						commitRename();
					}}
				>
					<input
						// biome-ignore lint/a11y/noAutofocus: focus immediately when user chooses to rename
						autoFocus
						className="h-7 min-w-0 flex-1 rounded-md border border-line bg-bg px-1.5 text-[0.9rem] text-fg outline-none focus:border-accent"
						aria-label="Rename chat"
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						onBlur={commitRename}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.stopPropagation();
								setEditing(false);
							}
						}}
					/>
				</form>
			) : (
				<>
					<button
						type="button"
						className={cn("flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left text-[0.92rem]", active && "font-medium")}
						data-testid="chat-open"
						aria-current={active ? "page" : undefined}
						title={chat.cwd ? `${chat.title}\n${chat.cwd}` : chat.title}
						disabled={!props.enabled}
						onKeyDown={props.onNavigate}
						onClick={() => props.onOpen(chat)}
						onDoubleClick={() => {
							if (props.enabled) beginRename();
						}}
					>
						{chat.waiting ? (
							<span className="shrink-0 rounded-md bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-warning" data-testid="waiting">Needs you</span>
						) : chat.running ? (
							<span role="img" aria-label="Working" className="flex" data-testid="running">
								<Spinner className="size-3" />
							</span>
						) : (
							chat.unread && <span role="img" aria-label="New reply" className="size-[7px] shrink-0 rounded-full bg-accent" data-testid="unread" />
						)}
						<span className="min-w-0">
							<span className="block truncate" ref={title.ref}>{chat.title}</span>
							{props.excerpt && <span className="block truncate text-xs text-muted" title={props.excerpt}>{props.excerpt}</span>}
						</span>
					</button>
					<button
						type="button"
						className="hidden h-full shrink-0 items-center rounded-lg px-1.5 text-muted group-hover:flex group-focus-within:flex hover:text-fg focus-visible:flex disabled:!hidden"
						title={chat.pinned ? "Unpin chat" : "Pin chat"}
						aria-label={`${chat.pinned ? "Unpin" : "Pin"} chat: ${chat.title}`}
						aria-pressed={Boolean(chat.pinned)}
						disabled={!props.enabled}
						onClick={() => props.onPin(chat)}
					>
						<Icon size={13}>
							<path d="m5 2 9 9m-8-8-1 4-2 1 5 5 1-2 4-1M6 10l-4 4" />
							{chat.pinned && <path d="m2 2 12 12" />}
						</Icon>
					</button>
					<button
						type="button"
						className="hidden h-full shrink-0 items-center rounded-lg px-1.5 text-muted group-hover:flex group-focus-within:flex hover:text-fg focus-visible:flex disabled:!hidden"
						title="Rename chat"
						aria-label={`Rename chat: ${chat.title}`}
						disabled={!props.enabled}
						onClick={beginRename}
					>
						<PencilIcon />
					</button>
					<button
						type="button"
						className="hidden h-full shrink-0 items-center rounded-lg px-2 text-muted group-hover:flex group-focus-within:flex hover:text-danger focus-visible:flex disabled:!hidden"
						title={`Move to ${copy.trash}`}
						aria-label={`Delete chat: ${chat.title}`}
						aria-haspopup="dialog"
						disabled={!props.enabled}
						onClick={() => props.onDelete(chat)}
					>
						<CloseIcon />
					</button>
				</>
			)}
		</li>
	);
}

export function Sidebar(props: {
	chats: ChatSummary[];
	searchInput: RefObject<HTMLInputElement | null>;
	/** Key of the chat on screen. */
	activeKey: string | undefined;
	/** False until the assistant is ready. */
	enabled: boolean;
	theme: Theme;
	fullAccess: boolean;
	rememberFullAccess: boolean;
	platform: AppPlatform;
	/** The window fills the screen, so no room is needed for the macOS window buttons. */
	fullscreen: boolean;
	onToggle(): void;
	onModels(): void;
	onUpdates(): void;
	updateReady: boolean;
	onNew(): void;
	onOpen(chat: ChatSummary): void;
	onRename(chat: ChatSummary, title: string): void;
	onDelete(chat: ChatSummary): void;
}) {
	const [query, setQuery] = useState("");
	const results = useRef<HTMLDivElement>(null);
	const navigate = (event: KeyboardEvent<HTMLButtonElement | HTMLInputElement>) => {
		if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
		const field = props.searchInput.current;
		if (event.key === "Escape") {
			if (event.currentTarget === field) setQuery("");
			else field?.focus();
			return;
		}
		const inSearch = event.currentTarget === field;
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && !(inSearch && event.key === "Enter" && query.trim())) return;
		const buttons = Array.from(results.current?.querySelectorAll<HTMLButtonElement>("li > button:first-child:enabled") ?? []);
		if (!buttons.length) return;
		event.preventDefault();
		const index = event.currentTarget instanceof HTMLButtonElement ? buttons.indexOf(event.currentTarget) : -1;
		if (event.key === "Enter") buttons[0]?.click();
		else if (event.key === "ArrowDown") buttons[Math.min(buttons.length - 1, index + 1)]?.focus();
		else if (index === 0) field?.focus();
		else buttons[index < 0 ? buttons.length - 1 : index - 1]?.focus();
	};
	const needle = query.trim().toLowerCase();
	const [byWorkspace, setByWorkspace] = useState(() => {
		try { return localStorage.getItem("chat-groups") === "workspace"; } catch { return false; }
	});
	const [limit, setLimit] = useState(50);
	const [error, setError] = useState("");
	const [found, setFound] = useState<{ query: string; excerpts: Map<string, string> }>();
	const searching = Boolean(needle && found?.query !== needle);
	const excerpts = found?.query === needle ? found.excerpts : undefined;
	const latest = props.chats[0]?.modified;
	// biome-ignore lint/correctness/useExhaustiveDependencies: repeat a search when a reply lands
	useEffect(() => {
		let active = true;
		setLimit(50);
		if (!needle) {
			setFound(undefined);
			void window.desk.searchChats("");
			return;
		}
		const timer = window.setTimeout(async () => {
			try {
				const matches = await window.desk.searchChats(needle);
				if (active) setFound({ query: needle, excerpts: new Map(matches.map(({ key, excerpt }) => [key, excerpt])) });
			} catch {
				if (active) {
					setFound({ query: needle, excerpts: new Map() });
					setError("Conversation search could not finish.");
				}
			}
		}, 250);
		return () => { active = false; window.clearTimeout(timer); };
	}, [needle, latest]);
	const filtered = needle
		? props.chats.filter((chat) => chat.title.toLowerCase().includes(needle) || (chat.cwd?.toLowerCase().includes(needle) ?? false) || excerpts?.has(chat.key))
		: props.chats;
	const ordered = [...filtered.filter((chat) => chat.pinned), ...filtered.filter((chat) => !chat.pinned)];
	const groups = groupsFor(ordered.slice(0, limit), byWorkspace);
	const groupByFolder = (value: boolean) => {
		setByWorkspace(value);
		try { localStorage.setItem("chat-groups", value ? "workspace" : "day"); } catch { /* Optional preference. */ }
	};
	const mac = props.platform === "mac";
	const modifier = mac ? "⌘" : "Ctrl+";
	const pin = (chat: ChatSummary) => {
		setError("");
		void window.desk.pinChat(chat.key, !chat.pinned).catch(() => setError("Could not save this pin."));
	};
	return (
		<nav className="flex w-(--sidebar-width) shrink-0 flex-col border-r border-line bg-sidebar" aria-label="Chats" data-testid="sidebar">
			{/* Leaves room for the macOS window buttons and lets the window be dragged. */}
			<div className={cn("drag flex h-[52px] shrink-0 items-center gap-2 pr-3", mac && !props.fullscreen ? "pl-[84px]" : "pl-4")}>
				<Logo className="text-[1.4rem]" />
				<span className="text-[1.15rem] font-semibold tracking-tight">Inhouse</span>
				<button type="button" className={cn(iconButton, "no-drag ml-auto")} title={`Hide sidebar (${modifier}B)`} aria-label="Hide sidebar" onClick={props.onToggle}>
					<SidebarIcon />
				</button>
			</div>
			<button type="button" className="mx-3 flex h-10 shrink-0 items-center gap-2.5 rounded-xl border border-line bg-surface px-3 text-[0.93rem] font-medium shadow-xs hover:border-muted/40 disabled:opacity-50"
				title={`New chat (${modifier}N)`} aria-label="New chat" aria-keyshortcuts={mac ? "Meta+n" : "Control+n"} disabled={!props.enabled} onClick={props.onNew}>
				<ComposeIcon /> New chat <kbd className={cn(shortcut, "ml-auto")}>{modifier}N</kbd>
			</button>
			{props.chats.length > 0 && (
				<div className="shrink-0 px-3 pt-2.5">
					<div className="flex h-9 items-center gap-2.5 rounded-lg border border-transparent bg-hover/65 px-2.5 text-[0.88rem] text-muted focus-within:border-accent/60 focus-within:bg-surface">
						<SearchIcon size={15} />
						<input
							ref={props.searchInput}
							type="text"
							className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-muted"
							placeholder="Search chats"
							aria-label="Search chats"
							aria-keyshortcuts={mac ? "Meta+k" : "Control+k"}
							data-testid="chat-search"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							onKeyDown={navigate}
						/>
						{query ? (
							<button
								type="button"
								className="grid size-6 place-items-center rounded text-muted hover:bg-hover hover:text-fg"
								aria-label="Clear search"
								onClick={() => { setQuery(""); props.searchInput.current?.focus(); }}
							>
								<CloseIcon />
							</button>
						) : <kbd className={shortcut}>{modifier}K</kbd>}
					</div>
					<fieldset className={cn(segments, "mt-3 grid-cols-2")} aria-label="Group chats">
						{[false, true].map((folders) => (
							<button key={String(folders)} type="button" aria-pressed={byWorkspace === folders}
								data-testid={folders ? "group-by-workspace" : "group-by-date"}
								title={folders ? "Group by workspace" : "Group by date"}
								className={segment(byWorkspace === folders)}
								onClick={() => groupByFolder(folders)}>
								{folders ? <FolderIcon /> : <CalendarIcon />} {folders ? "Folders" : "Recent"}
							</button>
						))}
					</fieldset>
					{error && <p role="alert" className="text-xs text-danger">{error}</p>}
				</div>
			)}
			<div className="relative min-h-0 flex-1">
			{/* Chats fade out as they scroll up under the name, as the conversation does at its edges. */}
			<div className="pointer-events-none absolute top-0 right-2.5 left-0 z-[1] h-[18px] bg-linear-to-b from-sidebar/80 to-transparent" data-testid="sidebar-fade" />
			<div className="h-full scroll-py-5 overflow-y-auto px-2.5 pt-[18px] pb-4" ref={results}>
				{groups.length === 0 && (
					<p className="px-2 py-1 text-[0.87rem] text-muted">{searching ? "Searching messages…" : needle ? "No matching chats." : "Your chats will appear here."}</p>
				)}
				{groups.map((group) => (
					<section className="mb-4" key={group.key}>
						<h2 className="truncate px-2.5 pb-1.5 text-[0.8rem] font-semibold text-muted" title={byWorkspace ? (group.chats[0]?.cwd ?? undefined) : undefined}>{group.label}</h2>
						<ul className="flex flex-col gap-1">
							{group.chats.map((chat) => (
								<ChatRow
									chat={chat}
									excerpt={excerpts?.get(chat.key)}
									onPin={pin}
									active={chat.key === props.activeKey}
									enabled={props.enabled}
									platform={props.platform}
									onOpen={props.onOpen}
									onNavigate={navigate}
									onRename={props.onRename}
									onDelete={props.onDelete}
									key={chat.key}
								/>
							))}
						</ul>
					</section>
				))}
				{ordered.length > limit && <button type="button" className={cn(ghostButton, "px-2 py-1 text-sm")} onClick={() => setLimit((n) => n + 50)}>Show more chats</button>}
			</div>
			</div>
			<div className="relative flex shrink-0 items-center justify-end gap-1 border-t border-line px-2.5 py-2">
				{props.updateReady && <button type="button" data-testid="update-ready" className={cn(ghostButton, "mr-auto inline-flex items-center gap-2 text-xs font-medium !text-accent")} onClick={props.onUpdates}><span className="size-1.5 rounded-full bg-accent" /> Update ready</button>}
				<HelpButton platform={props.platform} />
				<SettingsMenu onUpdates={props.onUpdates} onModels={props.onModels} theme={props.theme} fullAccess={props.fullAccess} rememberFullAccess={props.rememberFullAccess} platform={props.platform} />
			</div>
		</nav>
	);
}
