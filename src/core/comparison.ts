/** Paired comparisons keep slower successes separate from quick failures. */
import { type ModelResult, type Outcome, percentile } from "./report.ts";
import { type Experiment, indexOutcomes } from "./experiment.ts";
export type { Experiment } from "./experiment.ts";

type Pair = { before: Outcome; after: Outcome };

function summarize(rows: Outcome[]) {
	const total = (get: (r: Outcome) => number) => rows.reduce((sum, row) => sum + get(row), 0);
	const p = (get: (r: Outcome) => number | undefined, q = 0.5) =>
		percentile(rows.flatMap((row) => get(row) ?? []), q);
	return {
		passed: rows.filter((row) => row.passed).length, met: total((r) => r.met), checks: total((r) => r.checks),
		seconds: p((r) => r.seconds), p90: p((r) => r.seconds, 0.9), firstWord: p((r) => r.firstWordSeconds),
		turns: p((r) => r.providerTurns), calls: total((r) => r.toolCalls), errors: total((r) => r.toolErrors),
		repeats: total((r) => r.repeatedCalls), cuts: total((r) => r.cuts), retries: total((r) => r.retries),
		input: p((r) => r.inputTokens), output: p((r) => r.outputTokens),
		timeouts: rows.filter((r) => r.failed.includes("time budget exhausted")).length,
		fileMismatches: rows.filter((r) => r.failed.some((reason) => reason === "no files changed" || reason.startsWith("only changed "))).length,
	};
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

function models(run: Experiment) {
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

export function compare(before: Experiment, after: Experiment, options: { model?: string; allowContext?: boolean } = {}) {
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
			return { before: left, after: right };
		});
		return {
			id, context, ...stats(pairs),
			byTask: before.tasks.map((task) => ({ task, ...stats(pairs.filter((pair) => pair.before.task === task)) })),
			regressions: pairs.filter((p) => p.before.passed && !p.after.passed).map((p) => ({
				task: p.after.task, run: p.after.run, failed: p.after.failed,
			})),
		};
	});
}

export function environmentNotes(before: Experiment, after: Experiment) {
	const notes: string[] = [];
	if (before.workspaceHash && after.workspaceHash && before.workspaceHash !== after.workspaceHash) {
		notes.push("Temporary folder names differed in the prompts. Use the same --workspace-key across trials to control this.");
	}
	if (before.promptDate && after.promptDate && before.promptDate !== after.promptDate) notes.push("The runs started on different local dates.");
	if ([...before.results, ...after.results].some((model) => model.resumed)) notes.push("Some attempts came from checkpoints. Model cache state can differ after a restart.");
	return notes;
}

export function comparisonReport(before: Experiment, after: Experiment, results: ReturnType<typeof compare>) {
	const lines = [
		`# ${before.suite} · ${before.label} → ${after.label}`, "",
		`${before.tasks.length} tasks · ${before.runs} runs · ${before.seed === undefined ? "fixed fixtures" : `seed ${before.seed}`} · ${before.engine}`,
		`Harness ${before.harnessHash.slice(0, 12)} → ${after.harnessHash.slice(0, 12)}`, "",
		`Inference ${JSON.stringify(before.tuning ?? { thinking: "default" })} → ${JSON.stringify(after.tuning ?? { thinking: "default" })}`, "",
		"Each pair uses the same task and run number. Timing changes in the final column include only pairs that both passed. Negative means faster. Small samples can vary.", "",
	];
	for (const note of environmentNotes(before, after)) lines.push(`> ${note}`, "");
	const number = (n?: number) => n === undefined ? "—" : n.toFixed(1);
	const delta = (n?: number) => n === undefined ? "—" : `${n > 0 ? "+" : ""}${number(n)}s`;
	for (const model of results) {
		const a = model.before;
		const b = model.after;
		lines.push(
			`## ${model.id} · context ${model.context.join(" → ")}`, "",
			"| Metric | Baseline | Candidate |", "| --- | ---: | ---: |",
			`| Attempts passed | ${a.passed}/${model.n} | ${b.passed}/${model.n} |`,
			`| Checks met | ${a.met}/${a.checks} | ${b.met}/${b.checks} |`,
			`| Median seconds | ${number(a.seconds)} | ${number(b.seconds)} |`,
			`| 90th percentile seconds | ${number(a.p90)} | ${number(b.p90)} |`,
			`| Timed out | ${a.timeouts} | ${b.timeouts} |`,
			`| Missing or unexpected file changes | ${a.fileMismatches} | ${b.fileMismatches} |`,
			`| Median seconds to answer | ${number(a.firstWord)} | ${number(b.firstWord)} |`,
			`| Median model turns | ${number(a.turns)} | ${number(b.turns)} |`,
			`| Median input / output tokens | ${number(a.input)} / ${number(a.output)} | ${number(b.input)} / ${number(b.output)} |`,
			`| Tool calls / failures / repeats | ${a.calls} / ${a.errors} / ${a.repeats} | ${b.calls} / ${b.errors} / ${b.repeats} |`,
			`| Length cutoffs / provider retries | ${a.cuts} / ${a.retries} | ${b.cuts} / ${b.retries} |`, "",
			"| Task | Baseline passes | Candidate passes | Gained | Lost | Both passed | Median time change |",
			"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
		);
		for (const row of [{ ...model, task: "All" }, ...model.byTask]) {
			lines.push(`| ${row.task} | ${row.before.passed}/${row.n} | ${row.after.passed}/${row.n} | ${row.wins} | ${row.losses} | ${row.bothPassed} | ${delta(row.successDeltaSeconds)} |`);
		}
		if (model.regressions.length) {
			lines.push("", "### Newly missed checks", "");
			for (const row of model.regressions) lines.push(`- ${row.task}, run ${row.run} — ${row.failed.join(", ")}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}
