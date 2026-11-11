import DOMPurify from "dompurify";
import { marked } from "marked";
import { type ReactNode, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { DialogRequest, DialogResponse, ModelChoice, Status } from "../shared/types.ts";
import type { Item } from "./state.ts";
import { button, card, cn, linkButton, primaryButton } from "./ui.ts";

marked.setOptions({ gfm: true, breaks: true });
// Model output is untrusted: no images (they would load from the network), no forms, no styling.
const SANITIZE = {
	FORBID_TAGS: ["img", "picture", "video", "audio", "iframe", "form", "input", "button", "style", "svg", "math"],
	FORBID_ATTR: ["style", "class", "id"],
};

/**
 * Small models sometimes write a tool call the server cannot parse (an unknown
 * tool, say), and it arrives as text. It means nothing to the reader, so drop it.
 */
export function readableText(text: string): string {
	return text.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, "").trim();
}

export function Markdown({ text }: { text: string }) {
	// While a reply streams in, React may skip renders of text that is already
	// out of date instead of parsing the whole reply again for every word.
	const latest = useDeferredValue(text);
	const html = useMemo(() => DOMPurify.sanitize(marked.parse(readableText(latest), { async: false }), SANITIZE), [latest]);
	// biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized above
	return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * The model's reasoning, kept to one line: a label that expands on click. While
 * the model is still thinking, the line also shows the latest words.
 */
export function Thought({ text, active, ms }: { text: string; active: boolean; ms?: number }) {
	const [open, setOpen] = useState(false);
	const seconds = ms === undefined ? undefined : Math.max(1, Math.round(ms / 1000));
	const label = active ? "Thinking…" : seconds === undefined ? "Thought" : `Thought for ${seconds}s`;
	const latest = text.trimEnd().split("\n").pop() ?? "";
	return (
		<div className="min-w-0 text-[0.87rem] text-muted" data-testid="thought">
			<button
				type="button"
				className="flex max-w-full items-center gap-1.5 rounded hover:text-fg disabled:hover:text-muted"
				aria-expanded={open}
				disabled={!text.trim()}
				onClick={() => setOpen((value) => !value)}
			>
				<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn("shrink-0 transition-transform", open && "rotate-90")}>
					<path d="m6 3 5 5-5 5" />
				</svg>
				<span className="shrink-0">{label}</span>
				{active && !open && <span className="truncate opacity-60">{latest.slice(-120)}</span>}
			</button>
			{open && (
				<div className="mt-1.5 max-h-48 overflow-y-auto border-l-2 border-line pl-3 whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="thought-text">
					{text.trim()}
				</div>
			)}
		</div>
	);
}

/**
 * The thinking and tool steps behind a reply. They show as they happen, then
 * fold smoothly into one line once the closing reply starts, and open again on click.
 */
export function Steps({ folded, label, children }: { folded: boolean; label: string; children: ReactNode }) {
	const [open, setOpen] = useState(false);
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

function formatTime(time: number): string {
	const date = new Date(time);
	const clock = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
	if (date.toDateString() === new Date().toDateString()) return clock;
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" })}, ${clock}`;
}

/** How fast a cut-off title slides along under the pointer, and how long it waits first. */
const SLIDE_SPEED = 60; // pixels a second
const SLIDE_DELAY_MS = 250;

/**
 * For one line of text that is cut off with an ellipsis: `start` slides it
 * left until its end shows, and `stop` puts it back. Put `ref` on the element
 * that carries `truncate`, and call the two from whatever the pointer hovers.
 * Text that already fits stays where it is.
 */
export function useSlidingText<T extends HTMLElement>() {
	const ref = useRef<T>(null);
	const frame = useRef(0);
	useEffect(() => () => cancelAnimationFrame(frame.current), []);

	const start = () => {
		const element = ref.current;
		if (!element) return;
		cancelAnimationFrame(frame.current);
		const began = performance.now();
		let last = began;
		// Kept here because the element rounds what it is given.
		let offset = 0;
		const step = (now: number) => {
			// Measured each time: hovering can reveal a button that narrows the text.
			const hidden = element.scrollWidth - element.clientWidth;
			// It keeps watching at the end of the slide, in case the text narrows after it got there.
			if (now - began >= SLIDE_DELAY_MS && hidden > 0) {
				// The ellipsis would otherwise stay over the text sliding past.
				element.style.textOverflow = "clip";
				offset = Math.min(hidden, offset + ((now - last) * SLIDE_SPEED) / 1000);
				element.scrollLeft = offset;
			}
			last = now;
			frame.current = requestAnimationFrame(step);
		};
		frame.current = requestAnimationFrame(step);
	};
	const stop = () => {
		cancelAnimationFrame(frame.current);
		const element = ref.current;
		if (!element) return;
		element.scrollLeft = 0;
		element.style.textOverflow = "";
	};
	return { ref, start, stop };
}

/** The small line under a message: when it was written, and a button to copy it. */
export function MessageMeta({ time, text, align }: { time?: number; text: string; align: "start" | "end" }) {
	const [copied, setCopied] = useState(false);
	const copy = () => {
		void window.desk.copyText(text).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};
	return (
		<div className={cn("flex items-center gap-1 text-[0.8rem] text-muted", align === "end" && "justify-end")} data-testid="message-meta">
			{time !== undefined && <time dateTime={new Date(time).toISOString()}>{formatTime(time)}</time>}
			<button
				type="button"
				className="grid size-7 place-items-center rounded-md hover:bg-hover hover:text-fg"
				data-testid="copy"
				title={copied ? "Copied" : "Copy"}
				aria-label={copied ? "Copied" : "Copy message"}
				onClick={copy}
			>
				<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
					{copied ? (
						<path d="m3 8.5 3.2 3.2L13 4.8" />
					) : (
						<>
							<rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
							<path d="M10.5 5.5V4.3c0-1-.8-1.800-1.800-1.800H4.300c-1 0-1.800.8-1.800 1.800v4.400c0 1 .8 1.800 1.800 1.800h1.200" />
						</>
					)}
				</svg>
			</button>
		</div>
	);
}

/**
 * The app's mark: a house whose doorway is a text cursor, as on the app icon
 * (build-resources/icon.png). The house takes the colour of the text beside it.
 */
export function Logo({ className }: { className?: string }) {
	return (
		<svg aria-hidden="true" data-testid="logo" viewBox="225 220 800 800" className={cn("inline-block size-[0.95em] align-[-0.12em]", className)} fill="none" stroke="currentColor" strokeWidth="60">
			<path d="M268 578 627 296l355 282" strokeLinecap="round" strokeLinejoin="round" />
			<path d="M323 545v368a40 40 0 0 0 40 40h182M929 545v368a40 40 0 0 1-40 40H707" />
			<rect x="592" y="682" width="68" height="301" fill="#ea7c53" stroke="none" />
		</svg>
	);
}

export function fileName(path: string): string {
	return path.split("/").filter(Boolean).pop() ?? path;
}

export function formatBytes(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function formatRemaining(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return "";
	if (seconds < 90) return "about a minute left";
	if (seconds < 3600) return `about ${Math.round(seconds / 60)} minutes left`;
	return `about ${(seconds / 3600).toFixed(1)} hours left`;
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

const setupTitle = "text-2xl font-semibold tracking-tight text-balance";
const setupLine = "text-fg tabular-nums";
const setupHint = "text-[0.87rem] text-muted";

/** Everything shown before the assistant is ready. */
/** On the download screen: the way back to a model that needs no download, or on to another one. */
function OtherModels({ current }: { current: string }) {
	const [models, setModels] = useState<ModelChoice[]>([]);
	useEffect(() => {
		void window.desk.listModels().then(setModels);
	}, []);
	const others = models.filter((model) => model.id !== current);
	if (others.length === 0) return null;
	return (
		<div className="flex flex-col items-center gap-1">
			{others.map((model) => (
				<button type="button" className={linkButton} key={model.id} data-testid="other-model" onClick={() => void window.desk.setModel(model.id)}>
					Use {model.name} instead{model.installed ? " (already on this Mac)" : ` (${formatBytes(model.downloadBytes)})`}
				</button>
			))}
		</div>
	);
}

export function Setup({ status }: { status: Exclude<Status, { phase: "ready" }> }) {
	let body: ReactNode;
	switch (status.phase) {
		case "checking":
			body = (
				<>
					<Spinner className="size-6 border-[3px]" />
					<p className={setupLine}>Getting ready…</p>
				</>
			);
			break;
		case "needs-model": {
			const short = status.freeDiskBytes !== null && status.freeDiskBytes < status.model.downloadBytes * 1.1;
			body = (
				<>
					<h1 className={setupTitle}>One download and you’re set</h1>
					<p className="text-muted">
						Inhouse runs an AI model on this Mac, so your documents stay with you. It needs to download the model once (
						{formatBytes(status.model.downloadBytes)}).
					</p>
					{short && (
						<p className="text-danger">
							This Mac has {formatBytes(status.freeDiskBytes ?? 0)} of free space, which is not enough. Free up some space
							first.
						</p>
					)}
					<button type="button" className={primaryButton} disabled={short} onClick={() => void window.desk.downloadModel()}>
						Download model
					</button>
					<p className={setupHint}>Wi-Fi recommended. If you quit, the download continues where it stopped.</p>
					<OtherModels current={status.model.id} />
				</>
			);
			break;
		}
		case "downloading": {
			const fraction = status.totalBytes > 0 ? status.receivedBytes / status.totalBytes : 0;
			const remaining = status.bytesPerSecond > 0 ? (status.totalBytes - status.receivedBytes) / status.bytesPerSecond : 0;
			body = (
				<>
					<h1 className={setupTitle}>Downloading {status.model.name}</h1>
					<progress className="h-2 w-full accent-accent" value={fraction} max={1} aria-label="Download progress" />
					<p className={setupLine}>
						{formatBytes(status.receivedBytes)} of {formatBytes(status.totalBytes)}
						{status.bytesPerSecond > 0 && ` · ${formatBytes(status.bytesPerSecond)}/s`}
						{remaining > 0 && ` · ${formatRemaining(remaining)}`}
					</p>
					<button type="button" className={button} onClick={() => void window.desk.cancelDownload()}>
						Pause
					</button>
				</>
			);
			break;
		}
		case "verifying":
			body = (
				<>
					<Spinner className="size-6 border-[3px]" />
					<p className={setupLine}>Checking the download…</p>
				</>
			);
			break;
		case "starting":
			body = (
				<>
					<Spinner className="size-6 border-[3px]" />
					<p className={setupLine}>{status.step === "engine" ? `Loading ${status.model.name}…` : "Starting the assistant…"}</p>
					<p className={setupHint}>This takes a few seconds.</p>
				</>
			);
			break;
		case "error":
			body = (
				<>
					<h1 className={setupTitle}>{status.message}</h1>
					{status.detail && (
						<pre className="max-h-[180px] max-w-full overflow-auto rounded-lg bg-sunken px-3 py-2.5 text-left font-mono text-xs break-words whitespace-pre-wrap text-muted">
							{status.detail}
						</pre>
					)}
					<button type="button" className={primaryButton} onClick={() => void window.desk.retry()}>
						Try again
					</button>
				</>
			);
			break;
	}
	return (
		<div className="grid flex-1 place-items-center p-6" data-phase={status.phase}>
			<div className="flex max-w-[440px] flex-col items-center gap-3.5 text-center">{body}</div>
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
	ask: ["Waiting for your answer", "Asked you", "Couldn’t ask you"],
};

function toolLabel(item: ToolItem): { verb: string; subject: string } {
	const path = typeof item.args.path === "string" ? item.args.path : "";
	const verbs = TOOL_VERBS[item.name] ?? [item.name, item.name, `Couldn’t run ${item.name}`];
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

export function ToolRow({ item, workspace }: { item: ToolItem; workspace: string }) {
	const { verb, subject } = toolLabel(item);
	const path = typeof item.args.path === "string" ? item.args.path : "";
	const saved = item.name === "write" && item.status === "done" && path;
	// As pi reads it: a leading @ is dropped, and ~ (the home folder) is left for the app to expand.
	const typed = path.replace(/^@/, "");
	const absolute = typed.startsWith("/") || typed === "~" || typed.startsWith("~/") ? typed : `${workspace}/${typed}`;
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
			{saved && (
				<button type="button" className={linkButton} onClick={() => void window.desk.openFile(absolute)}>
					Open
				</button>
			)}
		</div>
	);
}

/** A question from the assistant, shown above the message box. */
export function DialogSheet({ dialog, onAnswer }: { dialog: DialogRequest; onAnswer(response: DialogResponse): void }) {
	const [text, setText] = useState("");
	return (
		// A long question scrolls inside the sheet, so the answers below it stay in the window.
		<div className={cn(card, "flex max-h-[60vh] flex-col px-3.5 py-3")} role="dialog" aria-label={dialog.title} data-testid="dialog">
			<div className="mb-2 min-h-0 shrink overflow-y-auto font-semibold" data-testid="dialog-title">
				<Markdown text={dialog.title} />
			</div>
			{dialog.method === "confirm" && (
				<>
					<p className="mb-2.5 text-muted">{dialog.message}</p>
					<div className="flex justify-end gap-2">
						<button type="button" className={button} onClick={() => onAnswer({ confirmed: false })}>
							No
						</button>
						<button type="button" className={primaryButton} data-testid="dialog-primary" onClick={() => onAnswer({ confirmed: true })}>
							Yes
						</button>
					</div>
				</>
			)}
			{dialog.method === "select" && (
				<div className="flex flex-col gap-1.5">
					{dialog.options.map((option) => (
						<button type="button" className={cn(button, "text-left")} data-testid="dialog-option" key={option} onClick={() => onAnswer({ value: option })}>
							{option}
						</button>
					))}
					<button type="button" className={cn(linkButton, "self-end")} onClick={() => onAnswer({ cancelled: true })}>
						Skip
					</button>
				</div>
			)}
			{dialog.method === "input" && (
				<form
					className="flex justify-end gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						onAnswer(text.trim() ? { value: text.trim() } : { cancelled: true });
					}}
				>
					<input
						// biome-ignore lint/a11y/noAutofocus: the question has to be answered before anything else
						autoFocus
						className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-2.5 py-1.5 text-fg outline-none placeholder:text-muted focus:border-muted"
						value={text}
						placeholder={dialog.placeholder}
						onChange={(event) => setText(event.target.value)}
					/>
					<button type="submit" className={primaryButton} data-testid="dialog-primary">
						Send
					</button>
				</form>
			)}
		</div>
	);
}
