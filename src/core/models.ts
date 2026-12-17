import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, rm, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import catalog from "../../models.catalog.json" with { type: "json" };
import type { CatalogModel, ModelSummary, WeightFile } from "../shared/types.ts";

const MODELS = catalog.models as CatalogModel[];

export interface DownloadProgress {
	receivedBytes: number;
	totalBytes: number;
	bytesPerSecond: number;
}

/** The most capable catalog model this machine has the memory for. */
export function pickModel(totalRamBytes: number): CatalogModel {
	// Reported memory sits slightly under the nominal size, so round to whole GB.
	const ramGb = Math.round(totalRamBytes / 1024 ** 3);
	const sorted = MODELS.filter((model) => !model.optIn).sort((a, b) => a.minRamGb - b.minRamGb);
	const smallest = sorted[0];
	if (!smallest) throw new Error("The model catalog is empty.");
	return sorted.findLast((model) => model.minRamGb <= ramGb) ?? smallest;
}

/** The models the user may switch between: per family, the best tier this machine has the memory for. */
export function modelChoices(totalRamBytes: number): CatalogModel[] {
	const ramGb = Math.round(totalRamBytes / 1024 ** 3);
	const picked = pickModel(totalRamBytes);
	const best = new Map<string, CatalogModel>([[picked.family, picked]]);
	for (const model of MODELS) {
		if (model.family === picked.family || model.minRamGb > ramGb) continue;
		const current = best.get(model.family);
		if (!current || model.minRamGb > current.minRamGb) best.set(model.family, model);
	}
	return [...best.values()];
}

/** Recovery also offers the smaller tier of the same family. The default choice is unchanged. */
export function compatibleModels(ram: number): CatalogModel[] {
	const offered = modelChoices(ram);
	const memory = Math.round(ram / 1024 ** 3);
	return [...offered, ...MODELS.filter((model) => model.minRamGb <= memory && !offered.includes(model))];
}

export function getModel(id: string): CatalogModel | undefined {
	return MODELS.find((model) => model.id === id);
}

export function weightFiles(model: CatalogModel): WeightFile[] {
	return model.mmproj ? [model.weights, model.mmproj] : [model.weights];
}

export function summarize(model: CatalogModel): ModelSummary {
	const downloadBytes = weightFiles(model).reduce((sum, file) => sum + file.size, 0);
	return { id: model.id, name: model.name, trait: model.trait, description: model.description, downloadBytes, contextWindow: model.contextWindow };
}

/**
 * A copy already in the Hugging Face cache. Its blobs are named by their
 * SHA-256, so the link proves the content without re-hashing gigabytes.
 * Newer clients add a hop: the repo's blob link, still named by the SHA-256,
 * points into a shared store under another name. So any link on the way
 * from the snapshot may carry the hash.
 */
function findInHuggingFaceCache(file: WeightFile): string | undefined {
	const cacheRoot = process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), ".cache", "huggingface"), "hub");
	const snapshots = join(cacheRoot, `models--${file.repo.replace("/", "--")}`, "snapshots");
	let entries: string[];
	try {
		entries = readdirSync(snapshots);
	} catch {
		return undefined;
	}
	for (const snapshot of entries) {
		let path = join(snapshots, snapshot, file.file);
		let named = false;
		try {
			for (let hop = 0; hop < 8 && lstatSync(path).isSymbolicLink(); hop++) {
				path = resolve(dirname(path), readlinkSync(path));
				if (basename(path) === file.sha256) named = true;
			}
			const target = realpathSync(path);
			if (named && regularFileSize(target) === file.size) return target;
		} catch {
			// Missing or dangling link.
		}
	}
	return undefined;
}

function regularFileSize(path: string): number | undefined {
	try {
		const info = statSync(path);
		if (info.isFile()) return info.size;
	} catch {
		// Missing or unreadable.
	}
	return undefined;
}

/** Path to a complete, verified copy of the file, if one exists. */
export function findWeightFile(file: WeightFile, modelsDir: string): string | undefined {
	const local = join(modelsDir, file.file);
	// Files only reach their final name after passing verification (see downloadWeightFile).
	if (lstatSync(local, { throwIfNoEntry: false })?.isFile() && regularFileSize(local) === file.size) return local;
	return findInHuggingFaceCache(file);
}

export function partialWeightBytes(file: WeightFile, modelsDir: string): number {
	const size = regularFileSize(join(modelsDir, `${file.file}.part`)) ?? 0;
	return size <= file.size ? size : 0;
}

export async function freeDiskBytes(directory: string): Promise<number | null> {
	try {
		const stats = await statfs(directory);
		return stats.bavail * stats.bsize;
	} catch {
		return null;
	}
}

export async function sha256File(path: string, signal: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	await pipeline(createReadStream(path, { signal }), hash);
	return hash.digest("hex");
}

const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_RETRIES = 3;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason ?? new Error("Aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

class NonRetryableDownloadError extends Error {}

/**
 * Downloads to `<file>.part`, resuming a previous attempt, retrying transient
 * network drops or stalled streams automatically, then verifies the pinned
 * SHA-256 before moving the file into place.
 */
export async function downloadWeightFile(
	file: WeightFile,
	modelsDir: string,
	signal: AbortSignal,
	onProgress: (receivedBytes: number) => void,
	onVerifying: () => void,
): Promise<string> {
	await mkdir(modelsDir, { recursive: true });
	const destination = join(modelsDir, file.file);
	const partial = `${destination}.part`;
	if (lstatSync(partial, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("The partial download must be a regular file.");

	const attemptDownload = async (): Promise<void> => {
		let offset = regularFileSize(partial) ?? 0;
		if (offset > file.size) {
			await rm(partial);
			offset = 0;
		}
		if (offset >= file.size) return;

		const url = `https://huggingface.co/${file.repo}/resolve/${file.revision}/${encodeURIComponent(file.file)}?download=true`;
		const attemptController = new AbortController();
		let stalled = false;
		const resetStallTimer = () => {
			clearTimeout(stallTimer);
			stallTimer = setTimeout(() => {
				stalled = true;
				attemptController.abort(new Error("The download stalled (no data received)."));
			}, DOWNLOAD_STALL_TIMEOUT_MS);
		};
		let stallTimer: ReturnType<typeof setTimeout> | undefined;
		const combined = AbortSignal.any([signal, attemptController.signal]);
		resetStallTimer();
		try {
			const response = await fetch(url, {
				headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
				redirect: "follow",
				signal: combined,
			});
			if (response.status === 206) {
				const expected = `bytes ${offset}-${file.size - 1}/${file.size}`;
				if (response.headers.get("Content-Range") !== expected) {
					await response.body?.cancel();
					throw new NonRetryableDownloadError("The download server sent an unexpected byte range. Try again to resume.");
				}
			} else if (response.status !== 200) {
				await response.body?.cancel();
				const error = new Error(`The download server responded with ${response.status}.`);
				if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
					throw new NonRetryableDownloadError(error.message);
				}
				throw error;
			} else if (offset > 0) {
				// Server ignored the range; start over.
				offset = 0;
			}
			if (!response.body) throw new NonRetryableDownloadError("The download server sent no data.");

			let received = offset;
			onProgress(received);
			const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
			body.on("data", (chunk: Buffer) => {
				resetStallTimer();
				received += chunk.length;
				onProgress(received);
			});
			await pipeline(body, createWriteStream(partial, { flags: offset > 0 ? "a" : "w" }), { signal: combined });
		} catch (error) {
			if (stalled && !signal.aborted) throw new Error("The download stalled (no data received).");
			throw error;
		} finally {
			clearTimeout(stallTimer);
		}
	};

	for (let attempt = 1; ; attempt++) {
		try {
			await attemptDownload();
			break;
		} catch (error) {
			if (signal.aborted || error instanceof NonRetryableDownloadError || attempt >= MAX_DOWNLOAD_RETRIES) throw error;
			await sleep(attempt * 1_000, signal);
		}
	}

	const size = regularFileSize(partial);
	if (size === undefined || size < file.size) throw new Error("The download ended before the model was complete.");
	onVerifying();
	if (size !== file.size || (await sha256File(partial, signal)) !== file.sha256) {
		await rm(partial);
		throw new Error("The downloaded file was damaged in transit. Please try again.");
	}
	signal.throwIfAborted();
	await rename(partial, destination);
	return destination;
}
