import { stat } from "node:fs/promises";

/** A file can be replaced even when its size and modification time are preserved. */
export async function fileRevision(path: string): Promise<string> {
	const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
	return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

export interface SourceText {
	source: string;
	text: string;
	warning?: string;
}

interface Entry extends SourceText {
	bytes: number;
	revision?: string;
	expiresAt: number;
}

const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 24;

/** One agent process owns one chat. Evict least-recently-used results to bound its memory. */
export class ReadCache {
	private readonly entries = new Map<string, Entry>();
	private bytes = 0;

	get(key: string, revision?: string): SourceText | undefined {
		const entry = this.remove(key);
		if (!entry || entry.revision !== revision || Date.now() >= entry.expiresAt) return undefined;
		this.entries.set(key, entry);
		this.bytes += entry.bytes;
		return entry;
	}

	set(key: string, result: SourceText, options: { revision?: string; ttl?: number }): void {
		this.remove(key);
		const bytes = Buffer.byteLength(result.text, "utf8");
		if (bytes > MAX_CACHE_BYTES) return;
		for (const oldest of this.entries.keys()) {
			if (this.bytes + bytes <= MAX_CACHE_BYTES && this.entries.size < MAX_CACHE_ENTRIES) break;
			this.remove(oldest);
		}
		this.entries.set(key, { ...result, bytes, revision: options.revision, expiresAt: Date.now() + (options.ttl ?? Infinity) });
		this.bytes += bytes;
	}

	private remove(key: string): Entry | undefined {
		const entry = this.entries.get(key);
		if (entry) {
			this.entries.delete(key);
			this.bytes -= entry.bytes;
		}
		return entry;
	}
}
