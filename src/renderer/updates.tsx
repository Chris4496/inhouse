import { useState } from "react";
import type { UpdateState } from "../shared/types.ts";
import { Modal } from "./modal.tsx";
import { button, cn, primaryButton } from "./ui.ts";

export function UpdatePanel({ state, automatic, busy, close }: {
	state: UpdateState;
	automatic: boolean;
	busy: boolean;
	close(): void;
}) {
	const [failed, setFailed] = useState(false);
	const run = (action: () => Promise<void>) => {
		setFailed(false);
		void action().catch(() => setFailed(true));
	};
	const status = {
		unavailable: "Updates are available in signed releases of Inhouse.",
		idle: "Check for a new version when you want to.",
		checking: "Checking for a new version…",
		current: "You have the latest version.",
		available: `Version ${state.next} is available.`,
		downloading: `Downloading version ${state.next}… ${state.percent ?? 0}%`,
		ready: `Version ${state.next} is ready. Restart to install it.`,
		error: "Could not check or download the update. Check your connection and try again.",
	};
	return (
		<Modal titleId="updates-title" testId="updates-panel" className="max-w-[480px]" onDismiss={close}>
			<h2 className="text-xl font-semibold" id="updates-title">App updates</h2>
			<p className="mt-1 text-sm text-muted">Inhouse {state.version}</p>
			<p className="my-4" role="status">{status[state.phase]}</p>
			{state.phase !== "unavailable" && <>
				<label className="flex items-start gap-2 text-sm">
					<input type="checkbox" className="mt-1 accent-accent" checked={automatic} data-testid="auto-updates"
						onChange={(event) => run(() => window.desk.setAutoUpdates(event.target.checked))} />
					Check and download automatically on startup
				</label>
				<p className="mt-2 text-sm text-muted">
					Checks and downloads contact GitHub independently of web search. Your chats and documents stay on this device. You choose when to restart.
				</p>
				{state.phase === "ready" && busy && <p className="mt-2 text-sm text-muted">Wait for the current reply or model operation to finish first.</p>}
			</>}
			{failed && <p role="alert" className="mt-2 text-sm text-danger">The update could not continue. Finish any active tasks and try again.</p>}
			<div className="mt-5 flex flex-wrap items-center justify-end gap-2">
				<button type="button" className={button} onClick={close}>Done</button>
				{["idle", "current", "error"].includes(state.phase) && <button type="button" className={primaryButton} data-testid="check-updates"
					onClick={() => run(() => window.desk.checkUpdates())}>Check now</button>}
				{state.phase === "available" && <button type="button" className={primaryButton} data-testid="download-update"
					onClick={() => run(() => window.desk.downloadUpdate())}>Download update</button>}
				{state.phase === "ready" && <button type="button" className={cn(primaryButton, "disabled:cursor-not-allowed")} disabled={busy} data-testid="install-update"
					onClick={() => run(() => window.desk.installUpdate())}>Restart and install</button>}
			</div>
		</Modal>
	);
}
