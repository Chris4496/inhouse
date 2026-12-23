/** The frame around the conversation: icons, the chat list and the folder picker. */

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppPlatform, ChatSummary, ModelChoice, Theme } from "../shared/types.ts";
import { fileName } from "./chat-elements.tsx";
import { formatBytes, Logo } from "./components.tsx";
import { modelSpecs } from "./models.tsx";
import { Modal } from "./modal.tsx";
import { platformCopy } from "./platform.ts";
import { button, cn, dangerButton, ghostButton, iconButton, primaryButton, segment, segments, shortcut } from "./ui.ts";

import { DisclosureIcon, FileTextIcon, FolderIcon, GlobeIcon, Icon, LockIcon } from "./icons.tsx";
export { FolderIcon, GlobeIcon, Icon } from "./icons.tsx";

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
/** Escape returns to the trigger. Moving focus or clicking outside closes the popover. */
function useDismiss(open: boolean, setOpen: (open: boolean) => void) {
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const dismiss = (event: MouseEvent | FocusEvent) => {
			if (!root.current?.contains(event.target as Node)) setOpen(false);
		};
		const keys = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || !root.current) return;
			if (event.key === "Escape") {
				event.preventDefault();
				setOpen(false);
				root.current.querySelector("button")?.focus({ preventScroll: true });
				return;
			}
			if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
			const choices = Array.from(root.current.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:enabled'));
			if (!choices.length) return;
			const index = document.activeElement instanceof HTMLButtonElement ? choices.indexOf(document.activeElement) : -1;
			const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 :
				event.key === "ArrowUp" ? (index <= 0 ? choices.length - 1 : index - 1) : (index + 1) % choices.length;
			event.preventDefault();
			choices[next]?.focus();
		};
		document.addEventListener("mousedown", dismiss);
		document.addEventListener("focusin", dismiss);
		document.addEventListener("keydown", keys);
		return () => {
			document.removeEventListener("mousedown", dismiss);
			document.removeEventListener("focusin", dismiss);
			document.removeEventListener("keydown", keys);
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
		<div className={cn(segments, "grid-cols-3")} role="radiogroup" aria-label="Appearance" data-testid="theme-switch">
			{THEMES.map((option, index) => {
				const active = option.value === props.theme;
				return (
					// biome-ignore lint/a11y/useSemanticElements: a segmented control; buttons with the radio role are the usual pattern
					<button
						type="button"
						role="radio"
						aria-checked={active}
						className={cn(segment(active), "max-[850px]:[&_svg]:hidden")}
						tabIndex={active ? 0 : -1}
						onKeyDown={(event) => {
							const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
							if (!delta) return;
							event.preventDefault();
							const next = (index + delta + THEMES.length) % THEMES.length;
							const choice = event.currentTarget.parentElement?.querySelectorAll("button")[next];
							choice?.focus();
							choice?.click();
						}}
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
export function SettingsMenu(props: { onUpdates(): void; onModels(): void; theme: Theme; fullAccess: boolean; rememberFullAccess: boolean; platform: AppPlatform }) {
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
					<button type="button" data-testid="manage-models" aria-haspopup="dialog" className={cn(ghostButton, "flex w-full items-center justify-between !text-fg")}
						onClick={() => { root.current?.querySelector("button")?.focus(); setOpen(false); props.onModels(); }}>Models <DisclosureIcon /></button>
					<button type="button" data-testid="manage-updates" aria-haspopup="dialog" className={cn(ghostButton, "flex w-full items-center justify-between !text-fg")}
						onClick={() => { root.current?.querySelector("button")?.focus(); setOpen(false); props.onUpdates(); }}>App updates <DisclosureIcon /></button>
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
						Allows access beyond the shared folder on {copy.device}. Web queries can include file details.
						{props.fullAccess && (props.rememberFullAccess ? " Remembered between launches." : " Ends when you quit.")}
					</p>
				</div>
			)}
		</div>
	);
}

const helpEntries = [
	{ icon: <FolderIcon />, title: "Folders are optional", text: "Start chatting right away, or pick a working folder below the message box before you start. Inhouse asks before replacing files or moving them to the trash." },
	{ icon: <FileTextIcon />, title: "Check the sources", text: "Use + or drop files into the chat. Follow a citation to its saved passage, or expand activity above a reply to see what was opened and saved." },
	{ icon: <GlobeIcon />, title: "Control web access", text: "Use the lock or globe in the message box to switch web access on or off. Queries can include file details. The setting applies across chats." },
	{ icon: <LockIcon />, title: "Keep control of your files", text: "Inhouse can use your shared folder and attachments. Full access in Settings also lets it work in other folders." },
];
const shortcuts = [["New chat", "N"], ["Search chats", "K"], ["Find in this chat", "F"], ["Toggle sidebar", "B"]];

/** The help button at the foot of the sidebar, and the introduction it opens. */
export function HelpButton({ platform }: { platform: AppPlatform }) {
	const [open, setOpen] = useState(false);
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
				<Modal titleId="help-title" testId="help-panel" className="max-w-[550px] !p-0" onDismiss={() => setOpen(false)}>
					<div className="max-h-[86vh] flex flex-col">
						<div className="min-h-0 overflow-y-auto p-6">
							<h2 className="font-serif text-[1.65rem] leading-tight tracking-tight" id="help-title">
								<Logo className="mr-[0.35em]" />Welcome to Inhouse
							</h2>
							<p className="mt-1.5 text-sm text-muted">The assistant runs on {copy.yourDevice}. Check important details in its replies.</p>
							<dl className="mt-5 flex flex-col gap-4">
								{helpEntries.map((entry) => (
									<div key={entry.title} className="relative pl-11">
										<dt className="font-semibold">
											<span className="absolute left-0 grid size-8 place-items-center rounded-lg bg-sunken text-accent">{entry.icon}</span>
											{entry.title}
										</dt>
										<dd className="mt-0.5 text-[0.91rem] text-muted">{entry.text}</dd>
									</div>
								))}
							</dl>
							<h3 className="mt-5 border-t border-line pt-4 font-semibold">Keyboard shortcuts</h3>
							<dl className="mt-2 grid grid-cols-2 gap-x-8 gap-y-2 text-sm">
								{shortcuts.map(([action, key]) => (
									<div key={action} className="flex items-center justify-between gap-2">
										<dt>{action}</dt><dd><kbd className={shortcut}>{platform === "mac" ? "⌘" : "Ctrl+"}{key}</kbd></dd>
									</div>
								))}
							</dl>
						</div>
						<div className="flex justify-end border-t border-line px-6 py-3">
							<button type="button" className={primaryButton} data-testid="help-close" onClick={() => setOpen(false)}>Got it</button>
						</div>
					</div>
				</Modal>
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
	const copy = platformCopy(props.platform);
	return (
		<Modal alert titleId="delete-chat-title" descriptionId="delete-chat-note" testId="delete-chat-dialog" className="max-w-[400px]" onDismiss={props.onCancel}>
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
		</Modal>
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

export function ProjectPicker(props: { workspace: string | null; recent: string[]; disabled: boolean; platform: AppPlatform }) {
	const [open, setOpen] = useState(false);
	const root = useDismiss(open, setOpen);
	const copy = platformCopy(props.platform);
	const others = props.recent.filter((folder) => folder !== props.workspace).slice(0, 6);

	const { menu, placement } = useMenuPlacement(open, root, others.length + (props.workspace ? 3 : 1));

	const choose = (action: () => Promise<void>) => {
		setOpen(false);
		void action();
	};

	const menuItem = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover";
	return (
		<div className="relative min-w-0 max-w-[260px]" ref={root}>
			<button
				type="button"
				className={cn(ghostButton, "flex max-w-full items-center gap-1.5", props.workspace ? "!text-fg" : undefined)}
				data-testid="project-button"
				aria-haspopup="menu"
				aria-expanded={open}
				disabled={props.disabled}
				title={
					props.workspace
						? `The assistant can read and save files in ${props.workspace}`
						: "No folder open. Click to choose a folder the assistant can read and save files in."
				}
				onClick={() => setOpen((value) => !value)}
			>
				<FolderIcon />
				<span className="truncate">{props.workspace ? fileName(props.workspace) : "No folder"}</span>
				<ChevronIcon />
			</button>
			{open && (
				<div
					className={cn(
						"absolute left-0 z-10 w-[320px] overflow-y-auto rounded-xl border border-line bg-surface p-1.5 text-fg shadow-card",
						placement?.above ? "bottom-[calc(100%+4px)]" : "top-[calc(100%+4px)]",
					)}
					style={{ maxHeight: placement?.maxHeight }}
					role="menu"
					data-testid="project-menu"
					ref={menu}
				>
					{props.workspace ? (
						<>
							<p className="px-2 pt-1 text-[0.78rem] text-muted">The assistant works in this folder</p>
							<p className="px-2 pb-1 [overflow-wrap:anywhere]">{props.workspace}</p>
						</>
					) : (
						<p className="px-2 py-1 text-[0.78rem] text-muted">No folder open. You can chat, search the web, and attach files, or choose a folder below.</p>
					)}
					{others.length > 0 && <hr className="my-1.5 border-line" />}
					{others.map((folder) => (
						<button type="button" role="menuitem" className={menuItem} key={folder} title={folder} onClick={() => choose(() => window.desk.setWorkspace(folder))}>
							<FolderIcon />
							<span className="truncate">{fileName(folder)}</span>
						</button>
					))}
					<hr className="my-1.5 border-line" />
					<button type="button" role="menuitem" className={menuItem} onClick={() => choose(() => window.desk.chooseWorkspace())}>
						{props.workspace ? "Choose another folder…" : "Choose a folder…"}
					</button>
					{props.workspace && (
						<>
							<button type="button" role="menuitem" className={menuItem} onClick={() => choose(() => window.desk.openWorkspace())}>
								Show in {copy.fileManager}
							</button>
							<button
								type="button"
								role="menuitem"
								className={menuItem}
								data-testid="clear-workspace"
								onClick={() => choose(() => window.desk.setWorkspace(null))}
							>
								Close folder
							</button>
						</>
					)}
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

	if (models.length < 2) {
		return (
			<span className="max-w-[48%] truncate px-2" title={props.description ? `${props.description} Runs on ${copy.yourDevice}.` : `Runs on ${copy.yourDevice}`}>
				{props.name || props.label}
			</span>
		);
	}
	return (
		<div className="relative min-w-0 max-w-[48%]" ref={root}>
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
				<span className="truncate">{props.name || props.label}</span>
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
									<span className="block truncate">{model.name}</span>
									<span className="block text-[0.78rem] text-muted">
										{[modelSpecs(model), !model.installed && `${formatBytes(model.downloadBytes)} download`].filter(Boolean).join(" · ")}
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
