import DOMPurify from "dompurify";
import { marked } from "marked";
import { type ReactNode, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform, DialogRequest, DialogResponse, ModelChoice, Status } from "../shared/types.ts";
import { Spinner } from "./chat-elements.tsx";
import { platformCopy } from "./platform.ts";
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

export function Markdown({ text, decorate }: { text: string; decorate?(root: HTMLElement): () => void }) {
	const root = useRef<HTMLDivElement>(null);
	// While a reply streams in, React may skip renders of text that is already
	// out of date instead of parsing the whole reply again for every word.
	const latest = useDeferredValue(text);
	const html = useMemo(() => DOMPurify.sanitize(marked.parse(readableText(latest), { async: false }), SANITIZE), [latest]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reapply references when sanitized markup changes
	useLayoutEffect(() => root.current ? decorate?.(root.current) : undefined, [decorate, html]);
	// biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized above
	return <div ref={root} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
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
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(timer.current), []);
	const copy = () => {
		void window.desk.copyText(text).then(() => {
			setCopied(true);
			window.clearTimeout(timer.current);
			timer.current = window.setTimeout(() => setCopied(false), 1500);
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

const setupTitle = "text-2xl font-semibold tracking-tight text-balance";
const setupLine = "text-fg tabular-nums";
const setupHint = "text-[0.87rem] text-muted";

/** Everything shown before the assistant is ready. */
/** On the download screen: the way back to a model that needs no download, or on to another one. */
function OtherModels({ current, platform }: { current: string; platform: AppPlatform }) {
	const [models, setModels] = useState<ModelChoice[]>([]);
	useEffect(() => {
		void window.desk.listModels().then(setModels);
	}, []);
	const others = models.filter((model) => model.id !== current);
	if (others.length === 0) return null;
	const copy = platformCopy(platform);
	return (
		<div className="flex flex-col items-center gap-1">
			{others.map((model) => (
				<button type="button" className={linkButton} key={model.id} data-testid="other-model" onClick={() => void window.desk.setModel(model.id)}>
					Use {model.name} · {model.minRamGb} GB RAM{model.installed ? ` (already on ${copy.device})` : ` (${formatBytes(model.downloadBytes)})`}
				</button>
			))}
		</div>
	);
}

export function Setup({ status, platform = "mac", current, onModels }: { status: Exclude<Status, { phase: "ready" }>; platform?: AppPlatform; current: string; onModels(): void }) {
	const copy = platformCopy(platform);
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
			const short = status.freeDiskBytes !== null && status.freeDiskBytes < status.remainingBytes * 1.1;
			body = (
				<>
					<h1 className={setupTitle}>One download and you’re set</h1>
					<p className="text-muted">
						Inhouse runs {status.model.name} on {copy.device}. Download it once from Hugging Face (
						{formatBytes(status.model.downloadBytes)}).
					</p>
					{short && (
						<p className="text-danger">
							{copy.device[0]?.toUpperCase()}{copy.device.slice(1)} has {formatBytes(status.freeDiskBytes ?? 0)} of free space, which is not enough. Free up some space
							first.
						</p>
					)}
					<button type="button" className={primaryButton} disabled={short} onClick={() => void window.desk.downloadModel()}>
						Download model
					</button>
					<p className={setupHint}>Wi-Fi recommended. If you quit, the download continues where it stopped.</p>
					<div className="flex flex-wrap justify-center gap-2 text-sm">
						<button type="button" className={button} data-testid="refresh-disk" onClick={() => void window.desk.retry()}>Recheck disk</button>
						<button type="button" className={button} onClick={onModels}>Manage models</button>
					</div>
					<OtherModels current={status.model.id} platform={platform} />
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
					<button type="button" className={button} data-testid="model-recovery" onClick={onModels}>Check or repair models</button>
					<OtherModels current={current} platform={platform} />
				</>
			);
			break;
	}
	return (
		<div className="grid min-h-0 flex-1 place-items-center overflow-auto p-6" data-phase={status.phase}>
			<div className="flex max-w-[440px] flex-col items-center gap-3.5 text-center">{body}</div>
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
