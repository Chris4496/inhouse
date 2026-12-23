import { type ReactNode, useId, useState } from "react";
import type { AppPlatform } from "../shared/types.ts";
import { destinationLabel, fileName, toolPath, wasDeclined } from "./evidence.ts";
import { ActivityIcon, AlertIcon, CalculatorIcon, DisclosureIcon, DocumentIcon, DoneIcon, FileTextIcon, FolderIcon, GlobeIcon, Icon, OpenIcon, SearchIcon } from "./icons.tsx";
export { fileName } from "./evidence.ts";
import { platformCopy } from "./platform.ts";
import type { Item } from "./state.ts";
import { chip, cn, ghostButton } from "./ui.ts";

export function UserMessageBubble({ text, files, status }: { text: string; files: readonly string[]; status?(file: string): string }) {
	return (
		<div className="self-end rounded-[14px] bg-bubble px-3.5 py-2">
			{files.length > 0 && (
				<div className="mb-1.5 flex flex-wrap gap-1.5">
					{files.map((file) => (
						<span className={cn(chip, "min-h-7 !rounded-lg !bg-surface")} key={file} title={file}>
							<DocumentIcon name={file} small />
							<span className="truncate">{fileName(file)}</span>
							{status && <small className="shrink-0 text-muted">{status(file)}</small>}
						</span>
					))}
				</div>
			)}
			<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
		</div>
	);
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
export function Steps({ folded, label, current, children, issues, declined, working, pending }: {
	folded: boolean; label: string; current?: string; children: ReactNode; issues: number; declined: number; working: boolean; pending: boolean;
}) {
	// A click applies to the current phase. A finished reply starts out compact, even after a live preview.
	const [choice, setChoice] = useState<{ folded: boolean; open: boolean }>();
	const open = choice?.folded === folded ? choice.open : !folded;
	const panel = useId();
	return (
		<div className="flex min-w-0 flex-col" data-testid="steps" data-folded={!open}>
			<button
				type="button"
				className={cn(ghostButton, "-ml-2 flex min-h-8 max-w-full items-center gap-2 self-start text-sm", open && "!text-fg")}
				aria-expanded={open}
				aria-controls={panel}
				title={open ? "Hide activity" : "Show activity"}
				data-testid="steps-toggle"
				onClick={() => setChoice({ folded, open: !open })}
			>
				{pending ? <span className="text-warning"><AlertIcon /></span> : working && !folded && !open ? <Spinner /> :
					<span className="text-accent"><ActivityIcon /></span>}
				<span className="truncate" aria-live={working ? "polite" : undefined}>{!open && current ? current : label}</span>
				{declined > 0 && <span className="shrink-0">· {declined} declined</span>}
				{issues > 0 && <span className="inline-flex shrink-0 items-center gap-1 text-warning"><AlertIcon /> {issues} {issues === 1 ? "issue" : "issues"}</span>}
				<DisclosureIcon open={open} />
			</button>
			{/* Animating the row from 1fr to 0fr folds the steps to nothing without measuring them. */}
			<div
				id={panel}
				className={cn(
					"grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
					!open ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
				)}
				inert={!open}
			>
				<div className="min-h-0 min-w-0 overflow-hidden">
					<div className="my-1 flex min-w-0 flex-col divide-y divide-line/70 rounded-xl border border-line/80 bg-surface/60 px-3 py-1 [&>*]:py-1">{children}</div>
				</div>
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

function CompletedToolIcon({ name, path }: { name: string; path: string }) {
	switch (name) {
		case "read": return /^https?:\/\//i.test(path) ? <GlobeIcon /> : <DocumentIcon name={path} small />;
		case "grep": case "find": case "search": return <SearchIcon />;
		case "ls": return <FolderIcon />;
		case "calculate": return <CalculatorIcon />;
		case "write": return <span className="text-accent"><FileTextIcon /></span>;
		case "delete": return <Icon><path d="M2 4h12M6 4V2h4v2M4 4l.7 10h6.6L12 4M7 7v4m2-4v4" /></Icon>;
		default: return <DoneIcon />;
	}
}

/** What to say for each tool while it runs, once it is done, and if it fails. */
const TOOL_VERBS: Record<string, [running: string, done: string, failed: string]> = {
	read: ["Reading", "Read", "Couldn’t read"],
	search: ["Searching the web for", "Searched the web for", "Couldn’t search the web for"],
	write: ["Saving", "Saved", "Couldn’t save"],
	grep: ["Looking for", "Looked for", "Couldn’t look for"],
	find: ["Finding", "Looked for", "Couldn’t find"],
	ls: ["Listing", "Listed", "Couldn’t list"],
	delete: ["Deleting", "Moved to the Trash:", "Didn’t delete"],
	calculate: ["Calculating", "Calculated", "Couldn’t calculate"],
	ask: ["Waiting for your answer", "Asked you", "Couldn’t ask you"],
};

function toolLabel(item: ToolItem, platform: AppPlatform, path: string): { verb: string; subject: string } {
	const trash = platformCopy(platform).trash;
	const verbs =
		item.name === "delete"
			? (["Deleting", `Moved to the ${trash}:`, "Didn’t delete"] as const)
			: (TOOL_VERBS[item.name] ?? [item.name, item.name, `Couldn’t run ${item.name}`]);
	if (item.status === "interrupted") return { verb: `Interrupted · ${item.name} unconfirmed`, subject: path };
	const verb = verbs[item.status === "running" ? 0 : item.status === "done" ? 1 : 2];
	switch (item.name) {
		case "read":
			return /^https?:\/\//i.test(path) ? { verb, subject: `the page at ${host(path)}` } : { verb, subject: path };
		case "search":
			return { verb, subject: `“${String(item.args.query ?? "")}”` };
		case "grep":
			return { verb, subject: `“${String(item.args.pattern ?? "")}”` };
		case "find":
			return { verb, subject: `files matching ${String(item.args.pattern ?? "")}` };
		case "ls":
			return { verb, subject: path ? fileName(path) : "the folder" };
		case "calculate":
			return { verb, subject: `${String(item.args.expression ?? "")}${item.calculation !== undefined ? ` = ${item.calculation}` : ""}` };
		case "ask":
			return { verb, subject: "" };
		default:
			return { verb, subject: path };
	}
}

export function runningLabel(item: ToolItem, platform: AppPlatform, workspace: string) {
	const { verb, subject } = toolLabel(item, platform, destinationLabel(toolPath(item, workspace), workspace));
	return subject ? `${verb} ${subject}` : verb;
}

/** A one-line reason a step failed, in plain words where the cause is known. */
function failureNote(item: ToolItem): string | undefined {
	const note = item.note?.split("\n")[0];
	if (!note) return undefined;
	if (note.includes("outside the folder the user shared")) return "That is outside the folder you shared, so the assistant can’t open it.";
	if (note.includes("No folder is open in this chat")) return "No folder is open in this chat.";
	if (note.includes("Web access is switched off")) return "Web access is off.";
	return note.length > 200 ? `${note.slice(0, 200)}…` : note;
}

function SearchResults({ hits }: { hits: NonNullable<ToolItem["hits"]> }) {
	if (!hits.length) return <p className="text-[0.85rem]">No results found</p>;
	return (
		<details className="group mt-0.5" data-testid="search-results">
			<summary className="flex min-h-7 w-fit cursor-pointer list-none items-center gap-1.5 rounded text-[0.85rem] hover:text-fg">
				<span className="inline-flex group-open:rotate-90"><DisclosureIcon /></span>
				{hits.length} search {hits.length === 1 ? "result" : "results"}
			</summary>
			<ul className="mt-1 divide-y divide-line rounded-xl border border-line bg-surface">
				{hits.map((hit) => (
					<li key={hit.url}>
						<a className="flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 hover:bg-hover"
							href={hit.url} title={hit.url} target="_blank" rel="noopener noreferrer">
							<span className="min-w-0 flex-1">
								<span className="block truncate font-medium text-fg">{hit.title}</span>
								{hit.title !== hit.host && <span className="block truncate text-xs">{hit.host}</span>}
							</span>
							<OpenIcon />
						</a>
					</li>
				))}
			</ul>
		</details>
	);
}

export function ToolRow({
	item,
	workspace = "",
	platform = "mac",
	onOpenFile,
	onShowSource,
	readLabel,
	location,
	pending = false,
}: {
	item: ToolItem;
	workspace?: string;
	platform?: AppPlatform;
	onOpenFile?: (path: string) => void;
	onShowSource?: () => void;
	readLabel?: string;
	location?: string;
	pending?: boolean;
}) {
	const absolute = toolPath(item, workspace);
	const { verb, subject } = toolLabel(item, platform, readLabel ?? destinationLabel(absolute, workspace));
	const saved = item.name === "write" && item.status === "done" && absolute;
	const running = item.status === "running";
	const done = item.status === "done";
	const waiting = running && pending && (item.name === "write" || item.name === "delete");
	const declined = wasDeclined(item);
	return (
		<div className="flex min-h-7 min-w-0 items-start gap-2.5 text-sm text-muted" data-status={item.status} data-testid="tool-step">
			<span className={cn("grid h-7 w-5 shrink-0 place-items-center", !declined && (!done && !running || waiting) && "text-warning")} aria-hidden="true">
				{declined ? "–" : waiting ? <AlertIcon /> : running ? <Spinner /> : done ? <CompletedToolIcon name={item.name} path={absolute} /> : <AlertIcon />}
			</span>
			<div className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
				{waiting ? "Approval needed for" : declined ? "You declined the change to" : verb}
				{subject && <span className={cn("text-fg", item.name === "calculate" && "font-mono tabular-nums")} title={absolute || undefined}> {subject}</span>}
				{location && <span className="text-[0.82rem]"> · {location}</span>}
				{item.status === "error" && !declined && <span className="block text-[0.85rem] text-warning">{failureNote(item)}</span>}
				{item.hits && <SearchResults hits={item.hits} />}
			</div>
			{done && onShowSource && (
				<button type="button" className={cn(ghostButton, "inline-flex shrink-0 items-center gap-1 font-medium !text-accent")} data-testid="step-source"
					aria-haspopup="dialog" aria-label={`View passage in ${subject}${location ? `, ${location}` : ""}`} onClick={onShowSource}>View <DisclosureIcon /></button>
			)}
			{saved && onOpenFile && (
				<button type="button" className={cn(ghostButton, "inline-flex shrink-0 items-center gap-1 font-medium !text-accent")} aria-label={`Open ${subject}`} onClick={() => onOpenFile(absolute)}>
					Open <OpenIcon />
				</button>
			)}
		</div>
	);
}
