#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { dashboard } from "../src/core/dashboard.ts";
import { compare, comparisonReport } from "../src/core/comparison.ts";

const [from, to, ...options] = process.argv.slice(2);
try {
	if (!from || !to) throw new Error("Usage: npm run bench:compare -- baseline.json candidate.json [--model ID] [--allow-context] [--json] [--html report.html] [--fail-on-regression]");
	let model;
	let json = false;
	let html;
	let allowContext = false;
	let fail = false;
	while (options.length) {
		const option = options.shift();
		if (option === "--model" && options.length) model = options.shift();
		else if (option === "--allow-context") allowContext = true;
		else if (option === "--json") json = true;
		else if (option === "--html" && options.length && !html) {
			html = options.shift();
			if (extname(html).toLowerCase() !== ".html") throw new Error("--html requires a new .html filename.");
		}
		else if (option === "--fail-on-regression") fail = true;
		else throw new Error(`Invalid comparison option ${option}.`);
	}
	const before = JSON.parse(readFileSync(from, "utf8"));
	const after = JSON.parse(readFileSync(to, "utf8"));
	const results = compare(before, after, { model, allowContext });
	if (html) {
		writeFileSync(html, dashboard(before, after, results), { flag: "wx", mode: 0o600 });
		console.error(`Saved comparison to ${html}`);
	}
	console.log(json ? JSON.stringify(results, null, 2) : comparisonReport(before, after, results));
	if (fail && results.some((model) => model.losses)) process.exitCode = 1;
} catch (error) {
	console.error(error.message);
	process.exitCode = 2;
}
