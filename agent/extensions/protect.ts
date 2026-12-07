/**
 * What the assistant may not open or change, as phrases for a refusal. Shared
 * by the guard, which checks the path a tool is given, and by grep, which also
 * has to leave out the files it finds below that path.
 */

import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { canonical } from "./paths.ts";

/** Where passwords and keys are kept under the home folder; named so the refusal can say why. */
const SECRET_HOME_PATHS = [
	".ssh",
	".aws",
	".azure",
	".gnupg",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
	".config/gh",
	".config/gcloud",
];
/** Cloud drives sit under ~/Library but hold ordinary documents. */
const LIBRARY_DOCUMENTS = ["Mobile Documents", "CloudStorage"];

export function isInside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The home folder as it is on disk, in lower case: the disk ignores case, so ~/.SSH is ~/.ssh. */
function home(): string {
	return canonical(homedir()).toLowerCase();
}

/**
 * Credentials and app data, kept from the model even inside the folder the
 * user shared, which may be the home folder itself: ~/Library, credential
 * stores, .env files, and the hidden files and folders directly in the home
 * folder, where shell and tool settings, tokens and history are kept.
 */
export function alwaysProtected(path: string): string | undefined {
	const target = path.toLowerCase();
	const within = (...parts: string[]) => isInside(target, join(home(), ...parts).toLowerCase());
	if (SECRET_HOME_PATHS.some((entry) => within(entry)) || /^\.env(\..+)?$/.test(basename(target))) return "it holds passwords or keys";
	if (within("Library") && !LIBRARY_DOCUMENTS.some((folder) => within("Library", folder))) return "it holds app data and saved passwords";
	if (within("AppData") || basename(target) === "ntuser.dat") return "it holds app data and saved passwords";
	if (isInside(target, home()) && target.slice(home().length + 1).startsWith(".")) return "hidden files and folders hold settings, keys and history";
	return undefined;
}

/** Whether a Windows path lives on a non-system drive (e.g. D:\, E:\ external or data drives). */
function isWindowsDataDrive(targetLower: string): boolean {
	if (process.platform !== "win32") return false;
	const drive = /^[a-z]:\\/.exec(targetLower)?.[0]?.slice(0, 2);
	if (!drive) return false;
	const systemDrive = (process.env.SystemDrive ?? "C:").toLowerCase();
	return drive !== systemDrive;
}

/**
 * What full access still keeps away from the model. Reading is refused for app
 * data and for hidden files and folders anywhere, where tools keep keys, tokens
 * and shell history; a list of known places would always miss some. Writing is
 * also refused wherever a file could change how the computer or an app
 * behaves: outside the home folder and external drives, and inside app bundles.
 */
export function protectedFromFullAccess(path: string, write: boolean): string | undefined {
	const always = alwaysProtected(path);
	if (always) return always;
	const target = path.toLowerCase();
	const parts = target.split(sep);
	if (parts.some((part) => part.startsWith("."))) return "hidden files and folders hold settings, keys and history";
	if (!write) return undefined;
	if (!isInside(target, home()) && !isInside(target, "/volumes") && !isWindowsDataDrive(target)) return "it is a system location";
	if (parts.some((part) => part.endsWith(".app"))) return "it is inside an app";
	return undefined;
}

interface Reach {
	roots: string[];
	files: string[];
	full: boolean;
}

/**
 * Why the model may not open (or, with `write`, change) a path on disk, given
 * what the user shared; undefined when it may. `outside` is the reason for a
 * path beyond the shared folder without full access. Attached files are only
 * ever read, so `write` never reaches them.
 */
export function refusalFor(
	path: string,
	reach: Reach,
	options: { write: boolean; attachable: boolean },
): { outside: true } | { protected: string } | undefined {
	if (options.attachable && reach.files.map(canonical).includes(path)) return undefined;
	const root = reach.roots.map(canonical).find((candidate) => isInside(path, candidate));
	if (root !== undefined) {
		// The user may have shared a folder inside a protected place on purpose,
		// such as an app's folder in ~/Library. Inside it, only what is protected
		// beyond that folder's own reason counts.
		const why = alwaysProtected(path);
		return why && why !== alwaysProtected(root) ? { protected: why } : undefined;
	}
	if (!reach.full) return { outside: true };
	const why = protectedFromFullAccess(path, options.write);
	return why ? { protected: why } : undefined;
}
