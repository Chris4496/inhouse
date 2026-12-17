import { lstatSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { CatalogModel, ModelChoice, ModelStorage, ModelTask, Status, WeightFile } from "../shared/types.ts";
import { writeFileAtomic } from "./files.ts";
import { downloadWeightFile, findWeightFile, freeDiskBytes, partialWeightBytes, sha256File, summarize, weightFiles } from "./models.ts";

type Progress = (task: ModelTask) => void;

function size(path: string) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	return info?.isFile() ? info.size : undefined;
}

/** The model cache belongs to the app. Shared Hugging Face weights are read-only. */
export class ModelLibrary {
	readonly directory: string;
	readonly choices: CatalogModel[];
	private readonly speeds = new Map<string, number>();
	private readonly speedFile: string;
	private readonly damaged = new Set<string>();

	constructor(dataDir: string, choices: CatalogModel[]) {
		this.directory = join(dataDir, "models");
		this.choices = choices;
		this.speedFile = join(dataDir, "model-speeds.json");
		try {
			const data = JSON.parse(readFileSync(this.speedFile, "utf8"));
			for (const choice of choices) {
				const value = data[choice.id];
				if (Number.isFinite(value) && value > 0) this.speeds.set(choice.id, value);
			}
		} catch {
			// Speed estimates are optional.
		}
	}

	/** Only use substantial generations so a one-token response cannot dominate the estimate. */
	recordSpeed(id: string, tokens: number, elapsedMs: number) {
		if (!Number.isFinite(tokens) || tokens < 32 || !Number.isFinite(elapsedMs) || elapsedMs < 250) return;
		const speed = (tokens - 1) * 1000 / elapsedMs;
		const previous = this.speeds.get(id);
		this.speeds.set(id, previous ? previous * 0.7 + speed * 0.3 : speed);
		try {
			writeFileAtomic(this.speedFile, JSON.stringify(Object.fromEntries(this.speeds)), { mode: 0o600 });
		} catch {
			// Do not interrupt a conversation for optional statistics.
		}
	}

	describe(model: CatalogModel): ModelChoice {
		let localBytes = 0;
		let sharedBytes = 0;
		let remainingBytes = 0;
		let installed = true;
		let damaged = false;
		for (const file of weightFiles(model)) {
			const local = join(this.directory, file.file);
			const localSize = size(local);
			const partial = size(`${local}.part`) ?? 0;
			localBytes += (localSize ?? 0) + partial;
			const found = findWeightFile(file, this.directory);
			if ((localSize !== undefined && localSize !== file.size) || this.damaged.has(file.sha256) || partial > file.size) damaged = true;
			if (!found || this.damaged.has(file.sha256)) {
				installed = false;
				remainingBytes += file.size - partialWeightBytes(file, this.directory);
			} else if (found !== local) sharedBytes += file.size;
		}
		return {
			...summarize(model), installed, damaged, localBytes, sharedBytes, remainingBytes,
			minRamGb: model.minRamGb, vision: model.input.includes("image"), tokensPerSecond: this.speeds.get(model.id),
		};
	}

	async storage(): Promise<ModelStorage> {
		await mkdir(this.directory, { recursive: true });
		const entries = await readdir(this.directory, { withFileTypes: true });
		let localBytes = 0;
		for (const item of entries) {
			if (!item.isFile()) continue;
			const file = await stat(join(this.directory, item.name)).catch(() => undefined);
			localBytes += file?.size ?? 0;
		}
		return {
			localBytes, freeDiskBytes: await freeDiskBytes(this.directory),
			memoryGiB: Math.round(totalmem() / 1024 ** 3), models: this.choices.map((model) => this.describe(model)),
		};
	}

	async required(model: CatalogModel): Promise<Extract<Status, { phase: "needs-model" }> | undefined> {
		const description = this.describe(model);
		if (description.installed) return;
		await mkdir(this.directory, { recursive: true });
		return {
			phase: "needs-model", model: summarize(model), remainingBytes: description.remainingBytes,
			freeDiskBytes: await freeDiskBytes(this.directory),
		};
	}

	async verify(model: CatalogModel, signal: AbortSignal, onProgress: Progress): Promise<WeightFile[]> {
		onProgress({ phase: "verifying", model: summarize(model) });
		const missing: WeightFile[] = [];
		for (const file of weightFiles(model)) {
			signal.throwIfAborted();
			const path = findWeightFile(file, this.directory);
			if (!path || await sha256File(path, signal) !== file.sha256) {
				if (path) this.damaged.add(file.sha256);
				missing.push(file);
			} else {
				this.damaged.delete(file.sha256);
			}
		}
		return missing;
	}

	async install(model: CatalogModel, signal: AbortSignal, onProgress: Progress, repair = false) {
		const summary = summarize(model);
		const files = weightFiles(model);
		const missing = repair ? await this.verify(model, signal, onProgress) :
			files.filter((file) => this.damaged.has(file.sha256) || !findWeightFile(file, this.directory));
		if (!missing.length) return false;
		await mkdir(this.directory, { recursive: true });
		if (repair) {
			// A corrupt partial cannot be resumed. Keep every complete file until its replacement verifies.
			for (const file of missing) {
				signal.throwIfAborted();
				const part = join(this.directory, `${file.file}.part`);
				if (size(part) !== undefined) await rm(part);
			}
		}
		const received = new Map(files.map((file) => [file.file, missing.includes(file) ? partialWeightBytes(file, this.directory) : file.size]));
		const free = await freeDiskBytes(this.directory);
		const needed = summary.downloadBytes - [...received.values()].reduce((a, b) => a + b, 0);
		if (free !== null && free < needed) throw new Error("There is not enough free disk space for this model. Free up space and recheck.");
		let lastEmit = 0;
		let lastBytes = 0;
		let bytesPerSecond = 0;
		const report = (force: boolean) => {
			const now = Date.now();
			if (!force && now - lastEmit < 250) return;
			const receivedBytes = [...received.values()].reduce((sum, bytes) => sum + bytes, 0);
			if (lastEmit && now > lastEmit) {
				const instant = Math.max(0, ((receivedBytes - lastBytes) * 1000) / (now - lastEmit));
				bytesPerSecond = bytesPerSecond === 0 ? instant : bytesPerSecond * 0.8 + instant * 0.2;
			}
			lastEmit = now;
			lastBytes = receivedBytes;
			onProgress({ phase: "downloading", model: summary, receivedBytes, totalBytes: summary.downloadBytes, bytesPerSecond });
		};
		report(true);
		for (const file of missing) {
			signal.throwIfAborted();
			await downloadWeightFile(file, this.directory, signal, (bytes) => {
				received.set(file.file, bytes);
				report(false);
			}, () => onProgress({ phase: "verifying", model: summary }));
			this.damaged.delete(file.sha256);
			received.set(file.file, file.size);
		}
		return true;
	}

	async remove(model: CatalogModel, trash: (path: string) => Promise<void>) {
		for (const file of weightFiles(model)) {
			for (const name of [file.file, `${file.file}.part`]) {
				const path = join(this.directory, name);
				// Never follow a link into the shared cache or delete an arbitrary supplied path.
				if (size(path) !== undefined) await trash(path);
			}
			this.damaged.delete(file.sha256);
		}
	}
}
