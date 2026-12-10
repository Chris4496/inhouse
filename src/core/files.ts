import { renameSync, rmSync, writeFileSync } from "node:fs";

let sequence = 0;

/**
 * Brief synchronous pause for retrying transient Windows rename locks
 * (e.g., Defender or a concurrent reader holding the destination handle).
 */
function pauseSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Writes a file in one step: the new content goes to a temporary file beside
 * it, which then takes its place. A crash midway leaves the old file intact,
 * and a reader never sees half of the new one.
 */
export function writeFileAtomic(path: string, data: string, options: { mode?: number } = {}): void {
	const temporary = `${path}.${process.pid}.${++sequence}.tmp`;
	try {
		writeFileSync(temporary, data, options);
		for (let attempt = 0; ; attempt++) {
			try {
				renameSync(temporary, path);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				const retryable = process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
				if (!retryable || attempt >= 4) throw error;
				pauseSync(25 * (attempt + 1));
			}
		}
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}
