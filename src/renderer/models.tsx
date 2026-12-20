import { useCallback, useEffect, useState } from "react";
import type { ModelAction, ModelChoice, ModelStorage, ModelTask } from "../shared/types.ts";
import { formatBytes } from "./components.tsx";
import { AlertIcon, DownloadIcon, ModelIcon } from "./icons.tsx";
import { Modal } from "./modal.tsx";
import { button, cn, ghostButton, primaryButton } from "./ui.ts";

export function modelSpecs(model: ModelChoice) {
	return [
		`${model.minRamGb} GB RAM`, model.vision ? "Vision" : "Text + OCR",
		model.tokensPerSecond ? `~${Math.round(model.tokensPerSecond)} tokens/s` : model.trait === "Fast" ? "Quick replies" : "More reasoning",
	].join(" · ");
}

export function Models(props: {
	current: string;
	ready: boolean;
	busy: boolean;
	close(): void;
	choose(id: string): Promise<void>;
}) {
	const [storage, setStorage] = useState<ModelStorage>();
	const [task, setTask] = useState<ModelTask>();
	const [working, setWorking] = useState(false);
	const [report, setReport] = useState<{ error?: boolean; text: string }>();
	const refresh = useCallback(async () => {
		try {
			setStorage(await window.desk.modelStorage());
		} catch {
			setReport({ error: true, text: "The model folder could not be read. Check disk access and try again." });
		}
	}, []);
	useEffect(() => {
		void refresh();
		return window.desk.onModelTask(setTask);
	}, [refresh]);
	const perform = async (model: ModelChoice, action: ModelAction) => {
		if (working) return;
		setReport(undefined);
		setWorking(true);
		try {
			const result = await window.desk.manageModel(model.id, action);
			setReport({ text: `${model.name} · ${result}` });
		} catch (error) {
			setReport({ error: true, text: error instanceof Error ? error.message : "Model operation failed." });
		} finally {
			setTask(undefined);
			await refresh();
			setWorking(false);
		}
	};
	const close = () => { if (!working) props.close(); };
	return (
		<Modal titleId="models-title" testId="models" className="max-w-[700px] !p-0" onDismiss={close}>
			<div className="flex max-h-[86vh] flex-col">
				<header className="shrink-0 border-b border-line px-5 py-4">
					<div className="flex items-center gap-2.5">
						<span className="text-accent [&_svg]:size-5"><ModelIcon /></span>
						<h2 id="models-title" className="flex-1 text-xl font-semibold tracking-tight">Models</h2>
						<button type="button" disabled={working} className={cn(button, "text-sm")} onClick={close}>Done</button>
					</div>
					{storage && (
						<div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-sm">
							<p className="text-muted tabular-nums">
								{formatBytes(storage.localBytes)} in Inhouse · {storage.freeDiskBytes === null ? "Free space unknown" : `${formatBytes(storage.freeDiskBytes)} free`} · {storage.memoryGiB} GB RAM
							</p>
							<button type="button" className={cn(ghostButton, "-mr-2")} disabled={working} onClick={() => void refresh()}>Recheck disk</button>
						</div>
					)}
					{task && <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
						<span role="status">{task.phase === "verifying" ? "Checking" : "Downloading"} {task.model.name}…</span>
						{task.phase === "downloading" && (
							<progress className="min-w-24 flex-1" aria-label="Model download" value={task.receivedBytes} max={task.totalBytes} />
						)}
						<button type="button" className={button} onClick={() => void window.desk.cancelDownload()}>{task.phase === "verifying" ? "Cancel" : "Pause"}</button>
					</div>}
					{report && <p className={cn("mt-2 flex max-h-[16vh] items-start gap-2 overflow-y-auto rounded-lg p-2 text-sm [overflow-wrap:anywhere]",
						report.error ? "bg-danger/10 text-danger" : "bg-sunken")} role="status">
						{report.error && <AlertIcon />}{report.text}
					</p>}
					{props.busy && <p className="mt-2 text-sm text-muted">Wait for the current reply to finish before switching or repairing models.</p>}
				</header>
				<div className="min-h-0 overflow-y-auto bg-bg px-5 py-4">
					<ul className="flex flex-col gap-2.5">
						{storage?.models.map((model) => {
							const selected = model.id === props.current;
							const active = selected && props.ready;
							const short = storage.freeDiskBytes !== null && model.remainingBytes > storage.freeDiskBytes;
							const status = model.damaged ? "Needs repair" : model.installed ? model.sharedBytes ? "Shared cache" : "Installed" :
								model.localBytes ? "Partly downloaded" : "Available";
							return (
								<li className={cn("rounded-xl border bg-surface px-4 py-3.5", selected ? "border-accent/50" : "border-line")} key={model.id} data-testid="model-library-item">
									<div className="mb-1 flex flex-wrap items-baseline gap-x-2">
										<h3 className="font-semibold">{model.name}</h3>
										{selected && <span className="rounded-md bg-accent/10 px-1.5 py-0.5 text-xs font-semibold text-accent">{active ? "In use" : "Selected"}</span>}
									</div>
									<p className="text-sm text-muted">{modelSpecs(model)} · {model.contextWindow.toLocaleString()} context tokens</p>
									<p className={cn("mt-0.5 text-sm", model.damaged ? "text-danger" : "text-muted")}>
										{status} · {formatBytes(model.downloadBytes)}
										{model.localBytes > 0 && model.localBytes !== model.downloadBytes && ` · ${formatBytes(model.localBytes)} local`}
										{Boolean(model.sharedBytes) && " · Shared copies are managed outside Inhouse"}
										{short && " · More free space needed"}
									</p>
									<div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
										{!selected && model.installed && <button type="button" className={button} disabled={working || props.busy}
											onClick={() => { close(); void props.choose(model.id); }}>Use model</button>}
										{!model.installed && !model.damaged && !active && <button type="button" className={cn(primaryButton, "inline-flex items-center gap-1.5")} disabled={working || short}
											onClick={() => void perform(model, "download")}><DownloadIcon />{model.localBytes ? "Resume" : "Download"} · {formatBytes(model.remainingBytes)}</button>}
										{model.installed && <button type="button" className={button} disabled={working} onClick={() => void perform(model, "verify")}>Verify</button>}
										{(model.installed || model.damaged || (selected && !props.ready)) &&
											<button type="button" className={button} disabled={working || props.busy}
												onClick={() => void perform(model, "repair")}>{active ? "Repair and restart" : "Repair"}</button>}
										{model.localBytes > 0 && <button type="button" className={cn(ghostButton, "ml-auto enabled:!text-danger")} disabled={working || active}
											title={active ? "Switch to another model before removing this one" : "Remove local files"}
											onClick={() => void perform(model, "remove")}>Remove</button>}
									</div>
								</li>
							);
						})}
					</ul>
					<p className="mt-4 text-[0.84rem] text-muted">
						Downloads come from Hugging Face. Repair checks each file and replaces missing or damaged ones.
						Speed estimates are based on longer replies on this computer.
					</p>
				</div>
			</div>
		</Modal>
	);
}
