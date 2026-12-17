#!/usr/bin/env node
/** Deterministic checks of the challenge generator and grader. Does not load a model. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { challenge } from "../bench/hard/suite.ts";
import { compare, comparisonReport } from "../src/core/comparison.ts";
import { changes, describe, errorKind, filesIn, fingerprint, fixturePath, holds } from "../src/core/evaluation.ts";
import { fixedWorkspace, resumeExperiment } from "../src/core/experiment.ts";
import { explainJson, jsonIssue } from "../src/core/json-check.ts";
import { Measurement } from "../src/core/measurement.ts";
import { percentile, report } from "../src/core/report.ts";

const workspace = mkdtempSync(join(tmpdir(), "inhouse-rubric-"));
try {
	const one = fixedWorkspace(workspace, "matched");
	writeFileSync(join(one.path, "sentinel"), "untouched");
	assert.throws(() => fixedWorkspace(workspace, "matched"), /already in use/);
	assert.equal(readFileSync(join(one.path, "sentinel"), "utf8"), "untouched");
	one.remove();
	const two = fixedWorkspace(workspace, "matched");
	assert.equal(one.path, two.path);
	assert.equal(filesIn(two.path).size, 0);
	two.remove();
	console.log("PASS matched workspace names, isolation and existing-folder protection");
	const a = challenge(17);
	assert.equal(a.tasks.length, 20);
	assert.equal(new Set(a.tasks.map((task) => task.id)).size, a.tasks.length);
	assert.equal(fingerprint(a), fingerprint(challenge(17)));
	assert.notEqual(fingerprint(a), fingerprint(challenge(18)));
	assert.equal(fingerprint({ x: 1, y: 2 }), fingerprint({ y: 2, x: 1 }));
	for (const seed of [0, 1, 17, 91, 4294967295]) {
		const suite = challenge(seed);
		for (const task of suite.tasks) {
			assert.ok(task.checks.some((check) => "changed" in check));
			for (const check of task.checks) assert.ok(describe(check));
			for (const name of task.attach ?? []) assert.ok(name in suite.fixtures || /\.(xlsx|pdf)$/.test(name));
		}
		const records = suite.fixtures["operations/log.txt"].split("\n");
		const { lead, room, lines } = suite.tasks.find((task) => task.id === "deep-retrieval").checks[0].json;
		assert.equal(records.length, 8000);
		assert.ok(records[lines[0] - 1].includes(`SIGNED | primary:`));
		assert.ok(records[lines[0] - 1].endsWith(`standby: ${lead}`));
		assert.ok(records[lines[1] - 1].endsWith(`Room ${room}.`));
		const totals = suite.tasks.find((task) => task.id === "ledger").checks[0].json;
		const entries = suite.fixtures["ledger/entries.csv"].split("\n").slice(1).map((line) => line.split(","));
		const latest = entries.filter(([id, rev]) => !entries.some(([i, r]) => i === id && +r > +rev));
		const found = { North: 0, South: 0, postedCount: 0 };
		for (const [, , department, currency, amount, state] of latest) {
			if (state !== "posted") continue;
			found[department] += Number(amount) * (currency === "EUR" ? 1.25 : 1);
			found.postedCount++;
		}
		assert.deepEqual(totals, found);
	}
	console.log("PASS replayable fixtures, distinct seeds, source locations and independent ledger totals");

	const ev = { reply: '{"x":12,"y":7}', workspace, tools: [], changed: [] };
	const json = { y: 7, x: 12 };
	assert.ok(holds({ json }, ev));
	for (const reply of ['{"x":7,"y":12}', '{"x":"12","y":7}', '{"x":12,"y":7,"z":8}', 'answer 12 7', '']) {
		assert.ok(!holds({ json }, { ...ev, reply }));
	}
	const fenced = `\`\`\`json\n${ev.reply}\n\`\`\``;
	assert.ok(holds({ json }, { ...ev, reply: fenced }));
	assert.equal(jsonIssue(json, ev.reply), undefined);
	assert.equal(jsonIssue(json, fenced), undefined);
	assert.equal(jsonIssue(json, fenced, "terms.json").kind, "wrapped");
	assert.equal(jsonIssue(json, `Here it is.\n${fenced}`).kind, "wrapped");
	assert.equal(jsonIssue(json, `${ev.reply} or ${ev.reply}`).kind, "invalid");
	assert.equal(jsonIssue(json, undefined).kind, "empty");
	assert.equal(jsonIssue(json, '{"x":1,"y":7}').kind, "value");
	assert.deepEqual(jsonIssue(json, '{"x":"12","y":7}').wrongType, ["x"]);
	const issue = jsonIssue(json, 'Answer {"x":1,"z":7}');
	assert.equal(issue.kind, "fields");
	assert.deepEqual(issue.missing, ["y"]);
	assert.deepEqual(issue.extra, ["z"]);
	assert.match(explainJson(issue), /extra text.*missing y.*unexpected z.*wrong value for x/);
	assert.equal(holds({ json }, { ...ev, reply: `Here it is.\n${fenced}` }), false);
	console.log("PASS JSON diagnostics distinguish prose, missing keys, incorrect types and wrong values without changing the grade");
	const path = "terms.json";
	writeFileSync(join(workspace, path), fenced);
	assert.ok(!holds({ json, path }, ev));
	const before = filesIn(workspace);
	writeFileSync(join(workspace, path), ev.reply);
	assert.ok(holds({ json, path }, ev));
	writeFileSync(join(workspace, "extra.txt"), "unexpected");
	const changed = changes(before, filesIn(workspace));
	assert.deepEqual(changed, ["extra.txt", path]);
	assert.ok(!holds({ changed: [path] }, { ...ev, changed }));
	assert.throws(() => fixturePath(workspace, ".."));
	assert.throws(() => fixturePath(workspace, join(workspace, "file")));
	assert.equal(errorKind("The user chose not to replace the existing file."), "denied");
	assert.equal(errorKind("no such file"), "missing");
	assert.equal(errorKind("too many steps"), "budget");
	console.log("PASS strict JSON, incomplete work, destructive side effects and refusal classification");

	const select = new Measurement(workspace);
	select.startTurn();
	select.record({ type: "tool_execution_start", toolName: "ask", toolCallId: "pick", args: { options: ["Master", "Amendment A"] } });
	select.record({ type: "tool_execution_end", toolName: "ask", toolCallId: "pick", isError: false, result: {} });
	const round = { ...ev, replies: ["READY", "Good"], tools: [
		...select.tools,
		{ name: "write", path: "out/brief.txt", turn: 1, isError: true },
		{ name: "read", path: "a.txt", turn: 2, isError: false },
	] };
	assert.ok(holds({ firstCall: "ask" }, round));
	assert.ok(!holds({ firstCall: "read", path: "a.txt" }, round));
	assert.ok(holds({ offered: ["Amendment A", "Master"] }, round));
	assert.ok(!holds({ offered: ["Amendment A", "Master", "Draft"] }, round));
	assert.ok(holds({ firstExact: "READY" }, round));
	assert.ok(!holds({ firstExact: "ready" }, round));
	assert.ok(!holds({ firstReply: "READY" }, { ...round, replies: ["READY"] }));
	assert.ok(holds({ firstReply: "^ready" }, round));
	assert.ok(holds({ read: "a.txt", turn: 2 }, round));
	assert.ok(!holds({ read: "a.txt", turn: 1 }, round));
	assert.ok(holds({ calls: "write", turn: 1, path: "out/brief.txt", count: 1 }, round));
	assert.ok(!holds({ calls: "write", turn: 2, count: 1 }, round));
	const handoff = a.tasks.find((task) => task.id === "long-handoff");
	assert.ok(handoff.reopen);
	const { lead, room } = handoff.checks.find((c) => c.json).json;
	for (const check of handoff.checks.filter((c) => c.firstReply)) {
		assert.ok(holds(check, { ...round, replies: [`${lead} in room ${room}`, "Done"] }));
		assert.ok(!holds(check, { ...round, replies: ["unknown", "Done"] }));
	}
	console.log("PASS required choices, step order, first replies and turn-specific evidence");

	const m = new Measurement(workspace);
	m.startTurn();
	const start = { type: "tool_execution_start", toolName: "read", toolCallId: "a", args: { path: join(workspace, path) } };
	const end = { type: "tool_execution_end", toolCallId: "a", isError: false, durationMs: 123, result: {} };
	m.record(start);
	m.record({ ...end, toolCallId: "other" });
	m.record({ ...end, toolName: "write" });
	assert.ok(!holds({ tool: "read" }, { ...ev, tools: m.tools }));
	m.record(end);
	m.record({ ...start, toolCallId: "b" });
	m.record({ ...end, toolCallId: "b", isError: true, result: { content: [{ type: "text", text: "no such file" }] } });
	assert.ok(holds({ read: path }, { ...ev, tools: m.tools }));
	m.startTurn();
	m.record(start);
	assert.ok(!holds({ followUpAvoid: path }, { ...ev, tools: m.tools }));
	m.record({ type: "message_end", message: { role: "assistant", usage: { input: 40, output: 3 }, stopReason: "length" } });
	const metrics = m.metrics();
	const resolved = new Measurement(workspace);
	resolved.startTurn();
	resolved.record({ ...start, args: { file_path: "other.json" } }, 5);
	resolved.record({ ...end, durationMs: undefined, result: { details: { path: join(workspace, path) } } }, 38);
	assert.equal(resolved.tools[0].path, path);
	assert.equal(resolved.tools[0].durationMs, 33);
	resolved.record({ ...start, args: { file_path: path } });
	assert.equal(resolved.tools[1].path, path);
	assert.equal(metrics.repeatedCalls, 1);
	assert.equal(metrics.providerTurns, 1);
	assert.equal(metrics.outputTokens, 3);
	assert.equal(metrics.cuts, 1);
	assert.equal(metrics.trace[1].errorKind, "missing");
	assert.equal(metrics.trace[0].path, path);
	assert.ok(!JSON.stringify(metrics.trace).includes(workspace));
	m.record({ type: "message_start", message: { role: "assistant" } }, 100);
	m.record({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "test thought" } }, 130);
	m.record({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<tool_" } }, 150);
	m.record({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "call>" } }, 170);
	m.record({ type: "message_end", message: { role: "assistant", stopReason: "length" } }, 190);
	m.record({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }, 220);
	assert.equal(m.metrics().malformedCalls, 1);
	assert.equal(m.generations[1].firstTokenMs, 30);
	assert.equal(m.generations[1].elapsedMs, 90);
	assert.equal(m.generations[1].thinkingChars, 12);
	assert.ok(!JSON.stringify(m.metrics()).includes("test thought"));
	console.log("PASS per-turn duplicates, tool pairing, truncated output, and timing without storing thoughts");

	function experiment(label, ...scores) {
		return {
			suite: "hard-v1", seed: 17, suiteHash: "v1", harnessHash: label, tasks: ["task"], runs: 3, label,
			platform: "darwin", arch: "arm64", engine: "local", memoryGiB: 16, timeoutSeconds: 360,
			results: [{ id: "tiny", weights: "sha", contextWindow: 8192, name: "Tiny", outcomes: scores.map(([passed, seconds], i) => ({
				...metrics, task: "task", checks: 2, met: passed ? 2 : 1, run: i + 1, passed, seconds, failed: passed ? [] : ["incorrect answer"],
			})) }],
		};
	}
	const baseline = experiment("before", [true, 10], [false, 10], [true, 50]);
	const candidate = experiment("after", [true, 13], [true, 5], [false, 1]);
	const result = compare(baseline, candidate);
	assert.equal(result[0].wins, 1);
	assert.equal(result[0].losses, 1);
	assert.equal(result[0].successDeltaSeconds, 3);
	assert.match(comparisonReport(baseline, candidate, result), /Newly missed checks/);
	assert.match(report(candidate), /incorrect answer/);
	assert.equal(percentile([5, 2, 3, 1], 0.5), 2.5);
	for (const patch of [{ seed: 42 }, { scoringVersion: 2 }, { runs: 2 }, { tasks: ["other"] }, { suiteHash: "v2" }, { contextOverride: 4096 }, { engine: "different" }]) {
		assert.throws(() => compare(baseline, { ...candidate, ...patch }));
	}
	const partial = structuredClone(candidate);
	partial.results[0].outcomes.pop();
	assert.throws(() => compare(baseline, partial), /Incomplete/);
	const duplicate = structuredClone(candidate);
	duplicate.results[0].outcomes[1].run = 1;
	assert.throws(() => compare(baseline, duplicate), /duplicate/);
	const invalid = structuredClone(candidate);
	invalid.results[0].outcomes[0].met = 0;
	assert.throws(() => compare(baseline, invalid), /Unexpected/);
	assert.throws(() => compare(baseline, { ...candidate, results: [{ ...candidate.results[0], skipped: "skip" }, ...candidate.results] }), /duplicate/);
	console.log("PASS paired comparisons, successful-run latency, and rejection of inconsistent inputs");

	const active = { ...candidate, tuning: { thinking: "default", tools: undefined }, results: candidate.results.map((model) => ({ ...model, outcomes: [] })) };
	const saved = JSON.parse(JSON.stringify({ ...partial, tuning: active.tuning }));
	const counts = new Map([["task", 2]]);
	const restored = resumeExperiment(active, saved, counts);
	assert.equal(restored[0].resumed, 2);
	assert.deepEqual(restored[0].outcomes, saved.results[0].outcomes);
	restored[0].outcomes.push(candidate.results[0].outcomes.at(-1));
	assert.equal(saved.results[0].outcomes.length, 2);
	assert.equal(active.results[0].outcomes.length, 0);
	assert.match(report({ ...active, results: restored }), /reused from checkpoint/);
	for (const patch of [{ seed: 999 }, { tasks: ["unrelated"] }, { harnessHash: "another" }, { suiteHash: "changed" },
		{ timeoutSeconds: 1 }, { results: [] }, { tuning: { thinking: "default", tools: ["read"] } }]) {
		assert.throws(() => resumeExperiment(active, { ...saved, ...patch }, counts), /Cannot resume/);
	}
	const altered = structuredClone(saved);
	altered.results[0].weights = "unknown";
	assert.throws(() => resumeExperiment(active, altered, counts), /weights/);
	assert.throws(() => resumeExperiment(active, saved, new Map([["task", 3]])), /Invalid checkpoint/);
	saved.results[0].outcomes.reverse();
	assert.throws(() => resumeExperiment(active, saved, counts), /Invalid checkpoint/);
	console.log("PASS resume reuses complete attempts only and rejects changed settings, workloads, weights and gaps");

	const first = join(workspace, "baseline.json");
	const second = join(workspace, "candidate.json");
	const page = join(workspace, "comparison.html");
	candidate.label = "<img src=x onerror=alert(1)>";
	candidate.results[0].outcomes[2].failed.push("no files changed", "</script><script>broken()</script>");
	candidate.results[0].outcomes[2].reply = "PRIVATE_REPLY";
	writeFileSync(first, JSON.stringify(baseline));
	writeFileSync(second, JSON.stringify(candidate));
	const exportPage = () => execFileSync(process.execPath, [
		"--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/compare-bench.mjs", first, second, "--html", page, "--json",
	], { stdio: "pipe", encoding: "utf8" });
	assert.equal(JSON.parse(exportPage())[0].after.fileMismatches, 1);
	const rendered = readFileSync(page, "utf8");
	assert.match(rendered, /data-flags="lost won files"/);
	assert.match(rendered, /&lt;img src=x/);
	assert.match(rendered, /incorrect answer/);
	assert.doesNotMatch(rendered, /PRIVATE_REPLY|<img|<script>broken/);
	assert.throws(exportPage, /EEXIST/);
	assert.equal(readFileSync(page, "utf8"), rendered);
	console.log("PASS offline comparison report escapes labels and failed checks, omits replies, and never overwrites files");
} finally {
	rmSync(workspace, { recursive: true, force: true });
}
