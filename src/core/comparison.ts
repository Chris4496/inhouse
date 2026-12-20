/** Paired comparisons keep slower successes separate from quick failures. */
import { isDeepStrictEqual } from "node:util";
import { type ModelResult, type Outcome, percentile, readsWithNotes, workload } from "./report.ts";
import { type Experiment, indexOutcomes } from "./experiment.ts";
import { explainJson } from "./json-check.ts";
export type { Experiment } from "./experiment.ts";

type Trial = { before: Experiment; after: Experiment };
type Pair = { before: Outcome; after: Outcome; trial: number };
type Options = { model?: string; allowContext?: boolean };

const errors = {
	missing: "Missing path", denied: "Declined or blocked", budget: "Repeat or step limit",
	arguments: "Invalid arguments", "timeout-or-stop": "Timeout or stop", execution: "Other tool error",
};

function summarize(rows: Outcome[]) {
	const total = (get: (r: Outcome) => number) => rows.reduce((sum, row) => sum + get(row), 0);
	const p = (get: (r: Outcome) => number | undefined, q = 0.5) =>
		percentile(rows.flatMap((row) => get(row) ?? []), q);
	const passed = rows.filter((row) => row.passed).length;
	const seconds = total((row) => row.seconds);
	const errorKinds = { missing: 0, denied: 0, budget: 0, arguments: 0, "timeout-or-stop": 0, execution: 0 };
	for (const row of rows) {
		for (const tool of row.trace ?? []) {
			if (!tool.isError) continue;
			const kind = tool.errorKind as keyof typeof errors;
			errorKinds[Object.hasOwn(errors, kind) ? kind : "execution"]++;
		}
	}
	return {
		passed, met: total((r) => r.met), checks: total((r) => r.checks), errorKinds,
		secondsPerPass: passed ? seconds / passed : undefined,
		failedSeconds: total((row) => row.passed ? 0 : row.seconds),
		formatOnly: rows.filter((r) => r.failed.length === 1 && r.met + 1 === r.checks &&
			r.jsonIssues?.some((issue) => issue.kind === "wrapped" && issue.target === "reply")).length,
		rawToolTags: total((r) => r.malformedCalls ?? 0),
		seconds: p((r) => r.seconds), p90: p((r) => r.seconds, 0.9), firstWord: p((r) => r.firstWordSeconds),
		turns: p((r) => r.providerTurns), calls: total((r) => r.toolCalls), errors: total((r) => r.toolErrors),
		readsWithNotes: readsWithNotes(rows),
		repeats: total((r) => r.repeatedCalls), cuts: total((r) => r.cuts), retries: total((r) => r.retries),
		input: p((r) => r.inputTokens), output: p((r) => r.outputTokens),
		timeouts: rows.filter((r) => r.failed.includes("time budget exhausted")).length,
		fileMismatches: rows.filter((r) => r.failed.some((reason) => reason === "no files changed" || reason.startsWith("only changed "))).length,
	};
}

export function toolErrors(model: ReturnType<typeof stats>) {
	return (Object.keys(errors) as (keyof typeof errors)[]).map((key) => ({
		label: errors[key], before: model.before.errorKinds[key], after: model.after.errorKinds[key],
	})).filter((row) => row.before || row.after);
}

function stats(pairs: Pair[]) {
	const bothPassed = pairs.filter((p) => p.before.passed && p.after.passed);
	return {
		n: pairs.length,
		wins: pairs.filter((p) => !p.before.passed && p.after.passed).length,
		losses: pairs.filter((p) => p.before.passed && !p.after.passed).length,
		bothPassed: bothPassed.length,
		successDeltaSeconds: percentile(bothPassed.map((p) => p.after.seconds - p.before.seconds), 0.5),
		before: summarize(pairs.map((p) => p.before)),
		after: summarize(pairs.map((p) => p.after)),
	};
}

/** Cumulative strict passes by whole-second deadline. A 10.01s answer first counts at 11s. */
function passCurve(pairs: Pair[], limit: number) {
	const events = new Map<number, { before: number; after: number }>();
	for (const seconds of [0, 15, 30, 60, limit]) {
		if (seconds <= limit) events.set(seconds, { before: 0, after: 0 });
	}
	for (const pair of pairs) {
		for (const side of ["before", "after"] as const) {
			const row = pair[side];
			const seconds = Math.ceil(row.seconds);
			if (!row.passed || seconds > limit) continue;
			const point = events.get(seconds) ?? { before: 0, after: 0 };
			point[side]++;
			events.set(seconds, point);
		}
	}
	let before = 0;
	let after = 0;
	return [...events].sort(([a], [b]) => a - b).map(([seconds, point]) => {
		before += point.before;
		after += point.after;
		return { seconds, before, after };
	});
}

function models(run: Experiment) {
	if (!Number.isSafeInteger(run.timeoutSeconds) || run.timeoutSeconds < 1 || run.timeoutSeconds > 3600) throw new Error("Invalid benchmark time limit.");
	if (!run.suiteHash || !run.harnessHash || !run.tasks?.length || new Set(run.tasks).size !== run.tasks.length || !Number.isInteger(run.runs) || run.runs < 1 ||
		!Array.isArray(run.results) || !run.results.length) throw new Error("Expected a current, complete Inhouse benchmark JSON file.");
	const map = new Map<string, ModelResult>();
	const seen = new Set<string>();
	for (const model of run.results) {
		if (!model.weights || !model.id || seen.has(model.id)) throw new Error("Missing weights or duplicate model.");
		seen.add(model.id);
		if (!model.skipped) map.set(model.id, model);
	}
	if (!map.size) throw new Error("No completed model in this report.");
	return map;
}

function matchTrial({ before, after }: Trial, trial: number, options: Options) {
	const first = models(before);
	const second = models(after);
	if ((before.scoringVersion ?? 1) !== (after.scoringVersion ?? 1)) throw new Error("Different scoring versions. Re-run both configurations with the same grader.");
	for (const field of ["suite", "seed", "suiteHash", "runs", "timeoutSeconds", "platform", "arch", "engine", "memoryGiB"] as const) {
		if (before[field] !== after[field]) throw new Error(`Cannot compare different ${field} values.`);
	}
	if (JSON.stringify(before.tasks) !== JSON.stringify(after.tasks)) throw new Error("Select the same tasks in both runs.");
	if (!options.model && (first.size !== second.size || [...first.keys()].some((id) => !second.has(id)))) {
		throw new Error("Different sets of completed models. Use --model ID to select a shared model.");
	}
	return (options.model ? [options.model] : [...first.keys()]).map((id) => {
		const a = first.get(id);
		const b = second.get(id);
		if (!a || !b || a.weights !== b.weights) throw new Error(`Missing or different model weights for ${id}.`);
		const context = [Number(before.contextOverride || a.contextWindow), Number(after.contextOverride || b.contextWindow)];
		if (!options.allowContext && context[0] !== context[1]) throw new Error("Different context sizes. Use --allow-context for an intentional context experiment.");
		const x = indexOutcomes(before, a);
		const y = indexOutcomes(after, b);
		const pairs: Pair[] = [...x].map(([key, left]) => {
			const right = y.get(key);
			if (!right || left.checks !== right.checks) throw new Error(`Inconsistent scoring for ${key}.`);
			return { before: left, after: right, trial };
		});
		return { id, weights: a.weights, context, pairs };
	});
}

export function settings(run: Experiment, multiple: boolean) {
	const tuning = { ...(run.tuning ?? { thinking: "default" }) };
	if (multiple) delete tuning.samplingSeed;
	return tuning;
}

function fixedSettings(run: Experiment) {
	return { suite: run.suite, scoring: run.scoringVersion ?? 1, tasks: run.tasks, runs: run.runs, timeout: run.timeoutSeconds,
		harness: run.harnessHash, platform: run.platform, arch: run.arch, engine: run.engine, memory: run.memoryGiB, tuning: settings(run, true) };
}

/** Pair within a fixture and sampling seed first. Never average medians or treat a repeated report as another trial. */
export function compare(before: Experiment, after: Experiment, options: Options & { additional?: Trial[] } = {}) {
	const trials = [{ before, after }, ...(options.additional ?? [])].map((trial, index) =>
		({ ...trial, group: matchTrial(trial, index, options) }));
	const first = trials[0]?.group ?? [];
	const seen = new Set<string>();
	const fixtures = new Map<number | undefined, string>();
	const seeds = trials.length === 1 ? [] : trials.map(({ before: a, after: b, group }) => {
		const samplingSeed = a.tuning?.samplingSeed;
		if (samplingSeed !== b.tuning?.samplingSeed) throw new Error("Use matching sampling seeds within each pair.");
		if (samplingSeed !== undefined && (typeof samplingSeed !== "number" || !Number.isSafeInteger(samplingSeed))) throw new Error("Invalid sampling seed.");
		if (a.seed !== undefined && !Number.isSafeInteger(a.seed)) throw new Error("Invalid fixture seed.");
		const key = JSON.stringify([a.seed, samplingSeed]);
		if (seen.has(key)) throw new Error("Duplicate fixture and sampling seed combination. Use --runs for repeats.");
		seen.add(key);
		if (fixtures.has(a.seed) && fixtures.get(a.seed) !== a.suiteHash) throw new Error("Different fixtures for the same seed.");
		fixtures.set(a.seed, a.suiteHash);
		if (!isDeepStrictEqual(fixedSettings(a), fixedSettings(before)) || !isDeepStrictEqual(fixedSettings(b), fixedSettings(after))) {
			throw new Error("Keep the workload, harness, hardware and tuning on each side fixed across seeds.");
		}
		if (group.length !== first.length || first.some((m) => !group.some((o) =>
			o.id === m.id && o.weights === m.weights && isDeepStrictEqual(o.context, m.context)))) {
			throw new Error("Different models, weights or context sizes across seeds.");
		}
		return { seed: a.seed, samplingSeed, suiteHash: a.suiteHash, baseline: a.label, candidate: b.label,
			label: `${a.seed === undefined ? "Fixed" : `Seed ${a.seed}`} · ${samplingSeed === undefined ? "unseeded sampling" : `sampling ${samplingSeed}`}` };
	});
	const notes = [...new Set(trials.flatMap((trial) => environmentNotes(trial.before, trial.after)))];
	return first.map(({ id, context }) => {
		const pairs = trials.flatMap(({ group }) => group.find((m) => m.id === id)?.pairs ?? []);
		const byTask = before.tasks.map((task) => {
			const sample = pairs.filter((pair) => pair.before.task === task);
			if (sample.some((p) => p.before.checks !== sample[0]?.before.checks)) throw new Error(`Different checks for ${task} across seeds.`);
			const missed = (side: keyof Trial) => sample.filter((p) => !p[side].passed).map((p) => ({
				seed: seeds[p.trial]?.label, run: p[side].run, reasons: [...p[side].failed, ...(p[side].jsonIssues ?? []).map(explainJson)],
			}));
			return { task, ...stats(sample), missed: { before: missed("before"), after: missed("after") } };
		});
		return {
			id, context, notes, ...stats(pairs), byTask,
			byDeadline: passCurve(pairs, before.timeoutSeconds),
			bySeed: seeds.map((seed, index) => ({ ...seed, ...stats(pairs.filter((pair) => pair.trial === index)) })),
			regressions: pairs.filter((p) => p.before.passed && !p.after.passed).map((p) => ({
				task: p.after.task, run: p.after.run, failed: p.after.failed, seed: seeds[p.trial]?.label,
			})),
		};
	});
}

export function environmentNotes(before: Experiment, after: Experiment) {
	const notes: string[] = [];
	if (before.tuning?.samplingSeed !== after.tuning?.samplingSeed) notes.push("The sampling seeds differ. Output variation may affect this comparison.");
	if (before.workspaceHash && after.workspaceHash && before.workspaceHash !== after.workspaceHash) {
		notes.push("Temporary folders differed. Use the same --workspace-key across trials to control this.");
	}
	if ([...before.results, ...after.results].some((model) => model.outcomes.some((row) =>
		row.providerTurns === 0 && row.failed.includes("agent stopped unexpectedly")))) {
		notes.push("The agent stopped before the first model response on at least one attempt. Check the runtime before drawing conclusions.");
	}
	if (before.promptDate && after.promptDate && before.promptDate !== after.promptDate) notes.push("The runs started on different local dates.");
	if ([...before.results, ...after.results].some((model) => model.resumed)) notes.push("Some attempts came from checkpoints. Model cache state can differ after a restart.");
	return notes;
}

export function comparisonReport(before: Experiment, after: Experiment, results: ReturnType<typeof compare>) {
	const seeds = results[0]?.bySeed ?? [];
	const multiple = seeds.length > 0;
	const lines = [
		`# ${before.suite} · ${before.label} → ${after.label}`, "",
		`${workload(before)} · ${multiple ? `${seeds.length} seed combinations` : before.seed === undefined ? "fixed fixtures" : `seed ${before.seed}`} · ${before.engine}`,
		`Harness ${before.harnessHash.slice(0, 12)} → ${after.harnessHash.slice(0, 12)}`, "",
		`Inference ${JSON.stringify(settings(before, multiple))} → ${JSON.stringify(settings(after, multiple))}`, "",
		"Timing changes include only matched attempts that both passed. Negative means faster. Seconds per pass includes the time spent on failures. Small samples can vary.", "",
	];
	for (const note of results[0]?.notes ?? []) lines.push(`> ${note}`, "");
	const number = (n?: number) => n === undefined ? "—" : n.toFixed(1);
	const delta = (n?: number) => n === undefined ? "—" : `${n > 0 ? "+" : ""}${number(n)}s`;
	for (const model of results) {
		const a = model.before;
		const b = model.after;
		lines.push(
			`## ${model.id} · context ${model.context.join(" → ")}`, "",
			"| Metric | Baseline | Candidate |", "| --- | ---: | ---: |",
			`| Attempts passed | ${a.passed}/${model.n} | ${b.passed}/${model.n} |`,
			...model.byDeadline.filter(({ seconds }) => [15, 30, 60].includes(seconds)).map((d) =>
				`| Passed within ${d.seconds}s | ${d.before}/${model.n} | ${d.after}/${model.n} |`),
			`| Checks met | ${a.met}/${a.checks} | ${b.met}/${b.checks} |`,
			`| Median seconds | ${number(a.seconds)} | ${number(b.seconds)} |`,
			`| 90th percentile seconds | ${number(a.p90)} | ${number(b.p90)} |`,
			`| Seconds per pass | ${number(a.secondsPerPass)} | ${number(b.secondsPerPass)} |`,
			`| Seconds spent on failures | ${number(a.failedSeconds)} | ${number(b.failedSeconds)} |`,
			`| Only failure was extra text around correct JSON | ${a.formatOnly} | ${b.formatOnly} |`,
			`| Responses with raw tool tags | ${a.rawToolTags} | ${b.rawToolTags} |`,
			`| Timed out | ${a.timeouts} | ${b.timeouts} |`,
			`| Missing or unexpected file changes | ${a.fileMismatches} | ${b.fileMismatches} |`,
			`| Median seconds to answer | ${number(a.firstWord)} | ${number(b.firstWord)} |`,
			`| Median model turns | ${number(a.turns)} | ${number(b.turns)} |`,
			`| Median input / output tokens | ${number(a.input)} / ${number(a.output)} | ${number(b.input)} / ${number(b.output)} |`,
			`| Tool calls / failures / repeats | ${a.calls} / ${a.errors} / ${a.repeats} | ${b.calls} / ${b.errors} / ${b.repeats} |`,
			...(a.readsWithNotes !== undefined || b.readsWithNotes !== undefined ?
				[`| Reads with extraction notes | ${a.readsWithNotes ?? "—"} | ${b.readsWithNotes ?? "—"} |`] : []),
			...toolErrors(model).map((row) => `| ${row.label} | ${row.before} | ${row.after} |`),
			`| Length cutoffs / provider retries | ${a.cuts} / ${a.retries} | ${b.cuts} / ${b.retries} |`, "",
			"| Task or seed | Baseline passes | Candidate passes | Gained | Lost | Both passed | Median time change |",
			"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
		);
		for (const row of [{ ...model, task: "All" }, ...model.bySeed.map((sample) => ({ ...sample, task: sample.label })), ...model.byTask]) {
			lines.push(`| ${row.task} | ${row.before.passed}/${row.n} | ${row.after.passed}/${row.n} | ${row.wins} | ${row.losses} | ${row.bothPassed} | ${delta(row.successDeltaSeconds)} |`);
		}
		if (model.regressions.length) {
			lines.push("", "### Newly missed checks", "");
			for (const row of model.regressions) lines.push(`- ${row.task}, ${row.seed ? `${row.seed}, ` : ""}run ${row.run} — ${row.failed.join(", ")}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}
