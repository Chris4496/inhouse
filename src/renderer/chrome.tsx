/** The frame around the conversation: icons, the chat list and the folder picker. */

import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppPlatform, ChatSummary, ModelChoice, Theme } from "../shared/types.ts";
import { fileName, Spinner } from "./chat-elements.tsx";
import { formatBytes, Logo, useSlidingText } from "./components.tsx";
import { platformCopy } from "./platform.ts";
import { button, cn, dangerButton, ghostButton, iconButton, primaryButton } from "./ui.ts";

function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			{children}
		</svg>
	);
}

export const PlusIcon = () => (
	<Icon size={18}>
		<path d="M8 3v10M3 8h10" />
	</Icon>
);
export const ArrowUpIcon = () => (
	<Icon>
		<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
	</Icon>
);
export const StopIcon = () => (
	<Icon>
		<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />
	</Icon>
);
export const ChevronIcon = () => (
	<Icon size={12}>
		<path d="m4 6 4 4 4-4" />
	</Icon>
);
const CheckIcon = () => (
	<Icon>
		<path d="m3.5 8.5 3 3 6-7" />
	</Icon>
);
export const FolderIcon = () => (
	<Icon>
		<path d="M1.8 4.2c0-.6.5-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.3c0 .6-.4 1-1 1H2.8c-.5 0-1-.4-1-1z" />
	</Icon>
);
export const GlobeIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="6.2" />
		<path d="M1.8 8h12.4M8 1.8c1.7 1.7 2.5 3.8 2.5 6.2s-.8 4.5-2.5 6.2c-1.7-1.7-2.5-3.8-2.5-6.2s.8-4.5 2.5-6.2z" />
	</Icon>
);
export const SidebarIcon = () => (
	<Icon>
		<rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" />
		<path d="M6 2.8v10.4" />
	</Icon>
);
export const ComposeIcon = () => (
	<Icon>
		<path d="M13.2 8.5v4c0 .6-.4 1-1 1H3.5c-.6 0-1-.4-1-1V3.8c0-.6.4-1 1-1h4" />
		<path d="m11.7 2.3 2 2-5.4 5.4-2.4.4.4-2.4z" />
	</Icon>
);
const SunIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="2.8" />
		<path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
	</Icon>
);
const MoonIcon = () => (
	<Icon>
		<path d="M13.4 9.6A5.8 5.8 0 0 1 6.4 2.6a5.8 5.8 0 1 0 7 7z" />
	</Icon>
);
const MonitorIcon = () => (
	<Icon>
		<rect x="1.8" y="2.8" width="12.4" height="8.4" rx="1.5" />
		<path d="M5.8 13.6h4.4M8 11.2v2.4" />
	</Icon>
);
const HelpIcon = () => (
	<Icon size={19}>
		<circle cx="8" cy="8" r="6.2" />
		<path d="M6.2 6.4a1.9 1.9 0 1 1 2.9 1.6c-.6.4-1.1.8-1.1 1.6" />
		<path d="M8 11.6v.1" />
	</Icon>
);
const GearIcon = () => (
	<Icon size={19}>
		{/* Drawn on a 24-unit grid, scaled to the 16-unit icon box. */}
		<g transform="scale(0.6667)" strokeWidth="2.1">
			<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
			<circle cx="12" cy="12" r="3" />
		</g>
	</Icon>
);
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
const SearchIcon = () => (
	<Icon size={13}>
		<circle cx="7" cy="7" r="4.8" />
		<path d="m10.8 10.8 3 3" />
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

function groupByDay(chats: ChatSummary[]): Array<{ label: string; chats: ChatSummary[] }> {
	const groups: Array<{ label: string; chats: ChatSummary[] }> = [];
	for (const chat of chats) {
		const label = dayLabel(chat.modified);
		const last = groups.at(-1);
		if (last?.label === label) last.chats.push(chat);
		else groups.push({ label, chats: [chat] });
	}
	return groups;
}

/** Closes a menu on Escape or a click outside `root`. */
function useDismiss(open: boolean, setOpen: (open: boolean) => void) {
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const dismiss = (event: MouseEvent | KeyboardEvent) => {
			if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener("mousedown", dismiss);
		document.addEventListener("keydown", dismiss);
		return () => {
			document.removeEventListener("mousedown", dismiss);
			document.removeEventListener("keydown", dismiss);
		};
	}, [open, setOpen]);
	return root;
}

const THEMES: Array<{ value: Theme; label: string; icon: ReactNode }> = [
	{ value: "system", label: "System", icon: <MonitorIcon /> },
	{ value: "light", label: "Light", icon: <SunIcon /> },
	{ value: "dark", label: "Dark", icon: <MoonIcon /> },
];

/** Appearance: follow the system, or always light or dark. */
function ThemeSwitch(props: { theme: Theme }) {
	return (
		<div className="flex rounded-lg bg-hover p-0.5" role="radiogroup" aria-label="Appearance" data-testid="theme-switch">
			{THEMES.map((option) => {
				const active = option.value === props.theme;
				return (
					// biome-ignore lint/a11y/useSemanticElements: a segmented control; buttons with the radio role are the usual pattern
					<button
						type="button"
						role="radio"
						aria-checked={active}
						className={cn(
							"flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-[0.82rem]",
							active ? "bg-surface text-fg shadow-sm" : "text-muted hover:text-fg",
						)}
						data-testid={`theme-${option.value}`}
						title={option.value === "system" ? "Match the system appearance" : `Always ${option.value}`}
						key={option.value}
						onClick={() => void window.desk.setTheme(option.value)}
					>
						{option.icon}
						{option.label}
					</button>
				);
			})}
		</div>
	);
}

/** The settings button at the foot of the sidebar, and the panel it opens. */
function SettingsMenu(props: { theme: Theme; fullAccess: boolean; platform: AppPlatform }) {
	const [open, setOpen] = useState(false);
	const root = useDismiss(open, setOpen);
	const copy = platformCopy(props.platform);
	return (
		<div ref={root}>
			<button
				type="button"
				className={cn(iconButton, "!size-[34px]", open && "bg-hover !text-fg")}
				data-testid="settings-button"
				title="Settings"
				aria-label="Settings"
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<GearIcon />
			</button>
			{open && (
				// Positioned against the sidebar's footer, so it spans the sidebar rather than hanging off the button.
				<div
					className="absolute right-2.5 bottom-[calc(100%+6px)] left-2.5 z-10 rounded-xl border border-line bg-surface p-2.5 text-fg shadow-card"
					role="dialog"
					aria-label="Settings"
					data-testid="settings-panel"
				>
					<p className="px-0.5 pb-1.5 text-[0.78rem] text-muted">Appearance</p>
					<ThemeSwitch theme={props.theme} />
					<hr className="my-2.5 border-line" />
					<div className="flex items-center justify-between gap-3 px-0.5">
						<span id="full-access-label">Full access</span>
						<button
							type="button"
							role="switch"
							aria-checked={props.fullAccess}
							aria-labelledby="full-access-label"
							aria-describedby="full-access-note"
							className={cn("flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors", props.fullAccess ? "bg-danger" : "bg-line")}
							data-testid="full-access-switch"
							onClick={() => void window.desk.setFullAccess(!props.fullAccess)}
						>
							<span className={cn("size-4 rounded-full bg-surface shadow-sm transition-transform", props.fullAccess && "translate-x-4")} />
						</button>
					</div>
					<p className="px-0.5 pt-1 text-[0.78rem] text-muted" id="full-access-note">
						Lets the assistant read and save files in any folder on {copy.device}. Passwords, keys and system files stay off limits.
					</p>
				</div>
			)}
		</div>
	);
}

function helpEntries(platform: AppPlatform): Array<{ title: string; text: string }> {
	const copy = platformCopy(platform);
	return [
		{ title: "Ask in plain words", text: "Type what you need in the message box, or start from one of the suggestions under it." },
		{
			title: "Bring your files",
			text: "Press + or drop files onto the window. It reads PDF, Word, Excel and PowerPoint files, and the text in images.",
		},
		{
			title: "One folder to work in",
			text: "The assistant reads and saves files only in the folder shown under the message box, and asks before replacing a file. Choose the folder there before you start a chat. To let it reach your other folders, turn on Full access in Settings.",
		},
		{ title: "Search the web, or not", text: `With Search on, it can look things up online. Turn it off and nothing leaves ${copy.device}.` },
		{
			title: "Your chats are kept",
			text: "Each chat is saved in the sidebar. One chat can reply at a time; you can read the others while you wait.",
		},
		{
			title: "Private, and worth checking",
			text: `The model runs on ${copy.device}, with no account. It is a small model and can be wrong, so check what matters.`,
		},
	];
}

/** The help button at the foot of the sidebar, and the introduction it opens. */
function HelpButton({ platform }: { platform: AppPlatform }) {
	const [open, setOpen] = useState(false);
	const root = useDismiss(open, setOpen);
	const copy = platformCopy(platform);
	return (
		<>
			<button
				type="button"
				className={cn(iconButton, "!size-[34px]")}
				data-testid="help-button"
				title="How Inhouse works"
				aria-label="Help"
				aria-haspopup="dialog"
				onClick={() => setOpen(true)}
			>
				<HelpIcon />
			</button>
			{open && (
				<div className="fixed inset-0 z-20 grid animate-[fade-in_0.15s_ease-out] place-items-center overflow-y-auto bg-bg/80 p-6">
					<div
						className="w-full max-w-[520px] rounded-2xl border border-line bg-surface p-6 text-fg shadow-card"
						role="dialog"
						aria-modal="true"
						aria-labelledby="help-title"
						data-testid="help-panel"
						ref={root}
					>
						<h2 className="font-serif text-[1.6rem] leading-tight tracking-tight" id="help-title">
							<Logo className="mr-[0.35em]" />
							Welcome to Inhouse
						</h2>
						<p className="mt-1.5 text-muted">An assistant for everyday office work that runs on {copy.yourDevice}.</p>
						<dl className="mt-5 flex flex-col gap-3.5">
							{helpEntries(platform).map((entry) => (
								<div key={entry.title}>
									<dt className="font-semibold">{entry.title}</dt>
									<dd className="text-[0.93rem] text-muted">{entry.text}</dd>
								</div>
							))}
						</dl>
						<div className="mt-6 flex justify-end">
							{/* biome-ignore lint/a11y/noAutofocus: a dialog puts the focus on its button */}
							<button type="button" className={primaryButton} data-testid="help-close" autoFocus onClick={() => setOpen(false)}>
								Got it
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}

/** Confirmation before moving a chat to the Trash. */
export function DeleteChatDialog(props: {
	chat: ChatSummary;
	platform: AppPlatform;
	onCancel(): void;
	onConfirm(): void;
}) {
	const { onCancel } = props;
	const handleDismiss = useCallback(
		(open: boolean) => {
			if (!open) onCancel();
		},
		[onCancel],
	);
	const root = useDismiss(true, handleDismiss);
	const copy = platformCopy(props.platform);
	return (
		<div className="fixed inset-0 z-20 grid animate-[fade-in_0.15s_ease-out] place-items-center overflow-y-auto bg-bg/80 p-6">
			<div
				className="w-full max-w-[400px] rounded-2xl border border-line bg-surface p-6 text-fg shadow-card"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="delete-chat-title"
				aria-describedby="delete-chat-note"
				data-testid="delete-chat-dialog"
				ref={root}
			>
				<h2 className="text-[1.1rem] font-semibold tracking-tight" id="delete-chat-title">
					Delete chat?
				</h2>
				<p className="mt-2 text-[0.93rem] text-muted [overflow-wrap:anywhere]" id="delete-chat-note">
					“{props.chat.title}” will be moved to the {copy.trash}.
					{props.chat.running && " The reply in progress will be stopped."}
				</p>
				<div className="mt-5 flex justify-end gap-2">
					{/* biome-ignore lint/a11y/noAutofocus: focus the safe action when confirming a destructive change */}
					<button type="button" className={button} data-testid="delete-chat-cancel" autoFocus onClick={props.onCancel}>
						Cancel
					</button>
					<button type="button" className={dangerButton} data-testid="delete-chat-confirm" onClick={props.onConfirm}>
						Delete
					</button>
				</div>
			</div>
		</div>
	);
}

/** One chat in the sidebar. A title too long for the row slides along while the pointer is on the row. */
function ChatRow(props: {
	chat: ChatSummary;
	active: boolean;
	enabled: boolean;
	platform: AppPlatform;
	onOpen(chat: ChatSummary): void;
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
		// A fixed height keeps the row still when the action buttons appear on hover.
		<li
			className={cn("group flex h-9 items-center rounded-lg", active ? "bg-hover" : "hover:bg-hover")}
			data-testid="chat-item"
			data-active={active}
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
						className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-[0.92rem]"
						data-testid="chat-open"
						title={`${chat.title}\n${chat.cwd}`}
						disabled={!props.enabled}
						onClick={() => props.onOpen(chat)}
						onDoubleClick={() => {
							if (props.enabled) beginRename();
						}}
					>
						{chat.running ? (
							<span role="img" aria-label="Working" className="flex" data-testid="running">
								<Spinner className="size-3" />
							</span>
						) : (
							chat.unread && <span role="img" aria-label="New reply" className="size-[7px] shrink-0 rounded-full bg-accent" data-testid="unread" />
						)}
						<span className="truncate" ref={title.ref}>
							{chat.title}
						</span>
					</button>
					<button
						type="button"
						className="hidden h-full shrink-0 items-center rounded-lg px-1.5 text-muted group-hover:flex hover:text-fg focus-visible:flex disabled:!hidden"
						title="Rename chat"
						aria-label={`Rename chat: ${chat.title}`}
						disabled={!props.enabled}
						onClick={beginRename}
					>
						<PencilIcon />
					</button>
					<button
						type="button"
						className="hidden h-full shrink-0 items-center rounded-lg px-2 text-muted group-hover:flex hover:text-danger focus-visible:flex disabled:!hidden"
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
	/** Key of the chat on screen. */
	activeKey: string | undefined;
	/** False until the assistant is ready. */
	enabled: boolean;
	theme: Theme;
	fullAccess: boolean;
	platform: AppPlatform;
	/** The window fills the screen, so no room is needed for the macOS window buttons. */
	fullscreen: boolean;
	onToggle(): void;
	onNew(): void;
	onOpen(chat: ChatSummary): void;
	onRename(chat: ChatSummary, title: string): void;
	onDelete(chat: ChatSummary): void;
}) {
	const [query, setQuery] = useState("");
	const needle = query.trim().toLowerCase();
	const filtered = needle
		? props.chats.filter((chat) => chat.title.toLowerCase().includes(needle) || chat.cwd.toLowerCase().includes(needle))
		: props.chats;
	const groups = groupByDay(filtered);
	return (
		<nav className="flex w-[264px] shrink-0 flex-col border-r border-line bg-sidebar" aria-label="Chats" data-testid="sidebar">
			{/* Leaves room for the macOS window buttons and lets the window be dragged. */}
			<div className={cn("drag flex h-12 shrink-0 items-center justify-between pr-2.5", props.fullscreen ? "pl-2.5" : "pl-[84px]")}>
				<button type="button" className={cn(iconButton, "no-drag")} title="Hide sidebar" aria-label="Hide sidebar" onClick={props.onToggle}>
					<SidebarIcon />
				</button>
				<button type="button" className={cn(iconButton, "no-drag")} title="New chat" aria-label="New chat" disabled={!props.enabled} onClick={props.onNew}>
					<ComposeIcon />
				</button>
			</div>
			<div className="flex shrink-0 items-center gap-2.5 px-4 pt-1.5">
				<Logo className="text-[1.45rem]" />
				<span className="text-[1.2rem] font-semibold tracking-tight">Inhouse</span>
			</div>
			{props.chats.length > 0 && (
				<div className="px-2.5 pt-2.5">
					<div className="flex items-center gap-1.5 rounded-lg border border-line bg-bg/60 px-2 py-1 text-[0.85rem] text-muted focus-within:border-muted">
						<SearchIcon />
						<input
							type="text"
							className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-muted"
							placeholder="Search chats…"
							aria-label="Search chats"
							data-testid="chat-search"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
						/>
						{query && (
							<button
								type="button"
								className="grid size-4 place-items-center rounded text-muted hover:text-fg"
								aria-label="Clear search"
								onClick={() => setQuery("")}
							>
								<CloseIcon />
							</button>
						)}
					</div>
				</div>
			)}
			<div className="relative min-h-0 flex-1">
			{/* Chats fade out as they scroll up under the name, as the conversation does at its edges. */}
			<div className="pointer-events-none absolute top-0 right-2.5 left-0 z-[1] h-[18px] bg-linear-to-b from-sidebar/80 to-transparent" data-testid="sidebar-fade" />
			<div className="h-full overflow-y-auto px-2 pt-[18px] pb-4">
				{groups.length === 0 && (
					<p className="px-2 py-1 text-[0.87rem] text-muted">{needle ? "No matching chats." : "Your chats will appear here."}</p>
				)}
				{groups.map((group) => (
					<section className="mb-4" key={group.label}>
						<h2 className="px-2 pb-1.5 text-[0.8rem] font-medium text-muted">{group.label}</h2>
						<ul className="flex flex-col gap-1">
							{group.chats.map((chat) => (
								<ChatRow
									chat={chat}
									active={chat.key === props.activeKey}
									enabled={props.enabled}
									platform={props.platform}
									onOpen={props.onOpen}
									onRename={props.onRename}
									onDelete={props.onDelete}
									key={chat.key}
								/>
							))}
						</ul>
					</section>
				))}
			</div>
			</div>
			<div className="relative flex shrink-0 items-center justify-end gap-1 border-t border-line px-2.5 py-2">
				<HelpButton platform={props.platform} />
				<SettingsMenu theme={props.theme} fullAccess={props.fullAccess} platform={props.platform} />
			</div>
		</nav>
	);
}

/** The folder the assistant works in, with a menu to switch. */
/**
 * Where a menu under a button goes: it drops down when it fits there and opens
 * upwards when it does not, and scrolls inside itself rather than run past the
 * edge of the window. `items` is the number of entries, so a menu that fills in
 * late is measured again.
 */
function useMenuPlacement(open: boolean, root: { current: HTMLDivElement | null }, items: number) {
	const menu = useRef<HTMLDivElement>(null);
	const [placement, setPlacement] = useState<{ above: boolean; maxHeight: number }>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `items` changing means the menu has to be measured again
	useLayoutEffect(() => {
		if (!open) return;
		const fit = () => {
			const button = root.current?.getBoundingClientRect();
			if (!button || !menu.current) return;
			// 4px between button and menu, 12px kept clear at the window's edge.
			const below = window.innerHeight - button.bottom - 16;
			const above = button.top - 16;
			const needed = menu.current.scrollHeight + 2;
			const goAbove = needed > below && above > below;
			setPlacement({ above: goAbove, maxHeight: Math.max(120, goAbove ? above : below) });
		};
		fit();
		window.addEventListener("resize", fit);
		return () => window.removeEventListener("resize", fit);
	}, [open, root, items]);
	return { menu, placement };
}

export function ProjectPicker(props: { workspace: string; recent: string[]; disabled: boolean; platform: AppPlatform }) {
	const [open, setOpen] = useState(false);
	const root = useDismiss(open, setOpen);
	const copy = platformCopy(props.platform);

	const { menu, placement } = useMenuPlacement(open, root, props.recent.length);

	const choose = (action: () => Promise<void>) => {
		setOpen(false);
		void action();
	};
	const others = props.recent.filter((folder) => folder !== props.workspace).slice(0, 6);

	const menuItem = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover";
	return (
		<div className="relative" ref={root}>
			<button
				type="button"
				className={cn(ghostButton, "flex max-w-[260px] items-center gap-1.5 !text-fg")}
				data-testid="project-button"
				aria-haspopup="menu"
				aria-expanded={open}
				disabled={props.disabled}
				title={`The assistant can read and save files in ${props.workspace}`}
				onClick={() => setOpen((value) => !value)}
			>
				<FolderIcon />
				<span className="truncate">{fileName(props.workspace) || "Choose folder"}</span>
				<ChevronIcon />
			</button>
			{open && (
				<div
					className={cn(
						"absolute left-0 z-10 w-[280px] overflow-y-auto rounded-xl border border-line bg-surface p-1.5 text-fg shadow-card",
						placement?.above ? "bottom-[calc(100%+4px)]" : "top-[calc(100%+4px)]",
					)}
					style={{ maxHeight: placement?.maxHeight }}
					role="menu"
					data-testid="project-menu"
					ref={menu}
				>
					<p className="px-2 pt-1 text-[0.78rem] text-muted">The assistant works in this folder</p>
					<p className="px-2 pb-1 [overflow-wrap:anywhere]">{props.workspace}</p>
					{others.length > 0 && <hr className="my-1.5 border-line" />}
					{others.map((folder) => (
						<button type="button" role="menuitem" className={menuItem} key={folder} title={folder} onClick={() => choose(() => window.desk.setWorkspace(folder))}>
							<FolderIcon />
							<span className="truncate">{fileName(folder)}</span>
						</button>
					))}
					<hr className="my-1.5 border-line" />
					<button type="button" role="menuitem" className={menuItem} onClick={() => choose(() => window.desk.chooseWorkspace())}>
						Choose another folder…
					</button>
					<button type="button" role="menuitem" className={menuItem} onClick={() => choose(() => window.desk.openWorkspace())}>
						Show in {copy.fileManager}
					</button>
				</div>
			)}
		</div>
	);
}

/**
 * Under the message box: whether the model in use is the smart or the fast one,
 * which opens the list of models this computer can run. When multiple choices
 * share the same trait (e.g. two "Smart" models), the model's name is shown
 * alongside it so the user can tell them apart.
 */
export function ModelPicker(props: {
	label: string;
	name: string;
	description: string;
	current: string;
	disabled: boolean;
	platform: AppPlatform;
	onChoose(id: string): void;
}) {
	const [open, setOpen] = useState(false);
	const [models, setModels] = useState<ModelChoice[]>([]);
	const root = useDismiss(open, setOpen);
	const { menu, placement } = useMenuPlacement(open, root, models.length);
	const copy = platformCopy(props.platform);

	// Asked again each time the menu opens: a model may have been downloaded since.
	// biome-ignore lint/correctness/useExhaustiveDependencies: opening the menu or switching models is what asks again
	useEffect(() => {
		let current = true;
		void window.desk.listModels().then((list) => {
			if (current) setModels(list);
		});
		return () => {
			current = false;
		};
	}, [open, props.current]);

	const traitCounts = new Map<string, number>();
	for (const model of models) traitCounts.set(model.trait, (traitCounts.get(model.trait) ?? 0) + 1);
	const displayLabel = (trait: string, name: string) => ((traitCounts.get(trait) ?? 0) > 1 && name ? `${trait} · ${name}` : trait);

	if (models.length < 2) {
		return (
			<span className="truncate px-2" title={props.description ? `${props.description} Runs on ${copy.yourDevice}.` : `Runs on ${copy.yourDevice}`}>
				{props.label}
			</span>
		);
	}
	return (
		<div className="relative min-w-0" ref={root}>
			<button
				type="button"
				className={cn(ghostButton, "flex max-w-full items-center gap-1.5")}
				data-testid="model-button"
				aria-haspopup="menu"
				aria-expanded={open}
				disabled={props.disabled}
				title={`${props.description} Runs on ${copy.yourDevice}. Click to switch.`}
				onClick={() => setOpen((value) => !value)}
			>
				<span className="truncate">{displayLabel(props.label, props.name)}</span>
				<ChevronIcon />
			</button>
			{open && (
				<div
					className={cn(
						"absolute right-0 z-10 w-[280px] overflow-y-auto rounded-xl border border-line bg-surface p-1.5 text-fg shadow-card",
						placement?.above ? "bottom-[calc(100%+4px)]" : "top-[calc(100%+4px)]",
					)}
					style={{ maxHeight: placement?.maxHeight }}
					role="menu"
					data-testid="model-menu"
					ref={menu}
				>
					<p className="px-2 pt-1 pb-1.5 text-[0.78rem] text-muted">These run on {copy.device}. Switching takes a few seconds.</p>
					{models.map((model) => {
						const active = model.id === props.current;
						return (
							<button
								type="button"
								role="menuitemradio"
								aria-checked={active}
								className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover"
								key={model.id}
								onClick={() => {
									setOpen(false);
									if (!active) props.onChoose(model.id);
								}}
							>
								<span className="min-w-0 flex-1">
									<span className="block truncate">{displayLabel(model.trait, model.name)}</span>
									<span className="block text-[0.78rem] text-muted">
										{[model.description, !model.installed && `${formatBytes(model.downloadBytes)} download`].filter(Boolean).join(" · ")}
									</span>
								</span>
								{active && <CheckIcon />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}
