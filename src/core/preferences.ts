import { readFileSync } from "node:fs";
import type { Settings } from "../shared/types.ts";
import { writeFileAtomic } from "./files.ts";

/** Older releases persisted a full-access toggle without asking whether to remember it. */
export function loadPreferences(file: string, defaults: Settings, isDirectory: (path: string) => boolean): Settings {
	try {
		const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<Settings>;
		const fullAccess = saved.fullAccess === true && saved.rememberFullAccess === true;
		return {
			workspace: saved.workspace === null ? null : typeof saved.workspace === "string" && isDirectory(saved.workspace) ? saved.workspace : defaults.workspace,
			theme: saved.theme === "light" || saved.theme === "dark" ? saved.theme : "system",
			model: typeof saved.model === "string" ? saved.model : defaults.model,
			web: saved.web === true,
			autoUpdates: saved.autoUpdates === true,
			fullAccess,
			rememberFullAccess: fullAccess,
		};
	} catch {
		return defaults;
	}
}

export function savePreferences(file: string, settings: Settings): void {
	const saved = { ...settings, fullAccess: settings.fullAccess && settings.rememberFullAccess };
	writeFileAtomic(file, JSON.stringify(saved, undefined, "\t"), { mode: 0o600 });
}
