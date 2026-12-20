import { useState } from "react";
import { OPENABLE } from "../shared/file-types.ts";
import type { AppPlatform } from "../shared/types.ts";
import { formatBytes } from "./components.tsx";
import { destinationLabel, fileName, type savedFiles } from "./evidence.ts";
import { AlertIcon, DocumentIcon, DoneIcon, FolderIcon, OpenIcon } from "./icons.tsx";
import { platformCopy } from "./platform.ts";
import type { ToolItem } from "./state.ts";
import { button, cn, ghostButton } from "./ui.ts";

/** Only offer an app launch for recognized document types. The main process rechecks the actual target. */
export function canLaunch(path: string): boolean {
	const name = fileName(path);
	const dot = name.lastIndexOf(".");
	return dot > 0 && OPENABLE.has(name.slice(dot).toLowerCase());
}

function Destination({ path, label }: { path: string; label: string }) {
	const start = Math.max(label.lastIndexOf("/"), label.lastIndexOf("\\")) + 1;
	return (
		<p className="text-[0.95rem] font-semibold leading-snug [overflow-wrap:anywhere]" title={path}>
			{start > 0 && <span className="font-normal text-muted">{label.slice(0, start)}</span>}{label.slice(start)}
		</p>
	);
}

export function FileActions({ path, name, platform, original = false }: { path: string; name: string; platform: AppPlatform; original?: boolean }) {
	const [error, setError] = useState(false);
	const open = (reveal: boolean) => {
		setError(false);
		void window.desk.openFile(path, reveal).catch(() => setError(true));
	};
	const reveal = `Show in ${platformCopy(platform).fileManager}`;
	const launch = canLaunch(path);
	const label = original ? "Open original" : "Open";
	return (
		<div className={cn("flex min-w-0 flex-wrap items-center gap-1.5 text-sm",
			!original && "col-start-2 @min-[332px]/file:col-start-3 @min-[332px]/file:justify-end",
			error && !original && "!col-start-2 col-end-[-1] !justify-start")}>
			{launch && (
				<button type="button" className={cn(button, "inline-flex min-h-8 items-center gap-1.5 font-medium shadow-xs", !original && "@max-[440px]/file:!px-2 @max-[440px]/file:[&_svg]:hidden")} data-testid="open-file"
					aria-label={`${label} · ${name}`} onClick={() => open(false)}>
					{label} <OpenIcon />
				</button>
			)}
			<button type="button" className={cn(ghostButton, "inline-flex min-h-8 items-center gap-1.5", !original && "@max-[440px]/file:!px-1.5")} data-testid="reveal-file"
				aria-label={`${reveal} · ${name}`} title={reveal} onClick={() => open(true)}>
				<FolderIcon />
				<span className={original ? undefined : launch ? "@min-[332px]/file:@max-[560px]/file:hidden" : "@min-[332px]/file:@max-[440px]/file:hidden"}>{reveal}</span>
			</button>
			{error && (
				<span role="alert" className="flex w-full items-start gap-2 py-1 text-danger">
					<AlertIcon /> This file may have moved or is no longer available to this chat.
				</span>
			)}
		</div>
	);
}

/** Output cards are built from completed writes, never the assistant's description of its work. */
export function GeneratedFiles({ files, workspace, platform, later }: {
	files: ReturnType<typeof savedFiles>;
	workspace: string;
	platform: AppPlatform;
	later: ReadonlyMap<ToolItem, ToolItem>;
}) {
	if (!files.length) return null;
	return (
		<section className="@container/file mt-1.5 divide-y divide-line rounded-xl border border-line bg-surface shadow-xs" data-testid="generated-files" aria-label="Saved files">
			{files.map(({ path, item }) => {
				const label = destinationLabel(path, workspace);
				const next = later.get(item);
				return (
					<div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 gap-y-2 p-3 @min-[332px]/file:grid-cols-[auto_minmax(0,1fr)_auto] @min-[332px]/file:items-center @min-[440px]/file:gap-x-3.5 @min-[440px]/file:p-3.5" key={path}>
						<span className={cn("inline-flex", next && "opacity-70")}><DocumentIcon name={path} /></span>
						<div className="min-w-0">
							<Destination path={path} label={label} />
							<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.83rem] leading-snug text-muted">
								<span className="inline-flex items-center gap-1" title={item.verification}>
									{!next && <span className="text-accent"><DoneIcon /></span>}
									{next ? "Saved earlier" : item.verified ? "Saved and checked" : "Saved"}
								</span>
								{item.bytes !== undefined && <span className="whitespace-nowrap tabular-nums">· {formatBytes(item.bytes)}</span>}
								{!next && item.verified && /\.xlsx$/i.test(path) && <span className="basis-full">Formulas calculate on opening</span>}
							</div>
						</div>
						{next ? (
							<span className="col-start-2 justify-self-start rounded-md bg-sunken px-2 py-1 text-[0.83rem] text-muted @min-[440px]/file:col-start-3" data-testid="later-change">
								{next.status === "interrupted" ? "Later change interrupted" :
									next.name === "delete" ? `Later moved to ${platformCopy(platform).trash}` : "Replaced later in this chat"}
							</span>
						) : <FileActions path={path} name={label} platform={platform} />}
					</div>
				);
			})}
		</section>
	);
}
