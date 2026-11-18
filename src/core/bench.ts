/**
 * Runs a set of office tasks against one or more catalog models, checks the
 * results and times them.
 *
 *   npm run bench -- --models ling-3.0-tiny-q4,sharp-spark-x2.6-4b-q6 --runs 3
 *
 * The tasks and their checks are data (bench/tasks.json, bench/workspace); see
 * bench/README.md. Like the smoke test this uses build/runtime and never
 * downloads weights: a model that is not on disk is skipped.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { isToolCollection } from "../../agent/extensions/tool-catalog.ts";
import type { AgentEvent } from "../shared/types.ts";
import { getModel, modelChoices } from "./models.ts";
import { Supervisor } from "./supervisor.ts";

type Check =
	| { reply: string }
	| { replyLacks: string }
	| { tool: string }
	| { maxWords: number }
	| { file: string; matches: string }
	| { exists: string }
	| { gone: string };

interface Task {
	id: string;
	title: string;
	prompt: string;
	/** Files in the workspace to attach to the message. */
	attach?: string[];
	checks: Check[];
}

interface Suite {
	/** Modification times to give files in the workspace, by path. */
	modified?: Record<string, string>;
	tasks: Task[];
}

interface Outcome {
	task: string;
	run: number;
	passed: boolean;
	/** Descriptions of the checks that failed. */
	failed: string[];
	checks: number;
	seconds: number;
	/** Until the first word of the answer appeared, thinking included. */
	firstWordSeconds?: number;
	toolCalls: number;
	toolErrors: number;
	outputTokens: number;
	reply: string;
}

interface ModelResult {
	id: string;
	name: string;
	loadSeconds?: number;
	skipped?: string;
	outcomes: Outcome[];
}

const TASK_TIMEOUT_MS = 6 * 60_000;

function option(name: string): string | undefined {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? undefined : process.argv[index + 1];
}

const suiteDir = resolve(option("suite") ?? "bench");
const suite = JSON.parse(readFileSync(join(suiteDir, "tasks.json"), "utf8")) as Suite;
const only = option("tasks")?.split(",");
const tasks = suite.tasks.filter((task) => !only || only.includes(task.id));
const runs = Math.max(1, Number(option("runs") ?? 1));
const modelIds = option("models")?.split(",") ?? modelChoices(totalmem()).map((model) => model.id);
const requestedCollection = option("collection") ?? "general";
if (!isToolCollection(requestedCollection)) throw new Error(`Unknown tool collection: ${requestedCollection}`);
const collection = requestedCollection;

// Everything happens in a throwaway folder, with a home folder of its own so
// that the delete task fills a pretend Trash instead of the real one. The
// models are still found where the app and Hugging Face keep them.
const root = realpathSync(mkdtempSync(join(tmpdir(), "inhouse-bench-")));
const workspace = join(root, "workspace");
const realHome = homedir();
process.env.HF_HUB_CACHE ??= join(process.env.HF_HOME ?? join(realHome, ".cache", "huggingface"), "hub");
const appModels = join(realHome, "Library", "Application Support", "Inhouse", "models");
process.env.HOME = join(root, "home");
mkdirSync(join(root, "home", ".Trash"), { recursive: true });

function resetWorkspace(): void {
	rmSync(workspace, { recursive: true, force: true });
	cpSync(join(suiteDir, "workspace"), workspace, { recursive: true });
	for (const [path, time] of Object.entries(suite.modified ?? {})) {
		const when = new Date(time);
		utimesSync(join(workspace, path), when, when);
	}
}

interface Run {
	started: number;
	reply: string;
	firstWord?: number;
	tools: Array<{ name: string; isError?: boolean }>;
	outputTokens: number;
	settle(): void;
}

function describe(check: Check): string {
	if ("reply" in check) return `the reply has /${check.reply}/`;
	if ("replyLacks" in check) return `the reply does not have /${check.replyLacks}/`;
	if ("tool" in check) return `used the ${check.tool} tool`;
	if ("maxWords" in check) return `the reply is at most ${check.maxWords} words`;
	if ("file" in check) return `${check.file} has /${check.matches}/`;
	if ("exists" in check) return `${check.exists} is still there`;
	return `${check.gone} is gone`;
}

function holds(check: Check, run: Run): boolean {
	const matches = (pattern: string, text: string) => new RegExp(pattern, "i").test(text);
	if ("reply" in check) return matches(check.reply, run.reply);
	if ("replyLacks" in check) return !matches(check.replyLacks, run.reply);
	if ("tool" in check) return run.tools.some((tool) => !tool.isError && matches(`^(${check.tool})$`, tool.name));
	if ("maxWords" in check) return run.reply.trim().split(/\s+/).length <= check.maxWords;
	if ("file" in check) {
		const path = join(workspace, check.file);
		return existsSync(path) && matches(check.matches, readFileSync(path, "utf8"));
	}
	if ("exists" in check) return existsSync(join(workspace, check.exists));
	return !existsSync(join(workspace, check.gone));
}

async function benchModel(id: string): Promise<ModelResult> {
	const model = getModel(id);
	if (!model) return { id, name: id, skipped: "not in the catalog", outcomes: [] };
	const result: ModelResult = { id, name: model.name, outcomes: [] };

	const dataDir = join(root, `data-${id}`);
	mkdirSync(dataDir, { recursive: true });
	if (existsSync(appModels)) symlinkSync(appModels, join(dataDir, "models"));
	resetWorkspace();

	let current: Run | undefined;
	process.env.INHOUSE_MODEL = id;
	const supervisor: Supervisor = new Supervisor({
		runtimeDir: resolve(process.env.INHOUSE_RUNTIME ?? join("build", "runtime")),
		dataDir,
		defaultWorkspace: workspace,
		node: { command: process.execPath, env: {} },
		onStatus: () => {},
		onSettings: () => {},
		onChats: () => {},
		removeFile: async (path) => rmSync(path),
		onAgentEvent: (chatId: string, event: AgentEvent) => {
			const run = current;
			if (!run) return;
			if (event.type === "message_update") {
				const delta = event.assistantMessageEvent as { type: string; delta?: string };
				if (delta.type === "text_delta" && delta.delta) {
					if (delta.delta.trim()) run.firstWord ??= Date.now();
					run.reply += delta.delta;
				}
			} else if (event.type === "message_end") {
				const message = event.message as { role?: string; usage?: { output?: number } };
				if (message.role === "assistant") run.outputTokens += message.usage?.output ?? 0;
			} else if (event.type === "tool_execution_start") {
				// What the model wrote before a tool call is not the answer.
				run.reply = "";
				run.firstWord = undefined;
				run.tools.push({ name: event.toolName as string });
			} else if (event.type === "tool_execution_end") {
				const tool = run.tools.at(-1);
				if (tool) tool.isError = event.isError as boolean;
			} else if (event.type === "extension_ui_request") {
				// The user's part: yes to a confirmation, no answer to a question.
				const answer = event.method === "confirm" ? { confirmed: true } : { cancelled: true as const };
				supervisor.answerDialog(chatId, event.id as string, answer);
			} else if (event.type === "agent_settled") {
				run.settle();
			}
		},
	});

	try {
		const loading = Date.now();
		await supervisor.start();
		if (supervisor.status.phase !== "ready") {
			result.skipped = supervisor.status.phase === "needs-model" ? "not downloaded" : JSON.stringify(supervisor.status);
			return result;
		}
		result.loadSeconds = (Date.now() - loading) / 1000;
		// The tasks are about files; searching the web would only add noise to the timings.
		supervisor.setWeb(false);

		for (let run = 1; run <= runs; run++) {
			for (const task of tasks) {
				resetWorkspace();
				await supervisor.newChat();
				const chatId = supervisor.chats().foreground;
				if (!chatId) throw new Error("No chat is on screen.");

				let timedOut = false;
				const state = await new Promise<Run>((done, fail) => {
					const started: Run = { started: Date.now(), reply: "", tools: [], outputTokens: 0, settle: () => done(started) };
					current = started;
					const timer = setTimeout(() => {
						timedOut = true;
						void supervisor.stopReply(chatId);
					}, TASK_TIMEOUT_MS);
					started.settle = () => {
						clearTimeout(timer);
						done(started);
					};
					supervisor.prompt(chatId, task.prompt, (task.attach ?? []).map((file) => join(workspace, file)), collection).catch(fail);
				});
				const seconds = (Date.now() - state.started) / 1000;
				current = undefined;

				const failed = task.checks.filter((check) => !holds(check, state)).map(describe);
				if (timedOut) failed.unshift(`finished within ${TASK_TIMEOUT_MS / 60_000} minutes`);
				const outcome: Outcome = {
					task: task.id,
					run,
					passed: failed.length === 0,
					failed,
					checks: task.checks.length,
					seconds,
					firstWordSeconds: state.firstWord ? (state.firstWord - state.started) / 1000 : undefined,
					toolCalls: state.tools.length,
					toolErrors: state.tools.filter((tool) => tool.isError).length,
					outputTokens: state.outputTokens,
					reply: state.reply.trim(),
				};
				result.outcomes.push(outcome);
				console.log(`  ${outcome.passed ? "PASS" : "FAIL"} ${task.id.padEnd(14)} ${seconds.toFixed(1).padStart(6)}s  ${state.tools.length} tool calls${runs > 1 ? `  (run ${run})` : ""}`);
				for (const reason of failed) console.log(`         not met: ${reason}`);
				// The chat is marked free a moment after its reply settles.
				while (supervisor.chats().chats.some((chat) => chat.running)) await new Promise((done) => setTimeout(done, 50));
			}
		}
	} finally {
		await supervisor.shutdown();
	}
	return result;
}

const median = (values: number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length === 0 ? 0 : sorted.length % 2 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};
const seconds = (value: number): string => `${value.toFixed(1)}s`;

function report(results: ModelResult[]): string {
	const ran = results.filter((result) => !result.skipped);
	const lines = [`# Inhouse benchmark`, "", `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC · ${collection} tools · ${tasks.length} tasks · ${runs} run${runs > 1 ? "s" : ""} each · ${Math.round(totalmem() / 1024 ** 3)} GB of memory`, ""];
	for (const result of results.filter((entry) => entry.skipped)) lines.push(`${result.name} was skipped: ${result.skipped}.`, "");

	lines.push("## Summary", "", `| | ${ran.map((result) => result.name).join(" | ")} |`, `| --- | ${ran.map(() => "---").join(" | ")} |`);
	const row = (label: string, value: (result: ModelResult) => string) => lines.push(`| ${label} | ${ran.map(value).join(" | ")} |`);
	row("Tasks passed", (result) => {
		const passed = result.outcomes.filter((outcome) => outcome.passed).length;
		return `${passed} of ${result.outcomes.length} (${Math.round((100 * passed) / result.outcomes.length)}%)`;
	});
	row("Checks met", (result) => {
		const all = result.outcomes.reduce((sum, outcome) => sum + outcome.checks, 0);
		const met = all - result.outcomes.reduce((sum, outcome) => sum + outcome.failed.length, 0);
		return `${Math.round((100 * met) / all)}%`;
	});
	row("Time per task, median", (result) => seconds(median(result.outcomes.map((outcome) => outcome.seconds))));
	row("Time for all tasks, per run", (result) => seconds(result.outcomes.reduce((sum, outcome) => sum + outcome.seconds, 0) / runs));
	row("Wait for the first word, median", (result) => seconds(median(result.outcomes.flatMap((outcome) => (outcome.firstWordSeconds === undefined ? [] : [outcome.firstWordSeconds])))));
	row("Tokens written per second, tool time included", (result) => {
		const total = result.outcomes.reduce((sum, outcome) => sum + outcome.seconds, 0);
		return (result.outcomes.reduce((sum, outcome) => sum + outcome.outputTokens, 0) / total).toFixed(1);
	});
	row("Tool calls refused or failed", (result) => String(result.outcomes.reduce((sum, outcome) => sum + outcome.toolErrors, 0)));
	row("Tool calls per task, median", (result) => String(median(result.outcomes.map((outcome) => outcome.toolCalls))));
	row("Time to load", (result) => seconds(result.loadSeconds ?? 0));

	lines.push("", "## By task", "", "Passes out of runs, and the median time.", "", `| Task | ${ran.map((result) => result.name).join(" | ")} |`, `| --- | ${ran.map(() => "---").join(" | ")} |`);
	for (const task of tasks) {
		const cells = ran.map((result) => {
			const outcomes = result.outcomes.filter((outcome) => outcome.task === task.id);
			return `${outcomes.filter((outcome) => outcome.passed).length}/${outcomes.length} · ${seconds(median(outcomes.map((outcome) => outcome.seconds)))}`;
		});
		lines.push(`| ${task.title} | ${cells.join(" | ")} |`);
	}

	lines.push("", "## Failures", "");
	let any = false;
	for (const result of ran) {
		for (const outcome of result.outcomes.filter((entry) => !entry.passed)) {
			any = true;
			lines.push(`- **${result.name}**, ${outcome.task}, run ${outcome.run}: ${outcome.failed.join("; ")}`);
		}
	}
	if (!any) lines.push("None.");
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const results: ModelResult[] = [];
	try {
		for (const id of modelIds) {
			console.log(`\n${getModel(id)?.name ?? id}`);
			const result = await benchModel(id);
			if (result.skipped) console.log(`  skipped: ${result.skipped}`);
			results.push(result);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	const text = report(results);
	const out = join(suiteDir, "results");
	mkdirSync(out, { recursive: true });
	const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
	writeFileSync(join(out, `${stamp}.md`), text);
	writeFileSync(join(out, `${stamp}.json`), JSON.stringify({ collection, runs, results }, undefined, "\t"));
	console.log(`\n${text}\nSaved to ${join(out, `${stamp}.md`)} (replies are in the .json next to it).`);
}

main()
	.then(() => process.exit(0))
	.catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
