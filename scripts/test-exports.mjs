#!/usr/bin/env node
/** Exercise the independent artifact grader on real, deliberately damaged and missing outputs. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { exportsSuite } from "../bench/exports/suite.ts";
import { challenge } from "../bench/hard/suite.ts";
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

	// A text cell containing the right formula or ISO date looks convincing but will not calculate.
	execFileSync(python, ["-I", "-B", "-X", "utf8", "-c", `
import sys
from openpyxl import load_workbook
book = load_workbook(sys.argv[1])
sheet = book["Costs"]
sheet["E2"].data_type = "s"
sheet["D3"].value = "2027-03-28"
sheet["C3"].number_format = "General"
sheet["B3"].value = "5"
sheet["E1"].value = "Cost"
book.save(sys.argv[1])
`, join(workspace, "out", "costs.xlsx")], { timeout: 30_000 });
	const altered = { ...evidence, artifacts: inspectDocuments(workspace, checks.filter((c) => c.document === "out/costs.xlsx"), python) };
	const passes = (field) => holds(checks.find((check) => check.field === field), altered);
	assert.ok(passes("Costs!E2") && passes("Costs!D3") && passes("type:Costs!E3"));
	for (const field of ["type:Costs!E2", "type:Costs!D3", "format:Costs!C3", "Costs!B3", "header:Costs"]) {
		assert.equal(passes(field), false, `Failed to detect damaged ${field}`);
	}
	console.log("PASS formula and date lookalikes, text quantities, missing currency formats and wrong headers fail independently");

	const { extractDocument } = await import(pathToFileURL(join(runtime, "agent", "extensions", "documents", "bridge.ts")).href);
	const priceRows = new Set();
	const seeds = [17, 203, 319, 421, 683];
	let missingOCR = 0;
	for (const seed of seeds) {
		const { office, tasks } = challenge(seed);
		execFileSync(python, ["-I", "-B", "-X", "utf8", resolve("bench/hard/office.py"), join(workspace, "operations"), JSON.stringify(office)], { timeout: 30_000 });
		const document = "operations/dispatch.xlsx";
		const fields = ["Control!B3", ...[2, 3, 4, 5].flatMap((row) => ["A", "B", "C", "D"].map((col) => `Shipments!${col}${row}`))];
		const cells = inspectDocuments(workspace, fields.map((field) => ({ document, field })), python)[document].properties;
		const code = cells["Control!B3"];
		const rows = [2, 3, 4, 5].filter((row) => cells[`Shipments!A${row}`] === code);
		assert.equal(rows.length, 1);
		const [row] = rows;
		priceRows.add(row);
		const priceCell = `Shipments!C${row}`;
		const netUSD = cells[`Shipments!B${row}`] * cells[priceCell] - cells[`Shipments!D${row}`];
		const expected = tasks.find((task) => task.id === "workbook").checks.find((check) => "json" in check).json;
		assert.deepEqual({ code, priceCell, netUSD }, expected);

		// Check the actual image through the same reader the model uses, independently of the answer key.
		const pdf = await extractDocument(join(workspace, "operations", "invoice.pdf"), 1);
		assert.match(pdf.text, /## Page 1\s+Estimate: USD 980/);
		const approval = /## Page 2 \(OCR\)[\s\S]*?USD\s+(\d+)\b/i.exec(pdf.text);
		if (process.platform === "win32" && !approval && pdf.warning) {
			// Windows Server may have no OCR language pack. The reader must surface this.
			assert.match(pdf.warning, /Page 2 (could not|may be incomplete)/);
			missingOCR++;
			continue;
		}
		assert.ok(approval, `Seed ${seed} has no readable approval on page 2. ${pdf.warning ?? pdf.text}`);
		const approvedUSD = Number(approval[1]);
		const invoice = tasks.find((task) => task.id === "mixed-invoice").checks.find((check) => "json" in check).json;
		assert.deepEqual({ approvedUSD, sourcePage: 2, varianceUSD: approvedUSD - 980 }, invoice, `Invoice seed ${seed}`);
	}
	assert.ok(priceRows.size > 1, "The active shipment should move between rows across seeds");
	console.log("PASS each seeded workbook answer and cell citation agree with the generated file after shuffling");
	if (missingOCR) console.log(`SKIP Windows OCR unavailable for ${missingOCR} invoice(s). Verified the warnings.`);
	else console.log(`PASS the bundled reader recognizes the scanned approvals behind all ${seeds.length} seeded invoice covers`);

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
