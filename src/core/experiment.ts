/** A checkpoint contains completed attempts only. An interrupted attempt is always run again. */
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "./evaluation.ts";
import { isDeepStrictEqual } from "node:util";
import type { ModelResult, Outcome } from "./report.ts";

export interface Experiment {
	suite: string;
	scoringVersion?: number;
	suiteHash: string;
	seed?: number;
	runs: number;
	timeoutSeconds: number;
	tasks: string[];
	platform: string;
	arch: string;
	engine: string;
	memoryGiB: number;
	contextOverride?: string;
	workspaceHash?: string;
	fixedWorkspace?: boolean;
	promptDate?: string;
	harnessHash: string;
	tuning?: Record<string, unknown>;
	label: string;
	results: ModelResult[];
}

export function indexOutcomes(run: Experiment, model: ModelResult, partial = false) {
	const byKey = new Map<string, Outcome>();
	if (!Array.isArray(model.outcomes)) throw new Error(`Invalid outcomes for ${model.id}.`);
	for (const row of model.outcomes) {
		const key = `${row.task}#${row.run}`;
		if (byKey.has(key) || !run.tasks.includes(row.task) || !Number.isInteger(row.run) ||
			row.run < 1 || row.run > run.runs || typeof row.passed !== "boolean" || !Number.isFinite(row.seconds) || row.seconds < 0 ||
			!Number.isSafeInteger(row.checks) || row.checks <= 0 || !Number.isSafeInteger(row.met) || row.met < 0 || row.met > row.checks ||
			!Array.isArray(row.failed) || row.failed.some((f) => typeof f !== "string") ||
			row.passed !== (row.failed.length === 0) || (row.passed && row.met !== row.checks)) {
			throw new Error(`Unexpected or duplicate result for ${model.id} / ${key}.`);
		}
		byKey.set(key, row);
	}
	if (!partial && byKey.size !== run.tasks.length * run.runs) throw new Error(`Incomplete run for ${model.id} / ${run.label}.`);
	return byKey;
}

/** Compare the serialized settings, including all configured models, before reusing any work. */
export function resumeExperiment(current: Experiment, saved: Experiment, checks: Map<string, number>): ModelResult[] {
	if ((current.fixedWorkspace || saved.fixedWorkspace) &&
		(!current.fixedWorkspace || !saved.fixedWorkspace || !current.workspaceHash || current.workspaceHash !== saved.workspaceHash)) {
		throw new Error("Cannot resume with a different fixed workspace. Use the same --workspace-key and temporary folder.");
	}
	for (const field of ["scoringVersion", "suite", "seed", "suiteHash", "tasks", "runs", "timeoutSeconds",
		"platform", "arch", "engine", "memoryGiB", "contextOverride", "harnessHash"] as const) {
		if (!isDeepStrictEqual(current[field], saved[field])) throw new Error(`Cannot resume with different ${field}.`);
	}
	// Undefined optional overrides are omitted from the saved JSON.
	if (!isDeepStrictEqual(JSON.parse(JSON.stringify(current.tuning ?? {})), saved.tuning ?? {})) {
		throw new Error("Cannot resume with different inference or tool settings.");
	}
	if (!Array.isArray(saved.results) || saved.results.length !== current.results.length) throw new Error("Cannot resume a different selection of models.");
	return current.results.map((model, i) => {
		const prior = saved.results[i];
		if (!prior || prior.id !== model.id || prior.weights !== model.weights || prior.contextWindow !== model.contextWindow) {
			throw new Error(`Cannot resume a different model, weights or context for ${model.id}.`);
		}
		indexOutcomes(current, prior, true);
		for (const [j, row] of prior.outcomes.entries()) {
			if (prior.skipped || row.task !== current.tasks[j % current.tasks.length] ||
				row.run !== 1 + Math.floor(j / current.tasks.length) || row.checks !== checks.get(row.task)) {
				throw new Error(`Invalid checkpoint at ${model.id} / ${row.task} / run ${row.run}.`);
			}
		}
		// Recheck previously missing weights. Never let a missing model erase completed attempts.
		return { ...model, loadSeconds: prior.loadSeconds, outcomes: [...prior.outcomes], resumed: prior.outcomes.length };
	});
}

/** A model sees its working directory. Hold that text constant for paired trials without ever
 * using an existing folder. The benchmark data and model profiles remain isolated and random. */
export function fixedWorkspace(parent: string, key: string) {
	const path = join(parent, `inhouse-fixtures-${fingerprint(key).slice(0, 20)}`);
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error("This --workspace-key is already in use. No files touched. Choose a new key for both runs.");
		}
		throw error;
	}
	const original = lstatSync(path, { bigint: true });
	return {
		path,
		remove() {
			const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
			if (info?.isDirectory() && original.dev === info.dev && original.ino === info.ino) {
				rmSync(path, { recursive: true, force: true, maxRetries: 4 });
			}
		},
	};
}
