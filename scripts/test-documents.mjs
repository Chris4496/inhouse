#!/usr/bin/env node
/** Exercises the bundled document tools with generated files only. No model or network. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const runtime = resolve(process.env.INHOUSE_RUNTIME ?? join(root, "build", "runtime"));
const python = join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
const job = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-office-")));
const agent = join(runtime, "agent");
const require = createRequire(join(agent, "package.json"));
const jiti = require("jiti").createJiti(import.meta.url);
process.env.INHOUSE_PYTHON = python;
process.env.INHOUSE_MARKITDOWN_PYTHON = python;
process.env.INHOUSE_ACCESS_FILE = join(job, "access.json");
writeFileSync(process.env.INHOUSE_ACCESS_FILE, JSON.stringify({ roots: [job], files: [], web: false }));

function py(code) {
	const result = spawnSync(python, ["-I", "-B", "-X", "utf8", "-c", code], { cwd: job, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
}

const tools = new Map();
const handlers = new Map();
const api = {
	registerTool: (tool) => tools.set(tool.name, tool),
	on: (name, fn) => handlers.set(name, fn),
};
const context = { cwd: job, model: { input: ["text"] }, hasUI: true, ui: { confirm: async () => true } };
const load = async (name) => (await jiti.import(join(agent, "extensions", name), { default: true }))(api);
const read = async (file, options = {}, ctx = context) => {
	const result = await tools.get("read").execute("read", { file, ...options }, undefined, undefined, ctx);
	return result.content.map((part) => part.text).join("\n");
};
try {
	await load("enhanced-read.ts");
	py(`
import os
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.utils import ImageReader
from PIL import Image, ImageDraw, ImageFont
from openpyxl import Workbook
pic = Image.new('RGB', (900, 230), 'white')
font = "C:/Windows/Fonts/arial.ttf" if os.name == 'nt' else "/System/Library/Fonts/Helvetica.ttc"
ImageDraw.Draw(pic).text((30, 65), 'Approved total is 7420 dollars.', font=ImageFont.truetype(font, 50), fill='black')
c = Canvas("mixed.pdf", pagesize=(450, 180))
c.setFont("Helvetica", 22)
c.drawString(24, 90, "Invoice cover sheet")
c.showPage()
c.drawImage(ImageReader(pic), 0, 40, 450, 115)
c.showPage()
c.save()
c = Canvas("pages.pdf")
for i in range(1, 41):
    c.drawString(24, 400, f"Reference number {i}")
    if i == 1: c.drawString(24, 360, "See page 3 for the next task.")
    if i == 39: c.drawString(24, 350, "Appendix: deadlines")
    c.showPage()
c.save()
w = Workbook()
w.active.title = 'Sales'
w.active.append(['Region', 'Revenue'])
w.active.append(['East', 123.45])
w.active.append(['Total', '=SUM(B2:B2)'])
s = w.create_sheet("Items")
s.append(['First', None, 'Third'])
w.save('data.xlsx')
w = Workbook(write_only=True)
s = w.create_sheet("Accounts")
for i in range(5002): s.append([f'Item {i}'])
w.save("large.xlsx")
`);
	const mixed = await read("mixed.pdf");
	assert.match(mixed, /Page 1[\s\S]*Invoice cover sheet/);
	if (process.platform === "win32" && !mixed.includes("7420")) {
		// Windows Server images may have no OCR language pack. An explicit warning is required.
		assert.match(mixed, /Page 2 (could not|may be incomplete)/);
		console.log("SKIP Windows OCR unavailable. Verified the warning.");
	} else {
		assert.match(mixed, /Page 2 \(OCR\)[\s\S]*7420/);
		console.log("PASS the scanned page of a mixed PDF is recognized");
	}
	const first = await read("pages.pdf");
	assert.match(first, /Reference number 1[\s\S]*Reference number 40/);
	assert.doesNotMatch(first, /Continue with|offset=|page=|Excerpts only/);
	assert.match(await read("pages.pdf", { query: "number 14" }), /Heading \(line \d+\): Page 14/);
	const appendix = await read("pages.pdf", { query: "Appendix" });
	assert.match(appendix, /Page 39[\s\S]+Appendix: deadlines/);
	assert.doesNotMatch(appendix, /Reference number 40|offset=|page=/);
	const exact = await read("pages.pdf", { query: "page 3" });
	assert.match(exact, /## Page 3\n/);
	assert.doesNotMatch(exact, /## Page 30|## Page 4\n|See page 3/);
	assert.match(await read("pages.pdf", { query: "page 45" }), /No matching line/);
	const limited = await read("pages.pdf", {}, { ...context, getContextUsage: () => ({ tokens: 7000, contextWindow: 8192 }) });
	assert.match(limited, /Showing lines 1-\d+ of \d+\. Repeat this read/);
	const rest = await read("pages.pdf");
	assert.match(rest, /Reference number 40[\s\S]+End of results/);
	assert.deepEqual([limited, rest].flatMap((part) => [...part.matchAll(/^(\d+)│/gm)].map((m) => m[1])),
		[...first.matchAll(/^(\d+)│/gm)].map((m) => m[1]));
	assert.doesNotMatch(limited, /offset=|page=/);
	assert.match(await read("large.xlsx", { query: "Item 5001" }), /Sheet: Accounts[\s\S]*A5002: Item 5001/);
	const sheet = await read("data.xlsx");
	assert.match(sheet, /Sheet: Sales[\s\S]*B2: 123.45[\s\S]*B3: =SUM\(B2:B2\)/);
	assert.match(sheet, /Sheet: Items[\s\S]*C1: Third/);
	console.log("PASS one-call PDF reads, bounded excerpts, exact page queries and searches across 5,000 spreadsheet rows");
	writeFileSync(join(job, "bulk.txt"), `${(`${"a".repeat(85)}\r\n`).repeat(260000)}## Results\nFinal route confirmed\n`);
	const passage = await read("bulk.txt", { query: "route confirmed" });
	assert.match(passage, /Heading \(line 260001\): Results/);
	assert.match(passage, /260002│Final route confirmed/);
	assert.match(passage, /Matching lines 1-1 of 1/);
	assert.match(await read("bulk.txt"), /Showing lines 1-\d+ of 260003\. Repeat this read/);
	writeFileSync(join(job, "huge-line.txt"), `${"a".repeat(2_000_000)}\nEnd`);
	assert.match(await read("huge-line.txt", { query: "missing" }), /Only its beginning was inspected/);
	assert.match(await read("huge-line.txt", { query: "End" }), /2│End/);
	writeFileSync(join(job, "wide.txt"), `${"費".repeat(6000)}Midpoint marker${"費".repeat(5000)}`);
	const wide = await read("wide.txt", { query: "midpoint" });
	assert.match(wide, /Midpoint marker/);
	assert.doesNotMatch(wide, /\uFFFD/);
	assert.ok(Buffer.byteLength(wide) < 9000);
	writeFileSync(join(job, "ligatures.txt"), `${"ﬃ".repeat(6000)}Midpoint marker`);
	assert.match(await read("ligatures.txt", { query: "midpoint" }), /Midpoint marker/);
	console.log("PASS streaming 22 MB of text, line numbers near EOF and warnings for oversized lines");

	await load("guard.ts");
	const guard = handlers.get("tool_call");
	let call = 0;
	const prepare = async (path, content) => {
		const toolCallId = String(++call);
		const input = { path, content };
		const blocked = await guard({ type: "tool_call", toolName: "write", toolCallId, input }, context);
		if (blocked) throw new Error(blocked.reason);
		return (change = {}, signal) => tools.get("write").execute(toolCallId, { ...input, ...change }, signal, undefined, context);
	};
	const write = async (path, content) => {
		const result = await (await prepare(path, content))();
		assert.equal(result.details.path, join(job, path));
		assert.equal(result.details.verified, true);
		assert.equal(result.details.bytes, readFileSync(join(job, path)).length);
		assert.match(result.details.sha256, /^[a-f0-9]{64}$/);
	};
	const report = "# Purchasing plan\n**Approved** on 14 December.\n- Check invoices\n## Costs\n|Item|Amount|\n|---|---:|\n|R&D|$7420.00|\n|Transport|$50.00|";
	await write("reports/brief.docx", report);
	await write("reports/slides.pptx", report);
	await write("reports/proposal.pdf", `${report}\n批准金額為港幣 7420 元。`);
	await write("reports/costs.xlsx", "# Costs\n|Code|Amount|Date|Share|\n|---|---:|---|---|\n|001|$7420.00|2026-12-14|15%|\n|002|$50.00||85%|\n|Total|=SUM(B2:B3)|||\n# Summary\nName,Value\nAll,=Costs!B4");
	await write("reports/details.txt", "text\nwith\ttabs\n");
	assert.equal(readFileSync(join(job, "reports/details.txt"), "utf8"), "text\nwith\ttabs\n");
	py(`
from docx import Document
from openpyxl import load_workbook
from pptx import Presentation
import pypdfium2
w = Document('reports/brief.docx')
assert w.paragraphs[0].style.name == 'Heading 1'
assert w.paragraphs[1].runs[0].bold and w.paragraphs[2].style.name == "List Bullet"
assert w.tables[0].cell(1, 1).text == '$7420.00'
x = load_workbook('reports/costs.xlsx')
assert x.sheetnames == ['Costs', 'Summary']
s = x['Costs']
assert s['A2'].value == '001'
assert s['B2'].value == 7420 and '$' in s['B2'].number_format
assert s['C2'].value.year == 2026 and s['C2'].is_date
assert s['D2'].value == 0.15 and '%' in s['D2'].number_format
assert s['B4'].data_type == 'f' and s['B4'].value == '=SUM(B2:B3)'
assert x['Summary']['B2'].value == '=Costs!B4'
d = Presentation('reports/slides.pptx')
assert len(d.slides) == 2
assert any(shape.has_table and shape.table.cell(2,1).text == '$50.00' for shape in d.slides[1].shapes)
doc = pypdfium2.PdfDocument("reports/proposal.pdf")
text = doc[0].get_textpage().get_text_bounded()
assert "7420.00" in text and "批准金額" in text and "R&D" in text
`);
	console.log("PASS native, readable Word headings and tables, Excel formulas and formats, slide tables and bilingual PDFs");
	const saved = readFileSync(join(job, "reports/costs.xlsx"));
	await assert.rejects(write("reports/costs.xlsx", 'Item,Total\nA,=WEBSERVICE("external")'), /supported local/);
	assert.deepEqual(readFileSync(join(job, "reports/costs.xlsx")), saved);
	await assert.rejects(write("reports/broken.xls", report), /Unsupported output/);
	const refused = await prepare("reports/refused.txt", "one");
	await assert.rejects(refused({ content: "two" }), /permission/);
	await assert.rejects(refused(), /permission/);
	const stale = await prepare("reports/details.txt", "second version");
	writeFileSync(join(job, "reports/details.txt"), "changed in another app");
	await assert.rejects(stale(), /changed after confirmation/);
	assert.equal(readFileSync(join(job, "reports/details.txt"), "utf8"), "changed in another app");
	const collision = await prepare("reports/new.txt", "mine");
	writeFileSync(join(job, "reports/new.txt"), "other version");
	await assert.rejects(collision(), /EEXIST/);
	assert.equal(readFileSync(join(job, "reports/new.txt"), "utf8"), "other version");
	const stopped = await prepare("aborted.txt", "never save me");
	await assert.rejects(stopped({}, AbortSignal.abort()), /abort/i);
	const revoked = await prepare("revoked.txt", "never save me");
	writeFileSync(process.env.INHOUSE_ACCESS_FILE, JSON.stringify({ roots: [], files: [] }));
	await assert.rejects(revoked(), /permission changed/);
	console.log("PASS unsupported output, stale approval, interrupted saves, collisions and permissions changed mid-turn");
} finally {
	rmSync(job, { recursive: true, force: true });
}
