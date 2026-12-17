#!/usr/bin/env node
/** Exercise the independent artifact grader on real, deliberately damaged and missing outputs. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exportsSuite } from "../bench/exports/suite.ts";
import { inspectDocuments } from "../src/core/artifact-check.ts";
import { describe, fingerprint, holds } from "../src/core/evaluation.ts";

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-export-grade-")));
const runtime = resolve(process.env.INHOUSE_RUNTIME ?? "build/runtime");
const python = join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
const write = (name, source) => {
	const draft = join(workspace, "draft.txt");
	writeFileSync(draft, source);
	execFileSync(python, ["-I", "-B", "-X", "utf8", resolve("agent/extensions/documents/export.py"), draft, join(workspace, name)], { timeout: 30_000 });
};

try {
	mkdirSync(join(workspace, "out"));
	const suite = exportsSuite(17);
	assert.equal(suite.tasks.length, 6);
	assert.equal(fingerprint(suite), fingerprint(exportsSuite(17)));
	assert.notEqual(fingerprint(suite), fingerprint(exportsSuite(91)));
	const { owner, approved, paid, units, price, due, code } = suite.facts;
	const table = `|Project|Owner|USD|\n|---|---|---|\n|Harbor|${owner}|${approved}|\n|Trail|Kim|640|`;
	const memo = `# Payment notice\n${code}\nDue ${due}\nBalance USD ${approved - paid}`;
	write("out/decisions.docx", `# Decisions\n${table}`);
	write("out/notice.docx", memo);
	write("out/notice.pdf", memo);
	write("out/balance.pdf", `${memo}\nOwner: ${owner}`);
	write("out/handoff.pptx", `# Handoff\n${code} · ${owner} · ${due}\n# Decisions\n${table}`);
	write("out/linked.xlsx", `# Actual\nApproved,Paid,Balance\n${approved},${paid},=A2-B2\n# Review\nBalance\n=Actual!C2`);
	write("out/costs.xlsx", `# Costs\nCode,Units,Price,Due,Total\n007,${units},$${price},${due},=B2*C2\n031,5,$16,2027-03-28,=B3*C3\nTotal,,,,=SUM(E2:E3)`);
	const checks = suite.tasks.flatMap((task) => task.checks.filter((check) => "document" in check));
	const artifacts = inspectDocuments(workspace, checks, python);
	const evidence = { artifacts, workspace, tools: [], reply: "Done.", changed: [] };
	for (const check of checks) assert.ok(holds(check, evidence), `${describe(check)}: ${JSON.stringify(artifacts[check.document])}`);
	assert.ok(!holds({ verified: "out/decisions.docx" }, evidence), "A valid document alone cannot manufacture a write receipt");
	console.log(`PASS ${checks.length} independent document checks for six export tasks`);

	// Preserve realistic-looking output while breaking the requested formula and the native table.
	write("out/costs.xlsx", `# Costs\nCode,Units,Price,Due,Total\n007,${units},$${price},${due},${units * price}`);
	write("out/decisions.docx", `# Decisions\nProject Owner USD\nHarbor ${owner} ${approved}\nTrail Kim 640`);
	writeFileSync(join(workspace, "out/handoff.pptx"), "This is not a presentation");
	rmSync(join(workspace, "out/notice.pdf"));
	const broken = inspectDocuments(workspace, checks, python);
	assert.equal(broken["out/notice.pdf"].error, "missing output");
	assert.ok(broken["out/handoff.pptx"].error);
	assert.equal(broken["out/decisions.docx"].properties["table:1"], undefined);
	const formula = checks.find((check) => check.field === "Costs!E2");
	assert.ok(!holds(formula, { ...evidence, artifacts: broken }));
	assert.throws(() => inspectDocuments(workspace, [{ document: "../outside.pdf", field: "pages", equals: 1 }], python));
	console.log("PASS missing files, mislabeled text, flattened tables, static totals and out-of-workspace paths fail grading");
} finally {
	rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
}
