import { type KeyboardEvent, type RefObject, useEffect, useState } from "react";
import type { AppPlatform, AttachmentInfo, Settings } from "../shared/types.ts";
import { fileName } from "./chat-elements.tsx";
import { ArrowUpIcon, GlobeIcon, PlusIcon, StopIcon } from "./chrome.tsx";
import { formatBytes } from "./components.tsx";
import type { Draft } from "./drafts.ts";
import { platformCopy } from "./platform.ts";
import { button, card, chip, cn, ghostButton, primaryButton } from "./ui.ts";

function formatSize(bytes?: number): string {
	if (bytes === undefined) return "Unavailable";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`;
	return formatBytes(bytes);
}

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
		<div className="mb-2 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
			{files.map((file) => {
				const detail = info.find((entry) => entry.path === file);
				const name = fileName(file);
				const kind = name.includes(".") ? name.split(".").pop()?.toUpperCase() : "File";
				return (
					<span className={cn(chip, detail && detail.bytes === undefined && "text-danger")} key={file} title={file}>
						<span className="truncate">{name}</span>
						<small className="shrink-0 text-muted">{kind} · {detail ? formatSize(detail.bytes) : "Checking…"}</small>
						<button type="button" className="px-0.5 leading-none text-muted hover:text-fg" aria-label={`Remove ${name}`} onClick={() => remove(file)}>×</button>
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
	const roundButton = "grid size-8 place-items-center !rounded-full !p-0";
	const copy = platformCopy(platform);
	return (
		<div className={cn(card, "px-3.5 pt-3 pb-2.5 focus-within:border-muted")}>
			{draft.files.length > 0 && <Attachments files={draft.files} remove={props.removeFile} />}
			{showFiles && grants.length > 0 && (
				<div className="mb-2 max-h-28 overflow-y-auto rounded-xl bg-sunken p-2 text-sm" data-testid="grants">
					<p className="mb-1 text-muted">Readable in this chat. Select a file to reference it again.</p>
					{grants.map((file) => (
						<button type="button" key={file} className={cn(ghostButton, "block w-full truncate text-left")} title={file}
							onClick={() => { props.addFiles([file]); setShowFiles(false); input.current?.focus(); }}>
							{file}
						</button>
					))}
				</div>
			)}
			<textarea
				ref={input}
				className="block max-h-[200px] w-full resize-none bg-transparent px-0.5 pt-0.5 text-fg outline-none placeholder:text-muted"
				aria-label="Message"
				data-testid="message-input"
				rows={empty ? 2 : 1}
				value={draft.text}
				disabled={disabled}
				placeholder={busyElsewhere ? "Another chat is still working…" : empty ? "Ask anything, or drop a file here" : "Reply…"}
				onChange={(event) => props.setText(event.target.value)}
				onKeyDown={onKeyDown}
			/>
			<div className="mt-2 flex items-center justify-between gap-1">
				<div className="flex min-w-0 items-center gap-1">
					<button type="button" className={cn(ghostButton, roundButton)} aria-label="Attach files" title="Attach files"
						disabled={disabled} onClick={() => void window.desk.pickFiles().then(props.addFiles)}>
						<PlusIcon />
					</button>
					{grants.length > 0 && (
						<button type="button" aria-expanded={showFiles} disabled={disabled} data-testid="grants-button"
							className={cn(ghostButton, "truncate text-sm")} onClick={() => setShowFiles(!showFiles)}>
							{grants.length} {grants.length === 1 ? "file" : "files"}
						</button>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<button type="button" className={cn("flex h-8 items-center gap-1.5 rounded-full px-3 text-[0.87rem] disabled:opacity-40",
						settings.web ? "bg-accent/15 text-accent hover:bg-accent/25" : "text-muted hover:bg-hover hover:text-fg")}
						data-testid="search-toggle" aria-label="Search the web" aria-pressed={settings.web} disabled={disabled}
						title={settings.web ? "Web searches may include details from your files. Click to turn off web access." :
							`Only local tools are enabled on ${copy.device}. Click to allow web searches and opening pages. Queries may include file details.`}
						onClick={() => void window.desk.setWeb(!settings.web)}>
						<GlobeIcon /> {settings.web ? "Web enabled" : "Local only"}
					</button>
					{busy ? (
						<button type="button" className={cn(button, roundButton)} data-testid="stop" aria-label="Stop" title="Stop" onClick={props.stop}>
							<StopIcon />
						</button>
					) : (
						<button type="button" className={cn(primaryButton, roundButton)} data-testid="send" aria-label="Send"
							title={busyElsewhere ? "Another chat is still working" : "Send"} disabled={!draft.text.trim() || disabled || busyElsewhere} onClick={props.send}>
							<ArrowUpIcon />
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
