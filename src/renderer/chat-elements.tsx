import { type ReactNode, useState } from "react";
import type { AppPlatform } from "../shared/types.ts";
import { platformCopy } from "./platform.ts";
import type { Item } from "./state.ts";
import { chip, cn, linkButton } from "./ui.ts";

export function UserMessageBubble({ text, files }: { text: string; files: readonly string[] }) {
	return (
		<div className="self-end rounded-[14px] bg-bubble px-3.5 py-2">
			{files.length > 0 && (
				<div className="mb-1.5 flex flex-wrap gap-1.5">
					{files.map((file) => (
						<span className={cn(chip, "!bg-surface")} key={file} title={file}>
							<span className="truncate">{fileName(file)}</span>
						</span>
					))}
				</div>
			)}
			<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
		</div>
	);
}

export function fileName(path: string): string {
	return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

export function Spinner({ className = "size-3.5" }: { className?: string }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"inline-block shrink-0 animate-spin rounded-full border-2 border-line border-t-accent align-[-2px] motion-reduce:animate-[spin_2.4s_linear_infinite]",
				className,
			)}
		/>
	);
}

/**
 * The thinking and tool steps behind a reply. They show as they happen, then
 * fold smoothly into one line once the closing reply starts, and open again on click.
 */
export function Steps({ folded, label, children, defaultOpen = false }: { folded: boolean; label: string; children: ReactNode; defaultOpen?: boolean }) {
	const [open, setOpen] = useState(defaultOpen);
	const hidden = folded && !open;
	return (
		<div className="flex min-w-0 flex-col" data-testid="steps" data-folded={hidden}>
			{folded && (
				<button
					type="button"
					className="flex max-w-full animate-[fade-in_0.3s_ease-out] items-center gap-1.5 self-start rounded text-[0.87rem] text-muted hover:text-fg"
					aria-expanded={open}
					data-testid="steps-toggle"
					onClick={() => setOpen((value) => !value)}
				>
					<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn("shrink-0 transition-transform", open && "rotate-90")}>
						<path d="m6 3 5 5-5 5" />
					</svg>
					<span className="truncate">{label}</span>
				</button>
			)}
			{/* Animating the row from 1fr to 0fr folds the steps to nothing without measuring them. */}
			<div
				className={cn(
					"grid transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none",
					hidden ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
				)}
				inert={hidden}
			>
				<div className={cn("flex min-h-0 min-w-0 flex-col gap-3 overflow-hidden", folded && "pt-3")}>{children}</div>
			</div>
		</div>
	);
}

function host(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}

type ToolItem = Extract<Item, { kind: "tool" }>;

/** What to say for each tool while it runs, once it is done, and if it fails. */
const TOOL_VERBS: Record<string, [running: string, done: string, failed: string]> = {
	read: ["Reading", "Read", "Couldn’t read"],
	search: ["Searching the web for", "Searched the web for", "Couldn’t search the web for"],
	write: ["Saving", "Saved", "Couldn’t save"],
	grep: ["Looking for", "Looked for", "Couldn’t look for"],
	find: ["Finding", "Found", "Couldn’t find"],
	ls: ["Listing", "Listed", "Couldn’t list"],
	delete: ["Deleting", "Moved to the Trash:", "Didn’t delete"],
	calculate: ["Calculating", "Calculated", "Couldn’t calculate"],
	ask: ["Waiting for your answer", "Asked you", "Couldn’t ask you"],
};

function toolLabel(item: ToolItem, platform: AppPlatform): { verb: string; subject: string } {
	const path = typeof item.args.path === "string" ? item.args.path : "";
	const trash = platformCopy(platform).trash;
	const verbs =
		item.name === "delete"
			? (["Deleting", `Moved to the ${trash}:`, "Didn’t delete"] as const)
			: (TOOL_VERBS[item.name] ?? [item.name, item.name, `Couldn’t run ${item.name}`]);
	const verb = verbs[item.status === "running" ? 0 : item.status === "done" ? 1 : 2];
	switch (item.name) {
		case "read":
			return /^https?:\/\//i.test(path) ? { verb, subject: `the page at ${host(path)}` } : { verb, subject: fileName(path) };
		case "search":
			return { verb, subject: `“${String(item.args.query ?? "")}”` };
		case "grep":
			return { verb, subject: `“${String(item.args.pattern ?? "")}”` };
		case "find":
			return { verb, subject: `files matching ${String(item.args.pattern ?? "")}` };
		case "ls":
			return { verb, subject: path ? fileName(path) : "the folder" };
		case "calculate":
			return { verb, subject: String(item.args.expression ?? "") };
		case "ask":
			return { verb, subject: "" };
		default:
			return { verb, subject: fileName(path) };
	}
}

/** A one-line reason a step failed, in plain words where the cause is known. */
function failureNote(item: ToolItem): string | undefined {
	const note = item.note?.split("\n")[0];
	if (!note) return undefined;
	if (note.includes("outside the folder the user shared")) return "That is outside the folder you shared, so the assistant can’t open it.";
	if (note.includes("Web access is switched off")) return "Web access is off.";
	if (note.includes("chose not to delete")) return "You chose to keep it.";
	return note.length > 200 ? `${note.slice(0, 200)}…` : note;
}

function isAbsoluteOrHomePath(path: string): boolean {
	return (
		path.startsWith("/") ||
		path.startsWith("\\\\") ||
		/^[a-zA-Z]:[/\\]/.test(path) ||
		path === "~" ||
		path.startsWith("~/") ||
		path.startsWith("~\\")
	);
}

export function ToolRow({
	item,
	workspace = "",
	platform = "mac",
	onOpenFile,
}: {
	item: ToolItem;
	workspace?: string;
	platform?: AppPlatform;
	onOpenFile?: (path: string) => void;
}) {
	const { verb, subject } = toolLabel(item, platform);
	const path = typeof item.args.path === "string" ? item.args.path : "";
	const saved = item.name === "write" && item.status === "done" && path;
	// As pi reads it: a leading @ is dropped, and ~ (the home folder) is left for the app to expand.
	const typed = path.replace(/^@/, "");
	const sep = workspace.includes("\\") ? "\\" : "/";
	const base = workspace.replace(/[/\\]+$/, "");
	const absolute = isAbsoluteOrHomePath(typed) ? typed : `${base}${sep}${typed}`;
	return (
		<div className="flex items-baseline gap-2 text-[0.9rem] text-muted" data-status={item.status}>
			<span className={cn("w-4 shrink-0 text-center", item.status === "error" ? "font-bold text-danger" : "text-accent")} aria-hidden="true">
				{item.status === "running" ? <Spinner /> : item.status === "error" ? "!" : "✓"}
			</span>
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{verb}
				{subject && <span className="text-fg"> {subject}</span>}
				{item.status === "error" && <span className="block text-[0.85rem]">{failureNote(item)}</span>}
			</span>
			{saved && onOpenFile && (
				<button type="button" className={linkButton} onClick={() => onOpenFile(absolute)}>
					Open
				</button>
			)}
		</div>
	);
}
