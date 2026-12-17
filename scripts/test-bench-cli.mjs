#!/usr/bin/env node
/** Run the CLI twice with the model boundary stubbed. No weights or runtime download needed. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-checkpoint-test-")));
const program = join(root, "bench.cjs");
const results = join(root, "results");
const trace = join(root, "calls");
const run = (...args) => spawnSync(process.execPath, [program, ...args], {
	encoding: "utf8", timeout: 30_000, env: { ...process.env, INHOUSE_RUNTIME: root, INHOUSE_TEST_CALLS: trace, HOME: root, USERPROFILE: root, APPDATA: root },
});
try {
	// Only a supervisor substitute is bundled. The CLI, measurement, hashing, scoring and
	// file handling are the same code that drives a live trial.
	await build({
		entryPoints: ["src/core/bench.ts"], outfile: program, bundle: true, format: "cjs", platform: "node",
		plugins: [{
			name: "stop-on-the-second-prompt",
			setup(builder) {
				builder.onLoad({ filter: /[/\\]core[/\\]supervisor\.ts$/ }, () => ({ contents: `
					import { appendFileSync, readFileSync } from "node:fs";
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
	writeFileSync(join(root, "tasks.json"), JSON.stringify({
		tasks: ["one", "two"].map((id) => ({ id, title: id, prompt: id, checks: [{ exact: id }, { changed: [] }] })),
	}));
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
	const second = run(...args, "--resume", report, "--label", "finished");
	assert.equal(second.status, 0, second.stderr);
	const finished = JSON.parse(readFileSync(pathFor("finished"), "utf8"));
	assert.equal(finished.workspaceHash, JSON.parse(original).workspaceHash);
	assert.deepEqual(finished.results[0].outcomes.map((row) => [row.task, row.passed]), [["one", true], ["two", true]]);
	assert.equal(finished.results[0].resumed, 1);
	assert.equal(readFileSync(report, "utf8"), original);
	assert.equal(readFileSync(trace, "utf8"), "one\ntwo\ntwo\n");
	console.log("PASS CLI stops cleanly, rejects configuration drift, resumes only unfinished attempts and preserves its input");
} finally {
	rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
