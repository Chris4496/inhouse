#!/usr/bin/env node
/**
 * Checks what the model sees from `read` and `grep`: their descriptions and
 * parameters, and their output on a fixed set of files. Also the end of the
 * system prompt, where pi puts the date and the working folder. All of it is
 * compared with test-tools.snapshot.json, so a pi update that changes line
 * numbers, caps, notices or the prompt shows up as a diff instead of a quieter
 * model.
 *
 *   npm run test:tools               (needs build/runtime)
 *   npm run test:tools -- --update   rewrite the snapshot after a deliberate change
 *
 * INHOUSE_RUNTIME points it at another build/runtime, to take a snapshot from
 * an older pi.
 *
 * The tools are loaded the way the app loads them: the app's extensions first,
 * pi's own tool when no extension replaces it.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = resolve(process.env.INHOUSE_RUNTIME ?? join(ROOT, "build", "runtime"));
const SNAPSHOT = join(ROOT, "scripts", "test-tools.snapshot.json");
const update = process.argv.includes("--update");

const temp = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-tools-")));
const workspace = join(temp, "workspace");
mkdirSync(join(workspace, "folder", "inner"), { recursive: true });
mkdirSync(join(workspace, "large-folder"));

// The same surroundings the app gives pi: its own rg and markitdown, no downloads.
const isWin = process.platform === "win32";
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const python = isWin ? join(RUNTIME, "python", "python.exe") : join(RUNTIME, "python", "bin", "python3");
process.env.PATH = [join(RUNTIME, "bin"), ...(isWin ? [join(systemRoot, "System32"), systemRoot] : ["/usr/bin", "/bin"])].join(delimiter);
process.env.PI_CODING_AGENT_DIR = join(temp, "agent");
process.env.PI_OFFLINE = "1";
process.env.PYTHONDONTWRITEBYTECODE = "1";
if (isWin) {
	delete process.env.INHOUSE_MARKITDOWN;
	process.env.INHOUSE_MARKITDOWN_PYTHON = python;
} else {
	process.env.INHOUSE_MARKITDOWN = join(RUNTIME, "python", "bin", "markitdown");
}
// What the app shares with the assistant: the workspace. grep leaves out what the guard would refuse.
const accessFile = join(temp, "access.json");
writeFileSync(accessFile, JSON.stringify({ roots: [workspace], files: [], web: false, full: false }));
process.env.INHOUSE_ACCESS_FILE = accessFile;

// Fixtures.
const write = (path, text) => writeFileSync(join(workspace, path), text);
write("short.txt", "alpha\nbeta\ngamma\n");
write("long.txt", Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n"));
write("wide.txt", `${"x".repeat(20_000)}\nsecond line\n`);
write("heavy.txt", Array.from({ length: 150 }, (_, index) => `${String(index + 1).padStart(3, "0")} ${"word ".repeat(19)}`).join("\n"));
write("needles.txt", Array.from({ length: 40 }, (_, index) => `needle ${index + 1} ${"hay ".repeat(150)}`).join("\n"));
write("folder/a.txt", "a\n");
write("folder/inner/b.txt", "b\n");
mkdirSync(join(workspace, "keys"));
write("keys/.env", "API_TOKEN=secret\n");
write("keys/notes.txt", "API_TOKEN goes in the settings\n");
for (let index = 1; index <= 120; index++) write(`large-folder/entry-${String(index).padStart(3, "0")}.txt`, "");
// A 1x1 PNG.
writeFileSync(
	join(workspace, "pixel.png"),
	Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"),
);
const sheet = spawnSync(
	python,
	[
		"-B",
		"-c",
		"import openpyxl,sys\nbook=openpyxl.Workbook()\nsheet=book.active\nsheet.title='Sales'\nsheet.append(['Region','Month','Amount'])\nfor i in range(1,301): sheet.append([['North','South','East','West'][i%4], f'M{i%12+1}', i*10])\nbook.save(sys.argv[1])",
		join(workspace, "sales.xlsx"),
	],
	{ encoding: "utf8" },
);
assert.equal(sheet.status, 0, sheet.stderr);

// Load the tools.
const require = createRequire(join(RUNTIME, "agent", "package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url);
const piDist = join(RUNTIME, "agent", "node_modules", "@earendil-works", "pi-coding-agent", "dist");
const pi = await import(pathToFileURL(join(piDist, "index.js")).href);

const registered = new Map();
let startRead;
const fakePi = {
	registerTool: (tool) => registered.set(tool.name, tool),
	on: (name, handler) => { if (name === "before_agent_start") startRead = handler; },
	registerCommand: () => {},
	registerFlag: () => {},
	getFlag: () => undefined,
};
for (const file of ["enhanced-read.ts", "grep.ts"]) {
	const path = join(RUNTIME, "agent", "extensions", file);
	if (existsSync(path)) (await jiti.import(path, { default: true }))(fakePi);
}
const tools = {
	read: registered.get("read") ?? pi.createReadToolDefinition(workspace),
	grep: registered.get("grep") ?? pi.createGrepToolDefinition(workspace),
};

const textModel = { id: "text", input: ["text"] };
const visionModel = { id: "vision", input: ["text", "image"] };

const escapedTemp = JSON.stringify(temp).slice(1, -1);
const posixTemp = temp.replaceAll("\\", "/");
const clean = (value) =>
	JSON.parse(
		JSON.stringify(value ?? null)
			.replaceAll(escapedTemp, "<tmp>")
			.replaceAll(posixTemp, "<tmp>")
			.replace(/<tmp>(?:\\\\|\/)[^"'\n]*/g, (match) => match.replaceAll("\\\\", "/")),
	);

async function call(name, args, model = textModel, tool = tools[name]) {
	const ctx = { cwd: workspace, model, getContextUsage: () => model.usage };
	try {
		const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
		const result = await tool.execute("call", prepared, undefined, undefined, ctx);
		return clean({
			content: result.content.map((block) => (block.type === "image" ? { type: "image", mimeType: block.mimeType } : block)),
			details: result.details,
		});
	} catch (error) {
		return clean({ error: error instanceof Error ? error.message : String(error) });
	}
}

const describe = (tool) =>
	clean({
		name: tool.name,
		description: tool.description,
		promptSnippet: tool.promptSnippet,
		promptGuidelines: tool.promptGuidelines,
		parameters: tool.parameters,
	});

const cases = {
	"read: a short file": () => call("read", { file: "short.txt" }),
	"read: all 500 short lines fit": () => call("read", { file: "long.txt" }),
	"read: a passage near the end": () => call("read", { file: "long.txt", query: "line 499" }),
	"read: a missing phrase": () => call("read", { file: "long.txt", query: "deadline" }),
	"read: a long line": () => call("read", { file: "wide.txt" }),
	"read: first window of a long document": () => call("read", { file: "heavy.txt" }),
	"read: a folder is listed": () => call("read", { file: "folder" }),
	"read: a missing file": () => call("read", { file: "missing.txt" }),
	"read: an image for a model that can see": () => call("read", { file: "pixel.png" }, visionModel),
	"read: a spreadsheet is converted": () => call("read", { file: "sales.xlsx" }),
	"read: a matching spreadsheet row": () => call("read", { file: "sales.xlsx", query: "A250:" }),
	"grep: 20 matches by default": () => call("grep", { pattern: "line 1", path: "long.txt" }),
	"grep: a smaller limit": () => call("grep", { pattern: "line", path: "long.txt", limit: 5 }),
	"grep: a limit above 20 is capped": () => call("grep", { pattern: "line", path: "long.txt", limit: 100 }),
	"grep: context lines": () => call("grep", { pattern: "^line 250$", path: "long.txt", context: 2 }),
	"grep: output is cut at 8 KB": () => call("grep", { pattern: "needle", path: "needles.txt" }),
	"grep: a folder": async () => {
		const result = await call("grep", { pattern: "^[ab]$", path: "folder" });
		// ripgrep returns files in parallel filesystem order, which differs between APFS and NTFS.
		if (result?.content?.[0]?.text) result.content[0].text = result.content[0].text.split("\n").sort().join("\n");
		return result;
	},
	"grep: no matches": () => call("grep", { pattern: "nothing-here", path: "short.txt" }),
	"grep: matches in protected files are left out": () => call("grep", { pattern: "API_TOKEN", path: "keys" }),
	"grep: a protected file alone gives no matches": () => call("grep", { pattern: "secret", path: "keys" }),
};

// The system prompt as pi builds it around the app's own, then as the app's extension ends it.
const { buildSystemPrompt } = await import(pathToFileURL(join(piDist, "core", "system-prompt.js")).href);
const promptEndPath = join(RUNTIME, "agent", "extensions", "prompt-end.ts");
const endPrompt = existsSync(promptEndPath) ? (await jiti.import(promptEndPath)).endPrompt : (prompt) => prompt;
const prompt = endPrompt(
	buildSystemPrompt({ customPrompt: "You are Inhouse.\n\nRules:\n- Be brief.\n", cwd: workspace, selectedTools: ["read", "grep"] }),
	workspace,
).replace(/\d{4}-\d{2}-\d{2}/g, "<date>");

const actual = { prompt: clean(prompt), tools: { read: describe(tools.read), grep: describe(tools.grep) }, results: {} };
for (const [name, run] of Object.entries(cases)) actual.results[name] = await run();
if (!update) {
	assert.deepEqual(Object.keys(tools.read.parameters.properties), ["file", "query"]);
	assert.deepEqual(tools.read.parameters.required, ["file"]);
	assert.equal(tools.read.parameters.additionalProperties, false);
	assert.doesNotMatch(JSON.stringify(actual.tools.read), /\b(offset|limit|all)\b|page=/);
	const roomy = { ...textModel, usage: { tokens: 2500, contextWindow: 65536 } };
	const access = join(temp, "read-access.json");
	process.env.INHOUSE_ACCESS_FILE = access;
	const start = (requestId) => {
		writeFileSync(access, JSON.stringify({ requestId }));
		startRead({ messageType: "user" });
	};
	start(1);
	for (const path of ["long.txt", "wide.txt"]) {
		const lines = readFileSync(join(workspace, path), "utf8").split("\n");
		const expectedText = lines.map((line, index) => `${index + 1}│${line}`).join("\n");
		const result = await call("read", { file: path }, roomy);
		assert.equal(result.content?.[0]?.text, `Source: ${path}\n\n${expectedText}\n\n[Showing lines 1-${lines.length} of ${lines.length}.]`);
		assert.equal(result.details, undefined);
	}
	for (const legacy of [{ path: "short.txt" }, { file_path: "short.txt" }]) {
		assert.deepEqual(await call("read", legacy), actual.results["read: a short file"]);
	}
	assert.deepEqual(tools.read.prepareArguments({ file: "a", path: "b", limit: 1, offset: 7, all: true, page: 9 }), { file: "a" });
	write("huge.txt", Array.from({ length: 4000 }, (_, index) => `row-${index + 1} ${"x".repeat(40)}`).join("\n"));
	const capped = await call("read", { file: "huge.txt" }, { ...textModel, usage: { tokens: 5000, contextWindow: 8192 } });
	const text = capped.content[0].text;
	assert.match(text, /row-1 [\s\S]+of 4000\. Repeat this read for more/);
	assert.doesNotMatch(text, /row-4000 /);
	assert.doesNotMatch(text, /offset=|page=|limit=|all: true/);
	assert.ok(Buffer.byteLength(text) < 3200);
	assert.match((await call("read", { file: "huge.txt", query: "row-2000 " })).content[0].text, /2000│row-2000 /);
	console.log("PASS file and optional query fit the available context without pagination arguments");

	const compact = { ...textModel, usage: { tokens: 5000, contextWindow: 8192 } };
	const window = async (file, query, model = compact) => (await call("read", { file, query }, model)).content[0].text;
	const collect = async (file, query) => {
		const rows = [];
		for (let i = 0; i < 24; i++) {
			const piece = await window(file, query, i % 2 ? textModel : compact);
			const numbers = [...piece.matchAll(/^(\d+)│/gm)].map((m) => Number(m[1]));
			if (query) assert.ok(piece.includes(`Matching lines ${rows.length + 1}-${rows.length + numbers.length} of 40.`));
			rows.push(...numbers);
			if (!piece.includes("Repeat this read")) {
				assert.match(piece, /End of results/);
				assert.match(await window(file, query), /^End of results/);
				return rows;
			}
			start(1); // Automatic continuation of this request.
			if (query) assert.match(await window(file, "needle 40 "), /40│needle 40 /);
		}
		assert.fail("Did not reach the end");
	};
	assert.deepEqual(await collect("heavy.txt"), Array.from({ length: 150 }, (_, i) => i + 1));
	assert.deepEqual(await collect("needles.txt", "NEEDLE"), Array.from({ length: 40 }, (_, i) => i + 1));
	start(2);
	assert.match(await window("heavy.txt"), /\n1│001 /);
	write("heavy.txt", "replacement\nsecond");
	assert.match(await window("heavy.txt"), /\n1│replacement/);
	const wide = "🌍鍵".repeat(2500);
	write("unicode.txt", wide);
	let joined = "";
	for (let i = 0; i < 10; i++) {
		const part = await window("unicode.txt");
		joined += part.match(/^1│(.*)$/m)[1];
		if (!part.includes("Repeat this read")) break;
	}
	assert.equal(joined, wide);
	console.log("PASS changing context, query isolation, exact match coverage, fresh requests, revisions and Unicode fragments");

	const fullSheet = await call("read", { file: "sales.xlsx" }, roomy);
	assert.match(fullSheet.content?.[0]?.text, /\[Showing lines 1-303 of 303\.\]$/);
	assert.equal(fullSheet.details, undefined);
	console.log("PASS read returns the full converted spreadsheet when it fits");

	const listing = await call("read", { file: "large-folder" });
	assert.equal(listing.content?.[0]?.text.match(/^entry-/gm)?.length, 100, "read caps directory listings at 100 entries");

	const { createEnhancedReadExtension } = await jiti.import(join(RUNTIME, "agent", "extensions", "enhanced-read.ts"));
	const converter = join(temp, isWin ? "fake-markitdown.cmd" : "fake-markitdown");
	if (isWin) {
		writeFileSync(converter, '@echo off\r\necho converted>>"%~1.calls"\r\ncopy /y "%~1" "%~3" >nul\r\n');
	} else {
		writeFileSync(converter, '#!/bin/sh\nprintf "converted\\n" >> "$1.calls"\n/bin/cp "$1" "$3"\n', { mode: 0o700 });
	}
	write("policy.docx", "# Costs\nNightly limit is 40.\n# Travel\nDaytime limit is 60.\n");
	let fetches = 0;
	createEnhancedReadExtension({
		markitdownBin: converter,
		fetch: async () => {
			fetches++;
			return new Response(`# Remote policy\nThe remote limit is 80.\n${"more text\n".repeat(800)}`, { headers: { "content-type": "text/plain" } });
		},
	})(fakePi);
	const read = async (args) => (await call("read", args, textModel, registered.get("read"))).content?.[0]?.text ?? "";
	assert.match(await read({ file: "policy.docx", query: "LIMIT" }), /Source: policy\.docx\nHeading \(line 1\): Costs\n\n2│Nightly limit is 40\./);
	assert.match(await read({ file: "policy.docx", query: "Daytime limit" }), /Heading \(line 3\): Travel\n\n4│Daytime limit is 60\./);
	assert.match(await read({ file: "policy.docx", query: "allowance" }), /No matching line/);
	const conversions = () => readFileSync(join(workspace, "policy.docx.calls"), "utf8").replaceAll("\r\n", "\n");
	assert.equal(conversions(), "converted\n");
	write("policy.docx", "# Costs\nNightly limit is 50.\n# Travel\nDaytime limit is 60.\n");
	assert.match(await read({ file: "policy.docx", query: "Costs" }), /Nightly limit is 50/);
	assert.equal(conversions(), "converted\nconverted\n");
	console.log("PASS document passages reuse the conversion until the source changes");

	const url = "https://example.com/policy";
	assert.match(await read({ file: url, query: "limit" }), /Source: https:\/\/example\.com\/policy\nHeading \(line 1\): Remote policy\n\n2│The remote limit is 80\./);
	assert.match(await read({ file: url }), /2│The remote limit is 80/);
	assert.match(await read({ file: url }), /802│more text[\s\S]+End of results/);
	assert.equal(fetches, 1);
	console.log("PASS web passages reuse the fetched source");

	const searchAccess = join(temp, "search-access.json");
	writeFileSync(searchAccess, JSON.stringify({ web: true }));
	process.env.INHOUSE_ACCESS_FILE = searchAccess;
	const bridge = spawnSync(python, ["-c", `
import runpy, sys

bridge = runpy.run_path(sys.argv[1])
yahoo = bridge["YahooWeb"]
engine = yahoo.__new__(yahoo)
html = """
<div class="relsrch">
  <div class="compTitle"><a href="https://first.example/"><h3>First result</h3></a></div>
  <div class="compText">First snippet</div>
  <div class="relsrch">
    <div class="compTitle"><a href="https://second.example/"><h3>Second result</h3></a></div>
    <div class="compText">Second snippet</div>
  </div>
</div>
<section>
  <div class="grp grp-talgo">
    <div class="compTitle">
      <h3><a class="s-title" href="https://third.example/"><span class="title-url">URL chrome</span>Third <b>result</b></a></h3>
    </div>
  </div>
  <div class="grp grp-talgo-ext">
    <div class="compText">Third snippet</div>
    <section>Related results and unrelated links</section>
  </div>
</section>
"""
results = engine.post_extract_results(engine.extract_results(html))
assert [(hit.title, hit.href, hit.body) for hit in results] == [
    ("First result", "https://first.example/", "First snippet"),
    ("Second result", "https://second.example/", "Second snippet"),
    ("Third result", "https://third.example/", "Third snippet"),
]

class FakeSearch:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def text(self, query, *, max_results, backend):
        self.calls.append((query, max_results, backend))
        response = next(self.responses)
        if isinstance(response, Exception):
            raise response
        return response

search = bridge["search"]
query = 'site:example.com "official policy"'
result = [{"href": "https://example.com/policy"}]
normal = FakeSearch([result])
assert search(normal, query, 5) == result
assert normal.calls == [(query, 5, "yahoo")]
for first in ([], bridge["DDGSException"]("Provider unavailable")):
    fallback = FakeSearch([first, result])
    assert search(fallback, query, 5) == result
    assert len(fallback.calls) == 2 and all(call[0] == query for call in fallback.calls)
`, join(RUNTIME, "agent", "extensions", "web-search", "ddgs_bridge.py")], { encoding: "utf8" });
	assert.equal(bridge.status, 0, bridge.stderr);
	console.log("PASS provider parsing keeps titles, URLs, and snippets together across layouts");

	const search = await jiti.import(join(RUNTIME, "agent", "extensions", "web-search", "index.ts"), { default: true });
	const attempts = [];
	let response = {
		code: 0,
		stdout: JSON.stringify([
			{ title: "Official guide", url, description: "Policy summary" },
			{ title: "Duplicate", url },
			{ title: "Local file", url: "file:///example" },
			{ title: "Hidden credentials", url: "https://user:password@example.com/policy" },
			...Array.from({ length: 5 }, (_, index) => ({ title: `Guide ${index + 2}`, url: `https://example.com/policy/${index}` })),
		]),
	};
	search({
		...fakePi,
		exec: async (_command, args) => {
			attempts.push(args.slice(1));
			return response;
		},
	});
	const tool = registered.get("search");
	assert.deepEqual(Object.keys(tool.parameters.properties), ["query"]);
	const discover = (query, signal) => tool.execute("search", { query }, signal);
	const query = 'site:example.com "official policy"';
	const result = await discover(query);
	assert.deepEqual(attempts.splice(0), [[query, "5"]]);
	assert.match(result.content[0].text, /1\. Official guide\nhttps:\/\/example\.com\/policy\nPolicy summary/);
	assert.equal(result.details.resultCount, 5);
	assert.equal(new Set(result.details.hits.map((hit) => hit.url)).size, 5);
	assert.doesNotMatch(result.content[0].text, /Duplicate|file:|password/);
	console.log("PASS search keeps the query intact and returns five links and snippets in provider order");

	response = { code: 0, stdout: "[]" };
	assert.equal((await discover("no matches")).content[0].text, "No results found.");
	response = { code: 1 };
	await assert.rejects(discover("provider failure"), /could not get a response from its providers/);
	response = { code: 0, killed: true };
	await assert.rejects(discover("provider timeout"), /timed out/);
	attempts.length = 0;
	console.log("PASS search distinguishes empty results, failures, and timeouts");

	const stop = new AbortController();
	stop.abort();
	await assert.rejects(discover("stopped search", stop.signal), { name: "AbortError" });
	writeFileSync(searchAccess, JSON.stringify({ web: false }));
	await assert.rejects(discover("policy"), /switched off/);
	assert.deepEqual(attempts, []);
	console.log("PASS stopped or disabled searches do not contact providers");
}
rmSync(temp, { recursive: true, force: true });

if (update || !existsSync(SNAPSHOT)) {
	writeFileSync(SNAPSHOT, `${JSON.stringify(actual, undefined, "\t")}\n`);
	console.log(`Snapshot written: ${SNAPSHOT}`);
	process.exit(0);
}

const expected = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
let failed = 0;
const check = (label, a, b) => {
	try {
		assert.deepEqual(a, b);
		console.log(`PASS ${label}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${label}\n${error.message.split("\n").slice(0, 40).join("\n")}\n`);
	}
};
check("system prompt ends with the date and the folder", actual.prompt, expected.prompt);
for (const name of ["read", "grep"]) check(`${name}: description and parameters`, actual.tools[name], expected.tools[name]);
for (const name of Object.keys(cases)) check(name, actual.results[name], expected.results[name]);
for (const name of Object.keys(expected.results)) if (!(name in cases)) check(name, undefined, expected.results[name]);

if (failed) {
	console.log(`\n${failed} check${failed > 1 ? "s" : ""} differ from the snapshot.`);
	process.exit(1);
}
console.log("\nTool tests passed.");
