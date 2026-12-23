/** Local, isolated benchmarks. See bench/README.md for suites, scoring, and comparison. */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { toolsFor } from "../../agent/extensions/tool-catalog.ts";
import { fixedWorkspace, resumeExperiment } from "./experiment.ts";
import { exportsSuite } from "../../bench/exports/suite.ts";
import { inspectDocuments } from "./artifact-check.ts";
import { challenge } from "../../bench/hard/suite.ts";
import type { AgentEvent, DialogResponse } from "../shared/types.ts";
import { changes, describe, filesIn, fingerprint, fixturePath, holds, outputText, type Suite, type Task } from "./evaluation.ts";
import { writeFileAtomic } from "./files.ts";
import { jsonIssue } from "./json-check.ts";
import { disposableTrash, testProfile } from "./test-profile.ts";
import { Measurement } from "./measurement.ts";
import { getModel, modelChoices } from "./models.ts";
import { Supervisor } from "./supervisor.ts";
import { report, type ModelResult } from "./report.ts";

const flags = new Set(["hard", "exports", "list", "relative-cwd", "plan"]);
const names = new Set(["suite", "seed", "tasks", "tools", "resume", "workspace-key", "thinking", "temperature", "max-output", "sampling-seed", "instructions", "max-continuations", "runs", "timeout", "label", "models", "out"]);
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
	const raw = process.argv[i] ?? "";
	const name = raw.slice(2);
	if (!raw.startsWith("--") || (!flags.has(name) && !names.has(name))) throw new Error(`Unknown benchmark option ${raw}`);
	if (args.has(name)) throw new Error(`Duplicate option ${raw}`);
	const value = flags.has(name) ? "1" : process.argv[++i];
	if (!value?.trim() || value.startsWith("--")) throw new Error(`Missing value for ${raw}`);
	args.set(name, value);
}

const option = (name: string) => args.get(name);
if (["hard", "exports", "suite"].filter((flag) => args.has(flag)).length > 1) throw new Error("Select one of --hard, --exports or --suite.");
if (args.has("plan") && (args.has("resume") || args.has("list"))) throw new Error("Use --plan by itself to validate a new trial.");

function integer(name: string, fallback: number, min: number, max: number) {
	const value = Number(option(name) ?? fallback);
	if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer between ${min} and ${max}.`);
	return value;
}

const suiteDir = resolve(option("suite") ?? (args.has("hard") ? "bench/hard" : args.has("exports") ? "bench/exports" : "bench"));
const seed = integer("seed", 1, 0, 0xffffffff);
const hard = suiteDir === resolve("bench/hard") ? challenge(seed) : undefined;
const native = suiteDir === resolve("bench/exports") ? exportsSuite(seed) : undefined;
const generated = hard ?? native;
const suite: Suite = generated ?? JSON.parse(readFileSync(join(suiteDir, "tasks.json"), "utf8"));
const runtimeDir = resolve(process.env.INHOUSE_RUNTIME ?? join("build", "runtime"));
const only = option("tasks")?.split(",");
const tasks = suite.tasks.filter((task) => !only || only.includes(task.id));
if (!tasks.length || (only && new Set(only).size !== only.length) || only?.some((id) => !tasks.some((task) => task.id === id))) throw new Error("Unknown, duplicate or empty task selection.");
if (args.has("list")) {
	for (const task of tasks) console.log(`${task.id.padEnd(22)} ${(task.category ?? "office").padEnd(15)} ${task.title}`);
	process.exit(0);
}
const thinking = option("thinking") ?? "default";
if (!["default", "off", "on"].includes(thinking)) throw new Error("--thinking expects default, off or on.");
const temperature = option("temperature") === undefined ? undefined : Number(option("temperature"));
if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) throw new Error("Temperature must be between 0 and 2.");
const maxOutput = option("max-output") === undefined ? undefined : integer("max-output", 0, 32, 65536);
const samplingSeed = option("sampling-seed") === undefined ? undefined : integer("sampling-seed", 0, 0, 0x7fffffff);
const instructionsFile = option("instructions");
const instructions = instructionsFile ? readFileSync(resolve(instructionsFile), "utf8").trim() : undefined;
if (instructions !== undefined && (!instructions || instructions.length > 4000 || instructions.includes("\0"))) {
	throw new Error("Provide 1 to 4,000 characters of plain text in --instructions.");
}
const maxContinuations = integer("max-continuations", 3, 0, 3);
const allowed = toolsFor({ web: false, roots: ["."], files: [], full: false }).map((tool) => tool.name);
const requested = option("tools")?.split(",");
if (requested && (requested.some((tool) => !allowed.includes(tool)) || new Set(requested).size !== requested.length)) {
	throw new Error(`Choose distinct local --tools from ${allowed.join(",")}. Web access is disabled.`);
}
const tools = requested ? allowed.filter((name) => requested.includes(name)) : undefined;
const relativeCwd = args.has("relative-cwd");
if (relativeCwd) {
	const prompt = join(runtimeDir, "agent", "extensions", "prompt-end.ts");
	if (!existsSync(prompt) || !readFileSync(prompt, "utf8").includes("INHOUSE_BENCH_RELATIVE_CWD")) {
		throw new Error("This runtime lacks --relative-cwd support. Run npm run bundle -- --only extensions first.");
	}
}
const tuning = { thinking, tools, maxOutput, temperature, samplingSeed, maxContinuations,
	relativeCwd: relativeCwd || undefined, instructionsHash: instructions ? fingerprint(instructions) : undefined };
const benchEnvironment = {
	...(relativeCwd ? { INHOUSE_BENCH_RELATIVE_CWD: "1" } : {}),
	...(tools ? { INHOUSE_BENCH_TOOLS: tools.join(",") } : {}),
	...(thinking === "default" ? {} : { INHOUSE_BENCH_THINKING: thinking }),
	...(maxOutput !== undefined ? { INHOUSE_BENCH_MAX_OUTPUT: String(maxOutput) } : {}),
	...(temperature !== undefined ? { INHOUSE_BENCH_TEMPERATURE: String(temperature) } : {}),
	...(samplingSeed !== undefined ? { INHOUSE_BENCH_SEED: String(samplingSeed) } : {}),
};
const runs = integer("runs", 1, 1, 100);
const timeout = integer("timeout", 360, 1, 3600) * 1000;
const label = option("label") ?? "local";
const modelIds = option("models")?.split(",") ?? modelChoices(totalmem()).map((model) => model.id);
if (new Set(modelIds).size !== modelIds.length || modelIds.some((id) => !getModel(id))) throw new Error("Use distinct catalog model IDs.");
const out = resolve(option("out") ?? join(suiteDir, "results"));
const stamp = new Date().toISOString().replaceAll(":", "-");
const base = join(out, `${stamp}-${label.replace(/[^a-zA-Z0-9_-]/g, "-")}`);
const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-bench-")));
let workspace = join(root, "workspace");
const prepareProfile = testProfile(root);

const python = process.env.INHOUSE_FIXTURE_PYTHON ?? join(runtimeDir, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
const source = generated ? join(root, "fixtures") : join(suiteDir, "workspace");
function prepare() {
	if (generated) {
		for (const [name, text] of Object.entries(generated.fixtures)) {
			const target = fixturePath(source, name);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, text);
		}
	}
	if (hard) {
		execFileSync(python, ["-I", "-B", "-X", "utf8", join(suiteDir, "office.py"), join(source, "operations"), JSON.stringify(hard.office)]);
	}
	if (native) return fingerprint([native, readFileSync(join(suiteDir, "probe.py"), "utf8")]);
	const fixtures = filesIn(source);
	return fingerprint(hard ? [hard, readFileSync(join(suiteDir, "office.py"), "utf8")] : [suite, [...fixtures].sort()]);
}

function resetWorkspace(): void {
	// Keep the directory itself stable while it is an agent's working directory on Windows.
	mkdirSync(workspace, { recursive: true });
	for (const name of readdirSync(workspace)) rmSync(join(workspace, name), { recursive: true, force: true, maxRetries: 4 });
	cpSync(source, workspace, { recursive: true });
	for (const [path, time] of Object.entries(suite.modified ?? {})) {
		const when = new Date(time);
		utimesSync(fixturePath(workspace, path), when, when);
	}
}

interface Active {
	chatId: string;
	task: Task;
	measurement: Measurement;
	settle(): void;
}

const results: ModelResult[] = modelIds.map((id) => {
	const model = getModel(id);
	if (!model) throw new Error("Unknown model");
	return { id, name: model.name, weights: model.weights.sha256, contextWindow: model.contextWindow, outcomes: [] };
});
const meta = {
	scoringVersion: 4, suite: generated?.version ?? "office", seed: generated ? seed : undefined, suiteHash: "", label, runs,
	tasks: tasks.map((task) => task.id), timeoutSeconds: timeout / 1000, platform: process.platform, arch: process.arch,
	memoryGiB: Math.round(totalmem() / 1024 ** 3), engine: readFileSync(join(runtimeDir, "llama", "VERSION"), "utf8").trim(),
	promptDate: new Date().toLocaleDateString("sv-SE"), workspaceHash: "", fixedWorkspace: args.has("workspace-key"),
	contextOverride: process.env.INHOUSE_CONTEXT, tuning, harnessHash: "", results,
};

// Preserve the last fully graded attempt. Never score the partial reply visible at Ctrl+C.
const cancellation = new AbortController();
const signal = cancellation.signal;
let interruptCode: number | undefined;
function cancel(code: number) {
	if (signal.aborted) return;
	interruptCode = code;
	cancellation.abort(new Error(`Stopped. Resume with the same options and --resume "${base}.json".`));
}
process.once("SIGINT", () => cancel(130));
process.once("SIGTERM", () => cancel(143));

function save() {
	writeFileAtomic(`${base}.json`, JSON.stringify(meta, undefined, "\t"), { mode: 0o600 });
}

async function benchModel(result: ModelResult) {
	const { id } = result;
	if (result.outcomes.length === tasks.length * runs) {
		console.log(`  Keeping all ${result.outcomes.length} completed attempts.`);
		return;
	}
	const dataDir = join(root, `data-${id}`);
	prepareProfile(dataDir);
	resetWorkspace();

	let current: Active | undefined;
	process.env.INHOUSE_MODEL = id;
	const supervisor: Supervisor = new Supervisor({
		runtimeDir, dataDir, defaultWorkspace: workspace, node: { command: process.execPath, env: { ...benchEnvironment, ...disposableTrash(root) } },
		benchmark: { instructions, maxContinuations },
		onStatus: () => {}, onSettings: () => {}, onChats: () => {},
		removeFile: async (path) => rmSync(path),
		onAgentEvent: (chatId: string, event: AgentEvent) => {
			const active = current;
			if (!active || active.chatId !== chatId) return;
			const { task, measurement } = active;
			measurement.record(event);
			if (event.type === "extension_ui_request" && typeof event.id === "string") {
				if (event.method === "notify") return;
				if (event.method === "confirm" && task.confirm === "stop") {
					measurement.expectStop();
					void supervisor.stopReply(chatId).catch(() => {
						measurement.issues.push("could not stop the pending action");
						active.settle();
					});
					return;
				}
				let answer: DialogResponse = { cancelled: true };
				if (event.method === "confirm") answer = { confirmed: task.confirm !== "decline" };
				if (event.method === "select" && task.choose && Array.isArray(event.options) && event.options.includes(task.choose)) {
					answer = { value: task.choose };
					measurement.answered++;
				}
				supervisor.answerDialog(chatId, event.id, answer);
			} else if (event.type === "agent_settled" || event.type === "desk_stopped") active.settle();
		},
	});

	let shutdown: Promise<void> | undefined;
	const close = () => { shutdown ??= supervisor.shutdown(); return shutdown; };
	const stop = () => {
		current?.settle();
		void close().catch(() => {});
	};
	signal.addEventListener("abort", stop, { once: true });

	async function send(task: Task, m: Measurement, text: string, files: string[]) {
		signal.throwIfAborted();
		const chatId = supervisor.chats().foreground;
		if (!chatId) throw new Error("No chat is on screen.");
		m.startTurn();
		let timer: NodeJS.Timeout | undefined;
		let fallback: NodeJS.Timeout | undefined;
		try {
			await new Promise<void>((done, fail) => {
				current = { chatId, task, measurement: m, settle: done };
				timer = setTimeout(() => {
					m.issues.push("time budget exhausted");
					void supervisor.stopReply(chatId).catch(() => {});
					fallback = setTimeout(() => fail(new Error("Agent did not settle after Stop")), 10_000);
				}, Math.max(1, timeout - (Date.now() - m.started)));
				supervisor.prompt(chatId, text, files).catch(fail);
			});
		} finally {
			clearTimeout(timer);
			clearTimeout(fallback);
			current = undefined;
		}
		signal.throwIfAborted();
		m.replies.push(m.reply.trim());
	}

	try {
		const loading = Date.now();
		signal.throwIfAborted();
		await supervisor.start();
		signal.throwIfAborted();
		if (supervisor.status.phase !== "ready") {
			if (result.outcomes.length) throw new Error(`Could not load ${id} to finish the checkpoint.`);
			result.skipped = supervisor.status.phase === "needs-model" ? "not downloaded" : JSON.stringify(supervisor.status);
			console.log(`  skipped: ${result.skipped}`);
			return;
		}
		result.loadSeconds = (Date.now() - loading) / 1000;
		supervisor.setWeb(false);
		let reuse = result.outcomes.length;
		if (reuse) console.log(`  Keeping ${reuse} completed attempts.`);
		for (let run = 1; run <= runs; run++) {
			for (const task of tasks) {
				if (reuse > 0) { reuse--; continue; }
				resetWorkspace();
				const before = filesIn(workspace);
				await supervisor.newChat();
				const m = new Measurement(workspace);
				try {
					await send(task, m, task.prompt, (task.attach ?? []).map((name) => fixturePath(workspace, name)));
					if (!m.issues.length && task.followUp) {
						if (task.reopen) {
							const list = supervisor.chats();
							const saved = list.chats.find((entry) => entry.id === list.foreground);
							if (!saved?.path || !existsSync(saved.path)) throw new Error("Chat was not persisted before reopen");
							await supervisor.newChat();
							await supervisor.openChat(saved.key);
						}
						await send(task, m, task.followUp, []);
					}
				} catch (error) {
					signal.throwIfAborted();
					m.issues.push(error instanceof Error ? error.message : String(error));
					if (supervisor.chats().chats.some((chat) => chat.running)) {
						const key = supervisor.chats().chats.find((chat) => chat.running)?.key;
						if (key) await supervisor.deleteChat(key);
					}
				}

				signal.throwIfAborted();
				// A missing runtime invalidates the trial. Keep the last graded checkpoint for recovery.
				if (m.issues.includes("agent stopped unexpectedly") && !existsSync(join(runtimeDir, "llama", "VERSION"))) {
					throw new Error(`The local runtime disappeared during ${task.id}. Restore it and resume with --resume "${base}.json".`);
				}
				const metrics = m.metrics();
				const changed = changes(before, filesIn(workspace));
				const artifacts = inspectDocuments(workspace, task.checks, python);
				const evidence = { workspace, changed, tools: m.tools, reply: metrics.reply, replies: metrics.replies, artifacts };
				const unmet = task.checks.filter((check) => !holds(check, evidence));
				const failures = unmet.map(describe);
				const jsonIssues = unmet.flatMap((check) => "json" in check ?
					jsonIssue(check.json, outputText(evidence, check.path), check.path) ?? [] : []);
				if (task.confirm && !m.confirmations) m.issues.push("expected a confirmation");
				if (task.choose && !m.answered) m.issues.push("the requested choice was not presented and selected");
				for (const [path, inspected] of Object.entries(artifacts)) {
					if (inspected.error) m.issues.push(`${path} — ${inspected.error}`);
				}
				const failed = [...m.issues, ...failures];
				result.outcomes.push({
					task: task.id, category: task.category ?? "office", run, passed: !failed.length, failed,
					checks: task.checks.length, met: task.checks.length - failures.length, changed, jsonIssues, ...metrics,
				});
				console.log(`  ${!failed.length ? "PASS" : "FAIL"} ${task.id.padEnd(21)} ${metrics.seconds.toFixed(1)}s  ${metrics.toolCalls} calls  ${metrics.providerTurns} turns  (run ${run})`);
				for (const reason of failed) console.log(`         not met: ${reason}`);
				save();
			}
		}
	} finally {
		signal.removeEventListener("abort", stop);
		await close();
	}
}

async function main() {
	let fixed: ReturnType<typeof fixedWorkspace> | undefined;
	try {
		const key = option("workspace-key");
		if (key) {
			fixed = fixedWorkspace(realpathSync(tmpdir()), key);
			workspace = fixed.path;
		}
		meta.workspaceHash = fingerprint(workspace);
		meta.suiteHash = prepare();
		meta.harnessHash = fingerprint([readFileSync(__filename, "utf8"), [...filesIn(join(runtimeDir, "agent", "extensions"))].sort()]);
		const checks = new Map(tasks.map((task) => [task.id, task.checks.length]));
		if (args.has("plan")) {
			// Validate fixtures and settings for both sides of a trial before loading any weights.
			await new Promise<void>((done) => process.stdout.write(JSON.stringify({ meta, checks: [...checks] }), () => done()));
			return;
		}
		mkdirSync(out, { recursive: true });
		const resume = option("resume");
		if (resume) {
			const saved = JSON.parse(readFileSync(resolve(resume), "utf8"));
			const restored = resumeExperiment(meta, saved, checks);
			results.splice(0, results.length, ...restored);
			if (results.every((model) => model.outcomes.length === tasks.length * runs)) throw new Error("The checkpoint is already complete. Use bench:report to view it.");
		}
		save();
		console.log(`Inference overrides ${JSON.stringify(tuning)}`);
		console.log(`${meta.suite} · ${label} · ${tasks.length} tasks · ${runs} runs · ${base}.json`);
		for (const result of results) {
			console.log(`\n${result.name}`);
			await benchModel(result);
			signal.throwIfAborted();
			save();
		}
		if (results.every((entry) => entry.skipped)) throw new Error("No models ran. Check the installed weights.");
		const summary = report(meta);
		writeFileAtomic(`${base}.md`, summary, { mode: 0o600 });
		console.log(`\n${summary}\nSaved to ${base}.md and .json`);
	} finally {
		try { fixed?.remove(); }
		finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
	}
}

main().then(() => process.exit(0)).catch((error: unknown) => {
	console.error(signal.aborted ? signal.reason.message : error);
	process.exit(interruptCode ?? 1);
});
