import { type KeyboardEvent, type RefObject, useEffect, useState } from "react";
import type { AppPlatform, AttachmentInfo, Settings } from "../shared/types.ts";
import { fileName } from "./chat-elements.tsx";
import { ArrowUpIcon, ChevronIcon, GlobeIcon, PlusIcon, StopIcon } from "./chrome.tsx";
import { formatBytes } from "./components.tsx";
import { CloseIcon, DocumentIcon, FileTextIcon, LockIcon } from "./icons.tsx";
import type { Draft } from "./drafts.ts";
import { platformCopy } from "./platform.ts";
import { button, card, chip, cn, ghostButton } from "./ui.ts";

export function Attachments({ files, remove }: { files: string[]; remove(path: string): void }) {
	const [info, setInfo] = useState<AttachmentInfo[]>([]);
	useEffect(() => {
		let active = true;
		void window.desk.fileInfo(files).then((values) => {
			if (active) setInfo(values);
		}).catch(() => { if (active) setInfo(files.map((path) => ({ path }))); });
		return () => { active = false; };
	}, [files]);
	return (
		<div className="mb-2 flex flex-wrap gap-1.5">
			{files.map((file) => {
				const detail = info.find((entry) => entry.path === file);
				const name = fileName(file);
				return (
					<span className={cn(chip, "min-h-8 !rounded-lg !pr-1", detail && detail.bytes === undefined && "text-danger")} key={file} title={file}>
						<DocumentIcon name={name} small />
						<span className="truncate">{name}</span>
						<small className="shrink-0 text-xs text-muted">{!detail ? "Checking…" : detail.bytes === undefined ? "Unavailable" : formatBytes(detail.bytes)}</small>
						<button type="button" className="grid size-6 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg" aria-label={`Remove ${name}`} onClick={() => remove(file)}><CloseIcon /></button>
					</span>
				);
			})}
		</div>
	);
}

export function Composer(props: {
	input: RefObject<HTMLTextAreaElement | null>;
	draft: Draft;
	grants: string[];
	platform: AppPlatform;
	settings: Settings;
	empty: boolean;
	busy: boolean;
	question: boolean;
	busyElsewhere: boolean;
	disabled: boolean;
	setText(text: string): void;
	addFiles(files: string[]): void;
	removeFile(path: string): void;
	send(): void;
	stop(): void;
}) {
	const { input, draft, grants, settings, platform, busy, busyElsewhere, disabled, empty } = props;
	const [showFiles, setShowFiles] = useState(false);
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			if (!busy && !busyElsewhere && !disabled) props.send();
		}
	};
	const roundButton = "grid size-9 shrink-0 place-items-center !rounded-full !p-0";
	const copy = platformCopy(platform);
	return (
		<div data-testid="composer" className={cn(card, "@container/compose !rounded-[19px] px-3 pt-3.5 pb-3 focus-within:border-accent/55 focus-within:ring-2 focus-within:ring-accent/[0.07]")}>
			<div className={cn("overflow-y-auto", props.question ? "max-h-[9vh]" : "max-h-[21vh]")}>
				{showFiles && grants.length > 0 && (
					<div className="mb-2 rounded-xl bg-sunken px-2.5 py-2 text-sm" data-testid="grants">
						<p className="mb-1 text-muted">Readable in this chat. Select a file to reference it again.</p>
						{grants.map((file) => (
							<button type="button" key={file} className={cn(ghostButton, "block w-full truncate text-left")} title={file}
								onClick={() => { props.addFiles([file]); setShowFiles(false); input.current?.focus(); }}>
								<span className="inline-flex max-w-full items-center gap-2 align-middle"><DocumentIcon name={file} small /><span className="truncate">{file}</span></span>
							</button>
						))}
					</div>
				)}
				{draft.files.length > 0 && <Attachments files={draft.files} remove={props.removeFile} />}
			</div>
			<textarea
				ref={input}
				className={cn("block w-full resize-none field-sizing-content bg-transparent px-1.5 pt-0.5 text-[1.02rem] text-fg outline-none placeholder:text-muted",
					empty ? "min-h-[3.3rem]" : "min-h-[1.7rem]", props.question ? "max-h-[10vh]" : "max-h-[min(200px,28vh)]")}
				aria-label="Message"
				data-testid="message-input"
				rows={empty ? 2 : 1}
				value={draft.text}
				disabled={disabled}
				placeholder={busyElsewhere ? "Another chat is still working…" : empty ? "Ask anything, or drop a file here" : "Reply…"}
				onChange={(event) => props.setText(event.target.value)}
				onKeyDown={onKeyDown}
			/>
			<div className="mt-2.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<button type="button" className={cn(ghostButton, roundButton, "border border-line !text-fg")} aria-label="Attach files" title="Attach files"
						disabled={disabled} onClick={() => void window.desk.pickFiles().then(props.addFiles)}>
						<PlusIcon />
					</button>
					{grants.length > 0 && (
						<button type="button" aria-expanded={showFiles} disabled={disabled} data-testid="grants-button"
							title="Files shared in this chat"
							className={cn(ghostButton, "inline-flex min-w-0 items-center gap-1.5 text-sm", showFiles && "bg-hover !text-fg")} onClick={() => setShowFiles(!showFiles)}>
							<span className="hidden @min-[360px]/compose:inline"><FileTextIcon /></span>
							<span className="truncate">{grants.length} {grants.length === 1 ? "file" : "files"}</span><ChevronIcon />
						</button>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<button type="button" className={cn("flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[0.84rem] font-medium disabled:opacity-40 [&_svg]:size-[15px]",
						settings.web ? "bg-accent/15 text-accent hover:bg-accent/25" : "text-muted hover:bg-hover hover:text-fg")}
						data-testid="search-toggle" aria-label="Search the web" aria-pressed={settings.web} disabled={disabled}
						title={settings.web ? "Web searches may include details from your files. Click to turn off web access." :
							`Only local tools are enabled on ${copy.device}. Click to allow web searches and opening pages. Queries may include file details.`}
						onClick={() => void window.desk.setWeb(!settings.web)}>
						{settings.web ? <GlobeIcon /> : <LockIcon />} {settings.web ? "Web enabled" : "Local only"}
					</button>
					{busy ? (
						<button type="button" className={cn(button, roundButton)} data-testid="stop" aria-label="Stop" title="Stop" onClick={props.stop}>
							<StopIcon />
						</button>
					) : (
						<button type="button" className={cn(roundButton, "bg-accent text-bg enabled:hover:bg-accent/85 disabled:bg-hover disabled:text-muted [&_svg]:size-[18px]")} data-testid="send" aria-label="Send"
							title={busyElsewhere ? "Another chat is still working" : "Send"} disabled={!draft.text.trim() || disabled || busyElsewhere} onClick={props.send}>
							<ArrowUpIcon />
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
