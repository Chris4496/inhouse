#!/usr/bin/env node
/** Render a completed local result again, without invoking a model or changing saved scores. */
import { readFileSync } from "node:fs";
import { indexOutcomes } from "../src/core/experiment.ts";
import { report } from "../src/core/report.ts";

const file = process.argv[2];
if (!file || process.argv.length !== 3) throw new Error("Usage: npm run bench:report -- path/to/experiment.json");
const run = JSON.parse(readFileSync(file, "utf8"));
if (!run.suiteHash || !run.results?.length || !run.tasks?.length) throw new Error("Expected an Inhouse benchmark report.");
if (!run.results.some((model) => !model.skipped)) throw new Error("No models ran in this experiment.");
for (const model of run.results) {
	if (!model.skipped) indexOutcomes(run, model);
}
if (!run.scoringVersion) console.log("Older results may lack some diagnostics. Saved scores are unchanged.\n");
console.log(report(run));
