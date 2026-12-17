import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { TOOL_CATALOG } from "../../agent/extensions/tool-catalog.ts";
import type { AgentEvent, CatalogModel, DialogResponse } from "../shared/types.ts";
import { writeFileAtomic } from "./files.ts";

const PROVIDER = "local";
const COMMAND_TIMEOUT_MS = 30_000;

export interface AgentOptions {
	/** A Node.js runtime: the executable plus any environment it needs. */
	node: { command: string; env: Record<string, string> };
	runtimeDir: string;
	dataDir: string;
	/** Working directory of the agent; the folder the user shared. */
	workspace: string;
	accessFile: string;
	systemPrompt: string;
	model: CatalogModel;
	llama: { port: number; apiKey: string };
	logFile: string;
	onEvent(event: AgentEvent): void;
}

export interface Agent {
	prompt(message: string): Promise<void>;
	abort(): Promise<void>;
	newSession(): Promise<void>;
	switchSession(path: string): Promise<void>;
	/** The current conversation as pi's AgentMessage objects. */
	getMessages(): Promise<unknown[]>;
	/** Where the current conversation is saved, once it has a file. */
	getSessionFile(): Promise<string | undefined>;
	answerDialog(id: string, response: DialogResponse): void;
	stop(): Promise<void>;
	exited: Promise<number | null>;
}

interface RpcResponse {
	type: "response";
	id?: string;
	command: string;
	success: boolean;
	error?: string;
	data?: unknown;
}

/** pi's settings and model list live in the app's own directory, never ~/.pi. */
function writeAgentConfig(agentDir: string, options: AgentOptions): void {
	mkdirSync(agentDir, { recursive: true });
	const { model, llama } = options;
	const models = {
		providers: {
			[PROVIDER]: {
				baseUrl: `http://127.0.0.1:${llama.port}/v1`,
				api: "openai-completions",
				apiKey: llama.apiKey,
				compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
				models: [
					{
						id: model.id,
						name: model.name,
						reasoning: model.reasoning,
						input: model.input,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
					},
				],
			},
		},
	};
	const settings = {
		defaultProvider: PROVIDER,
		defaultModel: model.id,
		defaultThinkingLevel: model.reasoning ? "low" : "off",
		quietStartup: true,
		enableInstallTelemetry: false,
		enableAnalytics: false,
		// Leave room for a reply and keep recent turns verbatim within a small window.
		compaction: {
			enabled: true,
			// pi itself holds back 4,096 tokens when sizing a reply, so the tidy-up
			// has to start earlier than that or it never gets the chance.
			reserveTokens: Math.max(6144, Math.min(model.maxTokens, Math.floor(model.contextWindow / 4))),
			keepRecentTokens: Math.floor(model.contextWindow / 4),
		},
	};
	writeFileAtomic(join(agentDir, "models.json"), JSON.stringify(models, undefined, "\t"), { mode: 0o600 });
	writeFileAtomic(join(agentDir, "settings.json"), JSON.stringify(settings, undefined, "\t"));
}

export function startAgent(options: AgentOptions): Agent {
	const isWin = process.platform === "win32";
	const agentRoot = join(options.runtimeDir, "agent");
	const pythonBin = isWin ? join(options.runtimeDir, "python") : join(options.runtimeDir, "python", "bin");
	const pythonExe = join(pythonBin, isWin ? "python.exe" : "python3");
	const agentDir = join(options.dataDir, "agent");
	const sessionDir = join(options.dataDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	writeAgentConfig(agentDir, options);

	const extensions = ["guard.ts", "prompt-end.ts", "local-model.ts", ...TOOL_CATALOG.flatMap((tool) => tool.extension ? [tool.extension] : [])];
	const args = [
		join(agentRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "rpc-entry.js"),
		"--provider", PROVIDER,
		"--model", options.model.id,
		"--system-prompt", options.systemPrompt,
		"--tools", TOOL_CATALOG.map((tool) => tool.name).join(","),
		"--session-dir", sessionDir,
		// Load only what ships with the app: nothing from ~/.pi or the shared folder.
		"--no-extensions",
		...extensions.flatMap((extension) => ["--extension", join(agentRoot, "extensions", extension)]),
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-approve",
		"--offline",
	];

	// A minimal environment: no provider keys or shell configuration leak in.
	const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
	const systemPath = isWin ? [join(systemRoot, "System32"), systemRoot] : ["/usr/bin", "/bin"];
	const env: Record<string, string> = {
		...options.node.env,
		...(isWin
			? {
					USERPROFILE: process.env.USERPROFILE ?? "",
					APPDATA: process.env.APPDATA ?? "",
					LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
					SystemRoot: systemRoot,
					ComSpec: process.env.ComSpec ?? join(systemRoot, "System32", "cmd.exe"),
					PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
					TEMP: process.env.TEMP ?? "",
					TMP: process.env.TMP ?? "",
				}
			: {
					HOME: process.env.HOME ?? "",
					USER: process.env.USER ?? "",
					LANG: process.env.LANG ?? "en_US.UTF-8",
					TMPDIR: process.env.TMPDIR ?? "/tmp",
				}),
		PATH: [pythonBin, join(options.runtimeDir, "bin"), ...systemPath].join(delimiter),
		PI_CODING_AGENT_DIR: agentDir,
		PI_SKIP_VERSION_CHECK: "1",
		PI_DDGS_PYTHON: pythonExe,
		INHOUSE_PYTHON: pythonExe,
		...(isWin ? { INHOUSE_MARKITDOWN_PYTHON: pythonExe } : { INHOUSE_MARKITDOWN: join(pythonBin, "markitdown") }),
		INHOUSE_ACCESS_FILE: options.accessFile,
		// Keep Python from writing .pyc files into the bundled app directory.
		PYTHONDONTWRITEBYTECODE: "1",
	};

	const log = openSync(options.logFile, "w");
	let child: ChildProcess;
	try {
		child = spawn(options.node.command, args, { cwd: options.workspace, env, stdio: ["pipe", "pipe", log] });
	} finally {
		closeSync(log);
	}

	let stopped = false;
	let nextId = 0;
	const pending = new Map<string, { resolve(response: RpcResponse): void; reject(error: Error): void }>();
	const rejectPending = (error: Error) => {
		for (const request of pending.values()) request.reject(error);
		pending.clear();
	};
	child.stdin?.on("error", () => rejectPending(new Error("The assistant stopped accepting commands.")));

	const exited = new Promise<number | null>((resolve) => {
		const finish = (code: number | null) => {
			stopped = true;
			rejectPending(new Error("The assistant stopped."));
			resolve(code);
		};
		child.once("exit", finish);
		child.once("error", () => finish(null));
	});

	const handleLine = (line: string): void => {
		if (!line.trim()) return;
		let message: AgentEvent | RpcResponse;
		try {
			message = JSON.parse(line) as AgentEvent | RpcResponse;
		} catch {
			return;
		}
		if (message.type === "response") {
			const response = message as RpcResponse;
			const request = response.id ? pending.get(response.id) : undefined;
			if (response.id) pending.delete(response.id);
			request?.resolve(response);
			return;
		}
		options.onEvent(message as AgentEvent);
	};

	// Records end at "\n" only: U+2028/U+2029 are legal inside JSON strings,
	// so a generic line reader would split events in half.
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		buffer += decoder.write(chunk);
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			handleLine(buffer.slice(0, newline).replace(/\r$/, ""));
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
		}
	});

	const write = (payload: object): void => {
		if (stopped || !child.stdin?.writable) throw new Error("The assistant is not running.");
		child.stdin.write(`${JSON.stringify(payload)}\n`);
	};

	const send = (command: object): Promise<RpcResponse> => {
		const id = `desk-${++nextId}`;
		return new Promise<RpcResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error("The assistant did not respond."));
			}, COMMAND_TIMEOUT_MS);
			pending.set(id, {
				resolve: (response) => {
					clearTimeout(timer);
					if (response.success) resolve(response);
					else reject(new Error(response.error ?? `${response.command} failed`));
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				write({ ...command, id });
			} catch (error) {
				pending.delete(id);
				clearTimeout(timer);
				reject(error as Error);
			}
		});
	};

	return {
		exited,
		async prompt(message) {
			await send({ type: "prompt", message });
		},
		async abort() {
			await send({ type: "abort" });
		},
		async newSession() {
			await send({ type: "new_session" });
		},
		async switchSession(path) {
			await send({ type: "switch_session", sessionPath: path });
		},
		async getMessages() {
			const response = await send({ type: "get_messages" });
			return (response.data as { messages?: unknown[] } | undefined)?.messages ?? [];
		},
		async getSessionFile() {
			const response = await send({ type: "get_state" });
			return (response.data as { sessionFile?: string } | undefined)?.sessionFile;
		},
		answerDialog(id, response) {
			write({ type: "extension_ui_response", id, ...response });
		},
		async stop() {
			if (stopped) return;
			if (isWin) {
				child.kill();
				await exited;
				return;
			}
			child.kill("SIGTERM");
			const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
			await exited;
			clearTimeout(killTimer);
		},
	};
}
