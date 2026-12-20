#!/usr/bin/env node
/** Exercise resume and configuration changes with the model boundary stubbed. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-checkpoint-test-")));
const program = join(root, "dist", "bench.js");
const results = join(root, "results");
const trace = join(root, "calls");
const run = (...args) => spawnSync(process.execPath, [program, ...args], {
	encoding: "utf8", timeout: 30_000, env: { ...process.env, INHOUSE_RUNTIME: root, INHOUSE_TEST_CALLS: trace, HOME: root, USERPROFILE: root, APPDATA: root },
});
try {
	// Stub external processes. Keep the real CLI, measurement, hashing, scoring and file handling.
	await build({
		entryPoints: ["src/core/bench.ts"], outfile: program, bundle: true, format: "cjs", platform: "node",
		plugins: [{
			name: "stop-on-the-second-prompt",
			setup(builder) {
				builder.onLoad({ filter: /[/\\]core[/\\]artifact-check\.ts$/ }, () => ({ contents: "export function inspectDocuments() { return {}; }" }));
				builder.onLoad({ filter: /[/\\]core[/\\]supervisor\.ts$/ }, () => ({ contents: `
					import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
					import { join } from "node:path";
					export class Supervisor {
						status = { phase: "ready" };
						constructor(options) { this.options = options; }
						async start() {}
						chats() { return { foreground: "active", chats: [] }; }
						async newChat() {}
						setWeb(enabled) { if (enabled) throw new Error("Expected local mode"); }
						async prompt(id, message) {
							const file = process.env.INHOUSE_TEST_CALLS;
							appendFileSync(file, message + "\\n");
							if (process.env.INHOUSE_TRIAL_TRACE) {
								const log = process.env.INHOUSE_TRIAL_TRACE;
								appendFileSync(log, this.options.node.env.INHOUSE_BENCH_RELATIVE_CWD ? "candidate\\n" : "baseline\\n");
								if (readFileSync(log, "utf8") === "baseline\\ncandidate\\n") {
									process.emit("SIGINT");
									return;
								}
							}
							if (message === "runtime-loss" && !readFileSync(file, "utf8").includes("runtime-loss\\nruntime-loss\\n")) {
								unlinkSync(join(this.options.runtimeDir, "llama", "VERSION"));
								this.options.onAgentEvent(id, { type: "desk_stopped" });
								return;
							}
							if (message === "relative" && this.options.node.env.INHOUSE_BENCH_RELATIVE_CWD !== "1") {
								throw new Error("Expected the relative prompt label override");
							}
							if (readFileSync(file, "utf8") === "one\\ntwo\\n") {
								process.emit("SIGINT");
								return;
							}
							this.options.onAgentEvent(id, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: message } });
							this.options.onAgentEvent(id, { type: "agent_settled" });
						}
						async shutdown() {}
					}
				` }));
			},
		}],
	});
	for (const folder of ["llama", "agent/extensions", "workspace"]) mkdirSync(join(root, folder), { recursive: true });
	writeFileSync(join(root, "llama", "VERSION"), "stub");
	const setTasks = (...ids) => writeFileSync(join(root, "tasks.json"), JSON.stringify({
		tasks: ids.map((id) => ({ id, title: id, prompt: id, checks: [{ exact: id }, { changed: [] }] })),
	}));
	setTasks("one", "two");
	const args = ["--suite", root, "--models", "ling-3.0-tiny-q4", "--tools", "read,calculate", "--workspace-key", randomUUID(), "--out", results];
	const first = run(...args, "--label", "partial");
	assert.equal(first.status, 130, first.stderr);
	assert.match(first.stderr, /Resume with/);
	const pathFor = (label) => join(results, readdirSync(results).find((file) => file.endsWith(`-${label}.json`)));
	const report = pathFor("partial");
	const original = readFileSync(report, "utf8");
	assert.deepEqual(JSON.parse(original).results[0].outcomes.map((row) => row.task), ["one"]);
	const mismatch = run(...args, "--thinking", "off", "--resume", report);
	assert.notEqual(mismatch.status, 0);
	assert.match(mismatch.stderr, /Cannot resume/);
	const differentFolder = run(...args.map((value, i) => args[i - 1] === "--workspace-key" ? randomUUID() : value), "--resume", report);
	assert.equal(differentFolder.status, 1);
	assert.match(differentFolder.stderr, /different fixed workspace/);
	const second = run(...args, "--resume", report, "--label", "finished");
	assert.equal(second.status, 0, second.stderr);
	const finished = JSON.parse(readFileSync(pathFor("finished"), "utf8"));
	assert.equal(finished.workspaceHash, JSON.parse(original).workspaceHash);
	assert.deepEqual(finished.results[0].outcomes.map((row) => [row.task, row.passed]), [["one", true], ["two", true]]);
	assert.equal(finished.results[0].resumed, 1);
	assert.equal(readFileSync(report, "utf8"), original);
	assert.equal(readFileSync(trace, "utf8"), "one\ntwo\ntwo\n");
	console.log("PASS CLI stops cleanly, rejects configuration drift, resumes only unfinished attempts and preserves its input");

	const stale = run(...args, "--relative-cwd");
	assert.equal(stale.status, 1);
	assert.match(stale.stderr, /lacks --relative-cwd support/);
	writeFileSync(join(root, "agent", "extensions", "prompt-end.ts"), "// INHOUSE_BENCH_RELATIVE_CWD");
	setTasks("relative", "runtime-loss", "last");
	const lost = run(...args, "--relative-cwd", "--label", "lost");
	assert.equal(lost.status, 1);
	assert.match(lost.stderr, /runtime disappeared during runtime-loss/);
	const checkpoint = pathFor("lost");
	const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
	assert.equal(saved.tuning.relativeCwd, true);
	assert.deepEqual(saved.results[0].outcomes.map((row) => [row.task, row.passed]), [["relative", true]]);
	assert.equal(readdirSync(results).some((file) => file.endsWith("-lost.md")), false);
	writeFileSync(join(root, "llama", "VERSION"), "stub");
	const recovered = run(...args, "--relative-cwd", "--resume", checkpoint, "--label", "recovered");
	assert.equal(recovered.status, 0, recovered.stderr);
	const model = JSON.parse(readFileSync(pathFor("recovered"), "utf8")).results[0];
	assert.equal(model.resumed, 1);
	assert.deepEqual(model.outcomes.map((row) => [row.task, row.passed]), [["relative", true], ["runtime-loss", true], ["last", true]]);
	assert.match(readFileSync(trace, "utf8"), /relative\nruntime-loss\nruntime-loss\nlast\n$/);
	console.log("PASS CLI checks the prompt override and preserves the last real attempt when the runtime disappears");

	mkdirSync(join(root, "bench", "exports"), { recursive: true });
	writeFileSync(join(root, "bench", "exports", "probe.py"), "# external document reader stub");
	const trialDir = join(root, "trial results");
	const sequence = join(root, "sequence");
	const trial = (...options) => spawnSync(process.execPath, [
		"--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", resolve("scripts/bench-trial.mjs"),
		"--exports", "--models", "ling-3.0-tiny-q4", "--tasks", "word-table", "--seeds", "17:7,91:13", ...options,
	], { cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, INHOUSE_RUNTIME: root,
		INHOUSE_TEST_CALLS: trace, INHOUSE_TRIAL_TRACE: sequence, HOME: root, APPDATA: root, USERPROFILE: root } });
	const invalid = trial("--temperature", "3", "--out", trialDir);
	assert.match(invalid.stderr, /Temperature must be/);
	assert.match(trial("--out", trialDir).stderr, /Specify a change/);
	assert.equal(readdirSync(root).includes("sequence"), false);
	const start = trial("--relative-cwd", "--out", trialDir);
	assert.equal(start.status, 130, start.stderr);
	assert.match(start.stderr, /Trial stopped/);
	assert.equal(readFileSync(sequence, "utf8"), "baseline\ncandidate\n");
	assert.match(trial("--relative-cwd", "--out", trialDir).stderr, /Choose a new/);
	assert.match(trial("--relative-cwd", "--timeout", "2", "--resume", trialDir).stderr, /Cannot resume/);
	const finish = trial("--relative-cwd", "--resume", trialDir);
	assert.equal(finish.status, 0, finish.stderr);
	assert.match(finish.stdout, /Keeping baseline/);
	assert.match(finish.stdout, /Resuming candidate/);
	assert.equal(readFileSync(sequence, "utf8"), "baseline\ncandidate\ncandidate\ncandidate\nbaseline\n");
	const dashboard = readFileSync(join(trialDir, "comparison.html"), "utf8");
	assert.match(dashboard, /Seed 17 · sampling 7/);
	assert.match(dashboard, /Seed 91 · sampling 13/);
	assert.match(trial("--relative-cwd", "--resume", trialDir).stderr, /already completed/);
	console.log("PASS paired trial validates before inference, skips completed work, alternates order and renders held-out results");
} finally {
	rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
