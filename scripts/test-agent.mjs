#!/usr/bin/env node
/** Exercise the actual pi process and bundled extensions using scripted local model responses. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startAgent } from "../src/core/agent.ts";
import { branch, historyPage } from "../src/core/history.ts";
import { Measurement } from "../src/core/measurement.ts";
import { getModel } from "../src/core/models.ts";
import { disposableTrash, testProfile } from "../src/core/test-profile.ts";
import { itemsFromMessages } from "../src/renderer/state.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-pi-")));
const workspace = join(root, "workspace");
const logFile = join(root, "agent.log");
const accessFile = join(root, "access.json");
const apiKey = randomUUID();
const requests = [];
const errors = [];
let instructions = [];
let agent;
let turn;
let dialogs = 0;
let requestId = 0;
const call = (name, input) => ({ name, arguments: JSON.stringify(input) });
const model = getModel("ling-3.0-tiny-q4");
const server = createServer(async (request, response) => {
	try {
		assert.equal(request.url, "/v1/chat/completions");
		assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
		let data = "";
		request.setEncoding("utf8");
		for await (const chunk of request) data += chunk;
		const body = JSON.parse(data);
		requests.push(body);
		assert.equal(body.stream, true);
		const next = instructions.shift();
		assert.ok(next, "Unexpected model turn");
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (delta, finish_reason = null) => {
			const result = {
				id: `response-${requests.length}`, model: body.model, object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }],
			};
			response.write(`data: ${JSON.stringify(result)}\n\n`);
		};
		send({ role: "assistant" });
		if (typeof next === "string") {
			send({ content: next });
			send({}, "stop");
		} else {
			send({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: next }] });
			send({}, "tool_calls");
		}
		response.end("data: [DONE]\n\n");
	} catch (error) {
		errors.push(error);
		response.writeHead(400);
		response.end("Unexpected test request");
	}
});

function onEvent(event) {
	if (!turn) return;
	turn.measurement.record(event);
	if (event.type === "extension_ui_request" && event.method === "confirm") {
		dialogs++;
		if (turn.decision === "interrupt") turn.resolve();
		else agent.answerDialog(event.id, { confirmed: turn.decision === "accept" });
	}
	if (event.type === "agent_settled") turn.resolve();
}

async function ask(prompt, script, decision = "decline") {
	writeFileSync(accessFile, JSON.stringify({ roots: [workspace], files: [], web: false, requestId: ++requestId }));
	instructions = [...script];
	const completed = Promise.withResolvers();
	const measurement = new Measurement(workspace);
	measurement.startTurn();
	turn = { measurement, decision, resolve: completed.resolve };
	const timer = setTimeout(() => completed.reject(new Error("No reply to scripted request.")), 45_000);
	try {
		await agent.prompt(prompt);
		await completed.promise;
		if (errors.length) throw errors[0];
		assert.equal(instructions.length, 0, `Incomplete scripted reply to ${prompt}`);
		return measurement.metrics();
	} finally {
		clearTimeout(timer);
		turn = undefined;
	}
}

try {
	testProfile(root, true)(root);
	mkdirSync(workspace);
	writeFileSync(join(workspace, "brief.txt"), "Total: 7420\nPaid: 5000\n");
	await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
	const start = (extra = {}) => startAgent({
		dataDir: root, workspace, accessFile, runtimeDir: resolve("build/runtime"), logFile, model,
		node: { command: process.execPath, env: { ...disposableTrash(root), ...extra } },
		llama: { port: server.address().port, apiKey },
		systemPrompt: readFileSync("agent/SYSTEM.md", "utf8"), onEvent,
	});
	agent = start();
	await agent.newSession();
	const path = await agent.getSessionFile();
	const result = await ask("Read brief.txt, calculate the balance and save it to balance.docx.", [
		call("read", { file: "brief.txt" }), call("calculate", { expression: "7420 - 5000" }),
		call("write", { path: "balance.docx", content: "# Balance\n\nAmount due: 2420" }), "Saved balance.docx",
	]);
	assert.equal(result.reply, "Saved balance.docx");
	assert.deepEqual(result.trace.map((tool) => [tool.name, tool.isError]), [["read", false], ["calculate", false], ["write", false]]);
	assert.equal(result.trace[2].verified, true);
	assert.equal(result.trace[2].path, "balance.docx");
	assert.equal(requests[0].parallel_tool_calls, false);
	assert.ok(requests[0].messages.some((m) => m.role === "system" && m.content.includes(`Current working directory: ${workspace}`)));
	assert.ok(!requests[0].tools.some((t) => t.function.name === "search"));
	const schema = requests[0].tools.find((t) => t.function.name === "read").function.parameters;
	assert.deepEqual(Object.keys(schema.properties), ["file", "query"]);
	assert.deepEqual(schema.required, ["file"]);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /Saved balance.docx/);
	const page = async () => itemsFromMessages((await historyPage(path, await branch(path))).messages).filter((item) => item.kind === "tool");
	const tools = await page();
	assert.equal(tools[0].resolvedPath, join(workspace, "brief.txt"));
	assert.ok(tools[0].values.some((value) => value.key === "Total" && value.value === "7420"));
	assert.equal(tools[1].calculation, 2420);
	assert.equal(tools[2].verified, true);
	assert.equal(dialogs, 0);
	console.log("PASS pi RPC reads, calculates, writes a native file and restores evidence and verified receipts");

	const python = resolve("build/runtime/python", process.platform === "win32" ? "python.exe" : "bin/python3");
	execFileSync(python, ["-I", "-B", "-X", "utf8", "-c", `
from reportlab.pdfgen.canvas import Canvas
pdf = Canvas("brief.pdf")
for title in ["Cover", "Second page"]:
    pdf.drawString(36, 400, title)
    pdf.showPage()
pdf.save()
`], { cwd: workspace, timeout: 30_000 });
	const partial = await ask("Read only the second page of brief.pdf", [call("read", { file: "brief.pdf", query: "page 2" }), "Second page"]);
	assert.equal(partial.toolErrors, 0);
	assert.equal(partial.readsWithNotes, 1);
	assert.equal(partial.trace[0].extractionNote, true);
	assert.doesNotMatch(JSON.stringify(partial.trace), /PDF pages|Second page/);
	assert.match((await page()).at(-1).warning, /Excerpts only/);
	assert.match((await page()).at(-1).excerpt, /Page 2/);
	assert.doesNotMatch((await page()).at(-1).excerpt, /Cover/);
	console.log("PASS a partial PDF read preserves the note in the chat and records only its presence in the benchmark trace");

	writeFileSync(join(workspace, "rows.txt"), Array.from({ length: 80 }, (_, i) => `entry ${i + 1} ${"x".repeat(400)}`).join("\n"));
	const searchRows = call("read", { file: "rows.txt", query: "entry" });
	const advancing = await ask("Check every entry in rows.txt", [...Array(5).fill(searchRows), "Checked"]);
	assert.equal(advancing.toolErrors, 0);
	const entries = (await page()).slice(-5).flatMap((item) => [...item.excerpt.matchAll(/^(\d+)│entry /gm)].map((m) => Number(m[1])));
	assert.deepEqual(entries, Array.from({ length: 80 }, (_, i) => i + 1));
	const reread = call("read", { file: "brief.txt" });
	await ask("Check brief.txt", [...Array(4).fill(reread), "Done"]);
	assert.equal(requests.at(-1).tools?.length ?? 0, 0);
	assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Tools are off/);
	console.log("PASS repeated reads advance through all matches and repeated identical results switch tools off");

	const write = call("write", { path: "brief.txt", content: "replacement" });
	const denied = await ask("Change brief.txt", [write, write, "Cancelled"]);
	assert.equal(dialogs, 1);
	assert.equal(denied.toolErrors, 2);
	assert.equal((await page()).at(-1).status, "error");
	const interrupted = await ask("Change brief.txt", [write], "interrupt");
	assert.equal(dialogs, 2);
	assert.equal(interrupted.trace.at(-1).isError, undefined);
	await agent.stop();
	agent = undefined;
	assert.match(readFileSync(join(workspace, "brief.txt"), "utf8"), /Total: 7420/);
	const last = (await page()).at(-1);
	assert.equal(last.name, "write");
	assert.equal(last.status, "interrupted");
	assert.ok(!last.verified);
	console.log("PASS one question per declined overwrite and an interrupted save stays unconfirmed after process exit");

	agent = start();
	await agent.switchSession(path);
	const replacement = await ask("Replace brief.txt", [write, "Done"], "accept");
	assert.equal(replacement.trace[0].verified, true);
	assert.equal(readFileSync(join(workspace, "brief.txt"), "utf8"), "replacement");
	const deleted = await ask("Move brief.txt to the Trash", [call("delete", { path: "brief.txt" }), "Done"], "accept");
	assert.equal(dialogs, 4);
	assert.equal(deleted.trace[0].verified, true);
	assert.ok(!existsSync(join(workspace, "brief.txt")));
	assert.equal(readFileSync(join(root, "trash", "brief.txt"), "utf8"), "replacement");
	await agent.stop();
	console.log("PASS reopened session confirms a replacement and moves a confirmed deletion into the isolated test trash");

	agent = start({ INHOUSE_BENCH_TOOLS: "read,calculate", INHOUSE_BENCH_SEED: "0", INHOUSE_BENCH_MAX_OUTPUT: "256", INHOUSE_BENCH_THINKING: "off",
		INHOUSE_BENCH_RELATIVE_CWD: "1" });
	await agent.newSession();
	writeFileSync(join(workspace, "status.txt"), "READY");
	const relative = await ask("Read status.txt", [call("read", { path: "status.txt" }), "READY"]);
	assert.equal(relative.trace[0].path, "status.txt");
	assert.equal(relative.trace[0].isError, false);
	const payload = requests.at(-1);
	assert.ok(payload.messages.some((m) => m.role === "system" && m.content.endsWith("Current working directory: .") && !m.content.includes(workspace)));
	assert.match(JSON.stringify(payload.messages.at(-1)), /READY/);
	assert.deepEqual(payload.tools.map((t) => t.function.name).sort(), ["calculate", "read"]);
	assert.equal(payload.seed, 0);
	assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 256);
	assert.equal(payload.chat_template_kwargs.enable_thinking, false);
	console.log("PASS benchmark overrides reach the provider and a relative folder label preserves actual file reads");
} catch (error) {
	if (existsSync(logFile)) console.error(readFileSync(logFile, "utf8").slice(-1300));
	throw error;
} finally {
	await agent?.stop();
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
