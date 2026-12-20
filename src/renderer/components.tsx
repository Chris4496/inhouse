import DOMPurify from "dompurify";
import { marked } from "marked";
import { type ReactNode, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppPlatform, DialogRequest, DialogResponse, ModelChoice, Status } from "../shared/types.ts";
import { Spinner } from "./chat-elements.tsx";
import { platformCopy } from "./platform.ts";
import { AlertIcon, CopyIcon, DisclosureIcon, DoneIcon, DownloadIcon, ModelIcon } from "./icons.tsx";
import { readableText } from "./state.ts";
import { button, card, cn, dangerButton, ghostButton, linkButton, messageAction, primaryButton } from "./ui.ts";

marked.setOptions({ gfm: true, breaks: true });
// Model output is untrusted: no images (they would load from the network), no forms, no styling.
const SANITIZE = {
	FORBID_TAGS: ["img", "picture", "video", "audio", "iframe", "form", "input", "button", "style", "svg", "math"],
	FORBID_ATTR: ["style", "class", "id"],
};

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
		if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		cancelAnimationFrame(frame.current);
		const began = performance.now();
		let last = began;
		// Kept here because the element rounds what it is given.
		let offset = 0;
		const step = (now: number) => {
			// Measured each time: hovering can reveal a button that narrows the text.
			const hidden = element.scrollWidth - element.clientWidth;
			// Stop measuring once the entire label is visible.
			if (offset >= hidden) return;
			if (now - began >= SLIDE_DELAY_MS) {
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

export function CopyButton({ text, label, testId = "copy" }: { text: string | (() => string); label: string; testId?: string }) {
	const [feedback, setFeedback] = useState<"Copied" | "Copy failed">();
	useEffect(() => {
		if (!feedback) return;
		const timer = window.setTimeout(() => setFeedback(undefined), 1500);
		return () => window.clearTimeout(timer);
	}, [feedback]);
	const copy = async () => {
		try {
			await window.desk.copyText(typeof text === "string" ? text : text());
			setFeedback("Copied");
		} catch {
			setFeedback("Copy failed");
		}
	};
	return (
		<button type="button" className={cn(messageAction, "shrink-0", feedback === "Copied" && "!text-accent", feedback === "Copy failed" && "!text-danger")}
			data-testid={testId} title={feedback ?? label} aria-label={feedback ?? label} onClick={() => void copy()}>
			{feedback === "Copied" ? <DoneIcon /> : feedback === "Copy failed" ? <AlertIcon /> : <CopyIcon />}
			<span className="sr-only" role="status">{feedback}</span>
		</button>
	);
}

/** The small line under a message: when it was written, and a button to copy it. */
export function MessageMeta({ time, text, align }: { time?: number; text: string; align: "start" | "end" }) {
	return (
		<div className={cn("flex items-center gap-1 text-[0.8rem] text-muted", align === "end" && "justify-end")} data-testid="message-meta">
			{time !== undefined && <time dateTime={new Date(time).toISOString()}>{formatTime(time)}</time>}
			<CopyButton text={text} label="Copy message" />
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
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`;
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
		<div className="w-full text-left text-sm">
			<h2 className="mb-1.5 px-2 text-[0.8rem] font-semibold text-muted">Other models</h2>
			{others.map((model) => (
				<button type="button" className={cn(ghostButton, "flex w-full items-center gap-3 !py-2 text-left")} key={model.id} data-testid="other-model" onClick={() => void window.desk.setModel(model.id)}>
					<ModelIcon />
					<span className="min-w-0 flex-1">
						<span className="block font-medium text-fg">{model.name}</span>
						<span className="block text-xs">{model.minRamGb} GB RAM · {model.installed ? `On ${copy.device}` : `${formatBytes(model.remainingBytes)} to download`}</span>
					</span>
					<DisclosureIcon />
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
			const partial = status.remainingBytes < status.model.downloadBytes;
			body = (
				<>
					<h1 className="font-serif text-[2rem] leading-tight tracking-tight"><Logo className="mr-[0.35em]" />Set up Inhouse</h1>
					<p className="max-w-96 text-[0.95rem] text-balance text-muted">Download a model from Hugging Face to run the assistant on {copy.device}.</p>
					<div className={cn(card, "mt-2 w-full p-4 text-left")}>
						<div className="flex items-start gap-3">
							<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent/10 text-accent [&_svg]:size-5"><ModelIcon /></span>
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap items-baseline justify-between gap-x-2">
									<h2 className="font-semibold">{status.model.name}</h2>
									<span className="text-sm font-medium text-muted tabular-nums">{formatBytes(status.remainingBytes)}{partial && " left"}</span>
								</div>
								<p className="text-sm text-muted">{status.model.description}</p>
							</div>
						</div>
						{short && <p className="mt-3 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning" role="alert">
							Only {formatBytes(status.freeDiskBytes ?? 0)} free. Clear some space or choose a smaller model.
						</p>}
						<button type="button" className={cn(primaryButton, "mt-4 inline-flex min-h-10 w-full items-center justify-center gap-2 !border-accent !bg-accent !text-bg")}
							disabled={short} data-testid="download-model" onClick={() => void window.desk.downloadModel()}>
							<DownloadIcon />{partial ? "Resume download" : "Download model"}
						</button>
						<div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 text-sm text-muted">
							<button type="button" className={cn(ghostButton, "-ml-2")} data-testid="refresh-disk" onClick={() => void window.desk.retry()}>Recheck disk</button>
							<button type="button" className={cn(ghostButton, "-mr-2")} onClick={onModels}>Manage models</button>
						</div>
					</div>
					<p className={setupHint}>You can pause the download and resume it later.</p>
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
					<h1 className="font-serif text-[2rem] leading-tight tracking-tight"><Logo className="mr-[0.35em]" />Setting up Inhouse</h1>
					<div className={cn(card, "mt-2 w-full p-5 text-left tabular-nums")}>
						<div className="flex items-start justify-between gap-3 font-semibold">
							<h2>Downloading {status.model.name}</h2>
							<span className="text-accent">{Math.floor(fraction * 100)}%</span>
						</div>
						<progress className="my-3 block h-2 w-full" value={fraction} max={1} aria-label="Download progress" />
						<div className="flex items-center justify-between gap-2 text-sm">
							<div className="text-muted">
								<p>{formatBytes(status.receivedBytes)} of {formatBytes(status.totalBytes)}{status.bytesPerSecond > 0 && ` · ${formatBytes(status.bytesPerSecond)}/s`}</p>
								{remaining > 0 && <p>{formatRemaining(remaining)}</p>}
							</div>
							<button type="button" className={button} onClick={() => void window.desk.cancelDownload()}>Pause</button>
						</div>
					</div>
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
			<div className="flex w-full min-w-0 max-w-[440px] flex-col items-center gap-3.5 text-center [overflow-wrap:anywhere]">{body}</div>
		</div>
	);
}

/** A question from the assistant, shown above the message box. */
export function DialogSheet({ dialog, onAnswer }: { dialog: DialogRequest; onAnswer(response: DialogResponse): void }) {
	const [text, setText] = useState("");
	if (dialog.method === "confirm") {
		const replace = dialog.title.startsWith("Replace ");
		const trash = /^Move .+ to the (Trash|Recycle Bin)\?$/s.exec(dialog.title)?.[1];
		const accept = replace ? "Replace file" : trash ? `Move to ${trash}` : "Confirm";
		return (
			<div className={cn(card, "flex max-h-[43vh] flex-col gap-3 !border-warning/35 p-3.5")} role="dialog" aria-labelledby="confirm-title" aria-describedby="confirm-detail" data-testid="dialog">
				<div className="flex min-h-0 gap-2.5 overflow-y-auto [--scroll-thumb:var(--border)]" data-testid="confirm-body">
					<span className="grid size-7 shrink-0 place-items-center rounded-full bg-warning/10 text-warning"><AlertIcon /></span>
					<div className="min-w-0 [overflow-wrap:anywhere]">
						{/* Confirmation titles contain filenames. Markdown punctuation in a name must stay literal. */}
						<h2 className="pt-0.5 font-semibold leading-snug whitespace-pre-wrap" id="confirm-title" data-testid="dialog-title">{dialog.title}</h2>
						<p className="mt-1.5 whitespace-pre-wrap text-sm text-muted" id="confirm-detail">{dialog.message}</p>
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap justify-end gap-2 text-sm">
					<button type="button" className={button} data-testid="dialog-cancel" onClick={() => onAnswer({ confirmed: false })}>
						{replace ? "Keep original" : "Cancel"}
					</button>
					<button type="button" className={replace || trash ? dangerButton : primaryButton} data-testid="dialog-primary" onClick={() => onAnswer({ confirmed: true })}>
						{accept}
					</button>
				</div>
			</div>
		);
	}
	return (
		// A long question scrolls inside the sheet, so the answers below it stay in the window.
		<div className={cn(card, "flex max-h-[45vh] flex-col px-3.5 py-3")} role="dialog" aria-label={dialog.title} data-testid="dialog">
			<div className="mb-2 min-h-0 shrink overflow-y-auto font-semibold" data-testid="dialog-title">
				<Markdown text={dialog.title} />
			</div>
			{dialog.method === "select" && (
				<div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto [overflow-wrap:anywhere]">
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
						aria-label={dialog.title}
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
