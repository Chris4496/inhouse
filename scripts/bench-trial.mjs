#!/usr/bin/env node
/** Run a stock harness and one candidate in alternating order. Each child gets a fresh runtime process. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { compare, comparisonReport } from "../src/core/comparison.ts";
import { dashboard } from "../src/core/dashboard.ts";
import { fingerprint } from "../src/core/evaluation.ts";
import { resumeExperiment } from "../src/core/experiment.ts";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (path, content) => writeFileSync(path, content, { flag: "wx", mode: 0o600 });
const program = resolve("dist", "bench.js");
const shared = ["models", "tasks", "timeout", "workspace-key"];
const candidate = ["instructions", "thinking", "temperature", "tools", "max-output", "max-continuations", "relative-cwd"];

function parse() {
	const options = {};
	for (const key of [...shared, ...candidate, "label", "seeds", "out", "resume", "hard", "exports"]) {
		options[key] = { type: ["relative-cwd", "hard", "exports"].includes(key) ? "boolean" : "string" };
	}
	const { values } = parseArgs({ options });
	if (!values.models || !values.seeds || !!values.out === !!values.resume || (values.hard && values.exports)) {
		throw new Error("Usage: npm run bench:trial -- --hard|--exports --models ID --seeds 17:7,91:13 --out NEW_DIR [candidate options]. Use --resume DIR in place of --out DIR to continue.");
	}
	const dir = resolve(values.out ?? values.resume);
	const seeds = values.seeds.split(",").map((item) => {
		if (!/^\d+:\d+$/.test(item)) throw new Error("Use comma-separated fixture:sampling pairs, for example 17:7,91:13.");
		return item.split(":").map(Number);
	});
	if (new Set(seeds.map(String)).size !== seeds.length) throw new Error("Use distinct fixture and sampling seed combinations.");
	values["workspace-key"] ??= fingerprint(dir);
	const args = (names) => names.flatMap((key) => values[key] === undefined ? [] :
		values[key] === true ? [`--${key}`] : [`--${key}`, values[key]]);
	const common = [values.exports ? "--exports" : "--hard", ...args(shared)];
	return { dir, seeds, common, changes: args(candidate), label: values.label ?? "candidate", resume: !!values.resume };
}

function prepare(args, folder) {
	const result = spawnSync(process.execPath, [program, ...args, "--plan"], { encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr || "Could not prepare benchmark inputs.");
	const { meta, checks } = JSON.parse(result.stdout);
	return { args: [...args, "--out", folder], folder, meta, checks: new Map(checks) };
}

function checkpoint(step) {
	const { folder, meta, checks } = step;
	if (!existsSync(folder)) return;
	const last = readdirSync(folder).filter((file) => file.endsWith(".json")).sort().at(-1);
	if (!last) return;
	const path = join(folder, last);
	const report = read(path);
	const models = resumeExperiment(meta, report, checks);
	const complete = models.every((model) => model.outcomes.length === meta.tasks.length * meta.runs);
	return { path, report, complete };
}

function execute(step, dir) {
	const prior = checkpoint(step);
	const name = `${step.meta.label} · fixture ${step.meta.seed} · sampling ${step.meta.tuning.samplingSeed}`;
	if (prior?.complete) {
		console.log(`Keeping ${name}`);
		return prior.report;
	}
	console.log(`${prior ? "Resuming" : "Starting"} ${name}`);
	const extra = prior ? ["--resume", prior.path] : [];
	const child = spawnSync(process.execPath, [program, ...step.args, ...extra], { stdio: "inherit" });
	if (child.error) throw child.error;
	if (child.status !== 0) {
		process.exitCode = child.status || (child.signal === "SIGINT" ? 130 : 1);
		throw new Error(`Trial stopped. Repeat the same command with --resume "${dir}" in place of --out.`);
	}
	const saved = checkpoint(step);
	if (!saved?.complete) throw new Error(`Incomplete ${name}. Check the selected models and resume with --resume "${dir}".`);
	return saved.report;
}

function main() {
	const { dir, seeds, common, changes, label, resume } = parse();
	const plan = join(dir, "plan.json");
	const html = join(dir, "comparison.html");
	if (resume && !existsSync(plan)) throw new Error("Expected an existing trial directory with plan.json.");
	if (!resume && existsSync(dir)) throw new Error("Choose a new --out directory or resume an existing trial with --resume.");
	if (existsSync(html)) throw new Error(`Trial already completed. See ${html}`);
	// Use the real CLI to resolve options, fixture hashes, model weights and context before the first long run.
	const pairs = seeds.map(([fixture, sampling], i) => {
		const args = [...common, "--seed", String(fixture), "--sampling-seed", String(sampling)];
		const before = prepare([...args, "--label", "baseline"], join(dir, `${i + 1}-baseline`));
		const after = prepare([...args, "--label", label, ...changes], join(dir, `${i + 1}-candidate`));
		if (isDeepStrictEqual(before.meta.tuning, after.meta.tuning)) throw new Error("Specify a change to test, such as --relative-cwd or --instructions FILE.");
		return { before, after };
	});
	const sequence = pairs.flatMap(({ before, after }, i) => i % 2 ? [after, before] : [before, after]);
	const settings = sequence.map(({ meta }) => ({ ...meta, promptDate: undefined }));
	const manifest = JSON.stringify(settings, null, 2);
	if (resume) {
		if (!isDeepStrictEqual(read(plan), JSON.parse(manifest))) throw new Error("Cannot resume with different trial inputs, harness or settings.");
	} else {
		mkdirSync(dirname(dir), { recursive: true });
		mkdirSync(dir, { mode: 0o700 });
		save(plan, manifest);
	}
	for (const step of sequence) step.report = execute(step, dir);
	const [{ before, after }, ...additional] = pairs.map((pair) => ({ before: pair.before.report, after: pair.after.report }));
	const results = compare(before, after, { additional });
	save(html, dashboard(before, after, results));
	console.log(comparisonReport(before, after, results));
	console.log(`Saved comparison to ${html}`);
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode ||= 1;
}
