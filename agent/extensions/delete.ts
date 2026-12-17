/**
 * `delete` for the desktop app. Nothing is erased: the file or folder is moved
 * to the Trash, so the user can get it back.
 *
 * The guard decides whether a path may be deleted and asks the user first;
 * the approval below is valid for a single call on the same revision.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadAccess } from "./access.ts";
import { refusalFor } from "./protect.ts";
import { fileRevision } from "./read-cache.ts";
import { resolveToolPath } from "./paths.ts";

const DeleteParameters = Type.Object(
	{
		path: Type.String({ description: "The file or folder to move to the Trash", minLength: 1 }),
	},
	{ additionalProperties: false },
);

/**
 * Moves an item to the Trash / Recycle Bin through the bundled `trash` helper
 * (native/trash.swift on macOS, native/trash.cs on Windows), which is first on
 * PATH. Resolves false when there is no such command.
 */
function trashWithHelper(path: string, signal: AbortSignal | undefined): Promise<boolean> {
	return new Promise((resolve, reject) => {
		execFile("trash", [path], { signal, timeout: 60_000 }, (error, _stdout, stderr) => {
			if (!error) return resolve(true);
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(false);
			reject(new Error(stderr.trim() || error.message));
		});
	});
}

/** The Trash on the item's own disk: moving between disks would be a copy. */
function trashFolder(path: string): string {
	const [, volumes, volume] = path.split(sep);
	if (volumes !== "Volumes" || !volume) return join(homedir(), ".Trash");
	const folder = join(sep, "Volumes", volume, ".Trashes", String(userInfo().uid));
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	return folder;
}

/** A free name in the Trash, adding the time when the name is taken, as Finder does. */
function trashName(folder: string, name: string): string {
	if (!existsSync(join(folder, name))) return join(folder, name);
	const extension = extname(name);
	const stem = extension ? name.slice(0, -extension.length) : name;
	const time = new Date().toLocaleTimeString("en-GB").replaceAll(":", ".");
	for (let attempt = 1; ; attempt++) {
		const candidate = join(folder, `${stem} ${time}${attempt > 1 ? ` ${attempt}` : ""}${extension}`);
		if (!existsSync(candidate)) return candidate;
	}
}

/** Moves an item to the Trash: through the OS helper where present, else by moving it into the Trash folder on Unix. */
async function moveToTrash(path: string, signal: AbortSignal | undefined): Promise<void> {
	// Test processes have a private destination outside their disposable workspace.
	// The production launcher never forwards this variable from the parent environment.
	const temporary = process.env.INHOUSE_TEST_TRASH;
	if (temporary) return renameSync(path, trashName(temporary, basename(path)));
	if (await trashWithHelper(path, signal)) return;
	if (process.platform === "win32") throw new Error("The Recycle Bin helper is not available.");
	renameSync(path, trashName(trashFolder(path), basename(path)));
}

export function registerDelete(pi: ExtensionAPI) {
	const approvals = new Map<string, { path: string; revision: string }>();
	pi.registerTool({
		name: "delete",
		label: "Delete",
		description: "Move a file or folder to the Trash. The user is asked to confirm first. Use only when the user asks for something to be deleted.",
		parameters: DeleteParameters,
		executionMode: "sequential",

		async execute(id, params, signal, _onUpdate, ctx) {
			const approved = approvals.get(id);
			approvals.delete(id);
			signal?.throwIfAborted();
			const path = resolveToolPath(params.path, ctx.cwd);
			if (!existsSync(path)) throw new Error(`There is nothing at "${params.path}" to delete. List the folder to check the name.`);
			if (!approved || approved.path !== path || await fileRevision(path) !== approved.revision) {
				throw new Error("No matching confirmation for this item. It may have changed since the question.");
			}
			signal?.throwIfAborted();
			const access = loadAccess();
			if (access.answerNow || refusalFor(path, access, { write: true, attachable: false })) {
				throw new Error("Permission changed. Nothing was moved.");
			}
			const trash = process.platform === "win32" ? "Recycle Bin" : "Trash";
			try {
				await moveToTrash(path, signal);
				if (existsSync(path)) throw new Error("The original path still exists. Check the folder.");
			} catch (error) {
				throw new Error(`"${basename(path)}" could not be moved to the ${trash}: ${error instanceof Error ? error.message : String(error)}`);
			}
			return {
				content: [{ type: "text" as const, text: `Moved "${basename(path)}" from ${dirname(path)} to the ${trash}. The user can restore it from there.` }],
				details: { verified: true, path },
			};
		},
	});
	return {
		reset: () => approvals.clear(),
		approve: (id: string, path: string, revision: string) => approvals.set(id, { path, revision }),
	};
}
