/** The frame around the conversation: icons, the chat list and the folder picker. */

import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ChatSummary } from "../shared/types.ts";
import { fileName, Logo, Spinner } from "./components.tsx";
import { cn, ghostButton, iconButton } from "./ui.ts";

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
const CloseIcon = () => (
	<Icon size={12}>
		<path d="m4 4 8 8M12 4l-8 8" />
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

export function Sidebar(props: {
	chats: ChatSummary[];
	/** Key of the chat on screen. */
	activeKey: string | undefined;
	/** False until the assistant is ready. */
	enabled: boolean;
	onToggle(): void;
	onNew(): void;
	onOpen(chat: ChatSummary): void;
	onDelete(chat: ChatSummary): void;
}) {
	const groups = groupByDay(props.chats);
	return (
		<nav className="flex w-[264px] shrink-0 flex-col border-r border-line bg-sidebar" aria-label="Chats" data-testid="sidebar">
			{/* Leaves room for the macOS window buttons and lets the window be dragged. */}
			<div className="drag flex h-12 shrink-0 items-center justify-between pr-2.5 pl-[84px]">
				<button type="button" className={cn(iconButton, "no-drag")} title="Hide sidebar" aria-label="Hide sidebar" onClick={props.onToggle}>
					<SidebarIcon />
				</button>
				<button type="button" className={cn(iconButton, "no-drag")} title="New chat" aria-label="New chat" disabled={!props.enabled} onClick={props.onNew}>
					<ComposeIcon />
				</button>
			</div>
			<div className="flex shrink-0 items-center gap-2.5 px-4 pt-1.5 pb-3.5">
				<Logo className="relative -top-[3px] text-[1.9rem]" />
				<span className="text-[1.2rem] font-semibold tracking-tight">Pi Desk</span>
			</div>
			<div className="flex-1 overflow-y-auto px-2 pt-1 pb-4">
				{groups.length === 0 && <p className="px-2 py-1 text-[0.87rem] text-muted">Your chats will appear here.</p>}
				{groups.map((group) => (
					<section className="mb-4" key={group.label}>
						<h2 className="px-2 pb-1.5 text-[0.8rem] font-medium text-muted">{group.label}</h2>
						<ul className="flex flex-col gap-1">
							{group.chats.map((chat) => {
								const active = chat.key === props.activeKey;
								return (
									// A fixed height keeps the row still when the delete button appears on hover.
									<li
										className={cn("group flex h-9 items-center rounded-lg", active ? "bg-hover" : "hover:bg-hover")}
										data-testid="chat-item"
										data-active={active}
										data-running={chat.running}
										key={chat.key}
									>
										<button
											type="button"
											className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-[0.92rem]"
											data-testid="chat-open"
											title={`${chat.title}\n${chat.cwd}`}
											disabled={!props.enabled}
											onClick={() => props.onOpen(chat)}
										>
											{chat.running ? (
												<span role="img" aria-label="Working" className="flex" data-testid="running">
													<Spinner className="size-3" />
												</span>
											) : (
												chat.unread && (
													<span role="img" aria-label="New reply" className="size-[7px] shrink-0 rounded-full bg-accent" data-testid="unread" />
												)
											)}
											<span className="truncate">{chat.title}</span>
										</button>
										<button
											type="button"
											className="hidden h-full shrink-0 items-center rounded-lg px-2.5 text-muted group-hover:flex hover:text-danger focus-visible:flex disabled:!hidden"
											title="Move to Trash"
											aria-label={`Delete chat: ${chat.title}`}
											disabled={!props.enabled}
											onClick={() => props.onDelete(chat)}
										>
											<CloseIcon />
										</button>
									</li>
								);
							})}
						</ul>
					</section>
				))}
			</div>
		</nav>
	);
}

/** The folder the assistant works in, with a menu to switch. */
export function ProjectPicker(props: { workspace: string; recent: string[]; disabled: boolean }) {
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const close = (event: MouseEvent | KeyboardEvent) => {
			if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener("mousedown", close);
		document.addEventListener("keydown", close);
		return () => {
			document.removeEventListener("mousedown", close);
			document.removeEventListener("keydown", close);
		};
	}, [open]);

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
				<div className="absolute top-[calc(100%+4px)] left-0 z-10 w-[280px] rounded-xl border border-line bg-surface p-1.5 text-fg shadow-card" role="menu">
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
						Show in Finder
					</button>
				</div>
			)}
		</div>
	);
}
