import { explainJson, type JsonIssue } from "./json-check.ts";
import type { Measurement } from "./measurement.ts";

export type Outcome = ReturnType<Measurement["metrics"]> & {
	task: string;
	category: string;
	run: number;
	passed: boolean;
	failed: string[];
	jsonIssues?: JsonIssue[];
	checks: number;
	met: number;
	changed: string[];
};

export interface ModelResult {
	id: string;
	name: string;
	weights: string;
	contextWindow: number;
	loadSeconds?: number;
	resumed?: number;
	skipped?: string;
	outcomes: Outcome[];
}

export function percentile(numbers: number[], fraction: number): number | undefined {
	const sorted = [...numbers].sort((a, b) => a - b);
	const index = (sorted.length - 1) * fraction;
	const low = sorted[Math.floor(index)];
	const high = sorted[Math.ceil(index)];
	if (low === undefined || high === undefined) return undefined;
	return low + (high - low) * (index - Math.floor(index));
}

export function workload({ tasks, runs }: { tasks: string[]; runs: number }) {
	return `${tasks.length} task${tasks.length === 1 ? "" : "s"} × ${runs} run${runs === 1 ? "" : "s"}`;
}

/** Older reports did not record extraction notes. An unknown count is different from zero. */
export function readsWithNotes(items: Outcome[]) {
	if (items.some((item) => !Number.isSafeInteger(item.readsWithNotes))) return undefined;
	return items.reduce((sum, item) => sum + item.readsWithNotes, 0);
}

export function report(meta: { suite: string; runs: number; tasks: string[]; results: ModelResult[]; label: string; seed?: number; memoryGiB: number; tuning?: Record<string, unknown> }) {
	const { suite, tasks, results, runs, label, seed, memoryGiB } = meta;
	const lines = [`# Inhouse benchmark · ${suite}`, "", `${label} · ${workload(meta)} · ${memoryGiB} GiB${seed !== undefined ? ` · seed ${seed}` : ""}`, ""];
	if (meta.tuning) lines.push(`Inference ${JSON.stringify(meta.tuning)}`, "");
	for (const entry of results.filter((model) => model.skipped)) lines.push(`${entry.name} skipped (${entry.skipped})`, "");
	const ran = results.filter((model) => model.outcomes.length);
	const columns = (values: string[]) => lines.push(`| ${values.join(" | ")} |`);
	const header = (title: string) => {
		columns([title, ...ran.map((model) => model.name)]);
		columns(["---", ...ran.map(() => "---")]);
	};
	const row = (title: string, metric: (outcomes: Outcome[], model: ModelResult) => string) =>
		columns([title, ...ran.map((model) => metric(model.outcomes, model))]);
	const number = (value?: number, suffix = "") => value === undefined ? "—" : `${value.toFixed(1)}${suffix}`;
	const stats = (list: Outcome[], get: (item: Outcome) => number | undefined, suffix = "", fraction = 0.5) =>
		number(percentile(list.flatMap((item) => get(item) ?? []), fraction), suffix);
	const sum = (list: Outcome[], get: (item: Outcome) => number) => list.reduce((total, item) => total + get(item), 0);
	const passes = (list: Outcome[]) => `${list.filter((item) => item.passed).length}/${list.length}`;
	header("Metric");
	row("Attempts passed", passes);
	if (ran.some((model) => model.resumed)) row("Attempts reused from checkpoint", (_, model) => String(model.resumed ?? 0));
	if (runs > 1) {
		const solved = (items: Outcome[], condition: (count: number) => boolean) => {
			const perTask = tasks.map((name) => items.filter((item) => item.task === name && item.passed).length);
			return `${perTask.filter(condition).length}/${perTask.length}`;
		};
		row("Tasks passed every run", (items) => solved(items, (count) => count === runs));
		row("Tasks with mixed outcomes", (items) => solved(items, (count) => count > 0 && count < runs));
		row("Tasks never passed", (items) => solved(items, (count) => count === 0));
	}
	row("Checks met", (items) => `${sum(items, (item) => item.met)}/${sum(items, (item) => item.checks)}`);
	row("Median task", (items) => stats(items, (item) => item.seconds, "s"));
	row("90th percentile task", (items) => stats(items, (item) => item.seconds, "s", 0.9));
	row("Total time per run", (items) => number(sum(items, (item) => item.seconds) / runs, "s"));
	row("Median first answer text", (items) => stats(items, (item) => item.firstWordSeconds, "s"));
	row("Median first text or thought", (items) => stats(items, (item) => item.firstTokenSeconds, "s"));
	row("Median input tokens", (items) => stats(items, (item) => item.inputTokens));
	row("Median output tokens", (items) => stats(items, (item) => item.outputTokens));
	row("Output tokens per second including tools", (items) => items.some((item) => item.outputTokens === undefined) ? "—" : number(sum(items, (item) => item.outputTokens ?? 0) / sum(items, (item) => item.seconds)));
	row("Median model turns", (items) => stats(items, (item) => item.providerTurns));
	row("Median tool calls", (items) => stats(items, (item) => item.toolCalls));
	row("Repeated calls", (items) => String(sum(items, (item) => item.repeatedCalls)));
	row("Failed or declined calls", (items) => String(sum(items, (item) => item.toolErrors)));
	if (ran.some((model) => readsWithNotes(model.outcomes) !== undefined)) {
		row("Reads with extraction notes", (items) => String(readsWithNotes(items) ?? "—"));
	}
	row("Missing or unexpected workspace changes", (items) => String(items.filter((item) =>
		item.failed.some((reason) => reason === "no files changed" || reason.startsWith("only changed "))).length));
	row("Length cutoffs", (items) => String(sum(items, (item) => item.cuts)));
	row("Provider retries", (items) => String(sum(items, (item) => item.retries)));
	row("Context compactions", (items) => String(sum(items, (item) => item.compactions)));
	row("Raw tool tags in text", (items) => String(sum(items, (item) => item.malformedCalls)));
	row("Timed out", (items) => String(items.filter((item) => item.failed.includes("time budget exhausted")).length));
	if (ran.some((model) => model.outcomes.some((item) => item.jsonIssues))) {
		row("Correct JSON with unwanted text", (items) => String(items.filter((item) => item.jsonIssues?.some((issue) => issue.kind === "wrapped")).length));
		row("Incorrect JSON fields, types or values", (items) => String(items.filter((item) => item.jsonIssues?.some((issue) => ["fields", "type", "value"].includes(issue.kind))).length));
		row("Missing or invalid JSON", (items) => String(items.filter((item) => item.jsonIssues?.some((issue) => issue.kind === "empty" || issue.kind === "invalid")).length));
	}
	row("Time to load", (_, model) => number(model.loadSeconds, "s"));
	const categories = [...new Set(ran.flatMap((model) => model.outcomes.map((item) => item.category)).filter(Boolean))];
	if (categories.length > 1) {
		lines.push("", "## By category", "", "Strict passes, checks met and median task duration.", "");
		header("Category");
		for (const category of categories) {
			row(category, (items) => {
				const sample = items.filter((item) => item.category === category);
				const met = sum(sample, (item) => item.met);
				const checks = sum(sample, (item) => item.checks);
				return `${passes(sample)} · ${met}/${checks} · ${stats(sample, (item) => item.seconds, "s")}`;
			});
		}
	}
	lines.push("", "## By task", "", "Passes, median duration and median model turns. A dash means no measurement.", "");
	header("Task");
	for (const task of tasks) {
		row(task, (items) => {
			const sample = items.filter((item) => item.task === task);
			return `${passes(sample)} · ${stats(sample, (item) => item.seconds, "s")} · ${stats(sample, (item) => item.providerTurns)} turns`;
		});
	}
	const noted = ran.flatMap((model) => model.outcomes.filter((item) => item.readsWithNotes > 0).map((item) =>
		`- **${model.name}**, ${item.task}, run ${item.run} — ${item.readsWithNotes} read${item.readsWithNotes === 1 ? "" : "s"} with notes`));
	if (noted.length) lines.push("", "## Document extraction notes", "", ...noted);
	lines.push("", "## Unmet checks", "");
	const failures = ran.flatMap((model) => model.outcomes.filter((item) => !item.passed).map((item) =>
		`- **${model.name}**, ${item.task}, run ${item.run} — ${[...item.failed, ...(item.jsonIssues ?? []).map(explainJson)].join(" · ")}`));
	lines.push(...(failures.length ? failures : ["None."]));
	return `${lines.join("\n")}\n`;
}
