import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Writes a file in one step: the new content goes to a temporary file beside
 * it, which then takes its place. A crash midway leaves the old file intact,
 * and a reader never sees half of the new one.
 */
export function writeFileAtomic(path: string, data: string, options: { mode?: number } = {}): void {
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, data, options);
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}
