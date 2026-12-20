/**
 * How a path typed by the model becomes a path on disk. Shared by the guard
 * and the tools that ship with the app, so the item that is checked is the
 * item that is acted on.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_LIST_ENTRIES = 100;

/** Resolves symlinks, including for a path that does not exist yet. */
export function canonical(path: string): string {
	let current = path;
	const missing: string[] = [];
	while (!existsSync(current)) {
		// A broken symlink is not an ordinary missing path. A write could follow
		// it even though the destination does not exist yet.
		if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error("The path contains a symbolic link whose destination is unavailable.");
		}
		const parent = dirname(current);
		if (parent === current) return path;
		missing.unshift(basename(current));
		current = parent;
	}
	return join(realpathSync(current), ...missing);
}

/**
 * macOS writes some characters in file names that a model types differently:
 * a narrow no-break space before AM or PM in screenshot names, a curly
 * apostrophe, and accents kept apart from their letters. When nothing has the
 * name as typed, this finds the file that was meant. pi's read tool does the same.
 */
function asNamedOnDisk(path: string): string {
	if (existsSync(path)) return path;
	const narrowSpace = (value: string) => value.replace(/ (AM|PM)\./gi, " $1.");
	const curlyQuote = (value: string) => value.replace(/'/g, "’");
	const variants = [path, path.normalize("NFD")].flatMap((value) => [
		value,
		narrowSpace(value),
		curlyQuote(value),
		narrowSpace(curlyQuote(value)),
	]);
	return variants.find((variant) => existsSync(variant)) ?? path;
}

/** Accept the field names used by older models without advertising them. */
export function readFileArgument(input: { file?: unknown; path?: unknown; file_path?: unknown }) {
	return input.file ?? input.path ?? input.file_path;
}

export function normalizeToolPath(raw: string): string {
	const path = raw.trim();
	return path.startsWith("@") ? path.slice(1) : path;
}

export function resolveToolPath(raw: string, cwd: string): string {
	let path = normalizeToolPath(raw);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = join(homedir(), path.slice(2));
	return canonical(asNamedOnDisk(isAbsolute(path) ? resolve(path) : resolve(cwd, path)));
}

/** Match pi's resolveToCwd for its built-in file tools. */
export function resolveBuiltinToolPath(raw: string, cwd: string): string {
	let path = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = join(homedir(), path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return canonical(resolve(cwd, path));
}
