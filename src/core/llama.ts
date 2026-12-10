import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { CatalogModel } from "../shared/types.ts";

const START_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 300;

export interface LlamaServer {
	port: number;
	apiKey: string;
	stop(): Promise<void>;
	/** Resolves when the process exits for any reason. */
	exited: Promise<number | null>;
}

export interface LlamaOptions {
	/** llama-server executable. */
	binary: string;
	model: CatalogModel;
	weightsPath: string;
	mmprojPath?: string;
	logFile: string;
	/** Records the server's pid so a crashed app can clean up on the next launch. */
	pidFile: string;
	signal?: AbortSignal;
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => {
				if (address && typeof address === "object") resolve(address.port);
				else reject(new Error("Could not find a free port."));
			});
		});
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailOf(file: string, lines: number): string {
	try {
		return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
	} catch {
		return "";
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Stops a llama-server left behind by a previous run that did not shut down
 * cleanly. The pid is only signalled if it still belongs to llama-server, and
 * we wait briefly for it to exit so its memory is released before a new server starts.
 */
export async function stopStaleServer(pidFile: string): Promise<void> {
	if (!existsSync(pidFile)) return;
	try {
		const { pid, binary } = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number; binary: string };
		if (Number.isInteger(pid) && pid > 0) {
			let signalled = false;
			if (process.platform === "win32") {
				const ps = spawnSync(
					"powershell.exe",
					["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ExecutablePath`],
					{ encoding: "utf8" },
				);
				if (ps.status === 0 && ps.stdout.trim().toLowerCase() === binary.toLowerCase()) {
					process.kill(pid);
					signalled = true;
				}
			} else {
				const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
				if (ps.status === 0 && ps.stdout.includes(binary)) {
					process.kill(pid, "SIGTERM");
					signalled = true;
				}
			}
			if (signalled) {
				const deadline = Date.now() + 3_000;
				while (isProcessAlive(pid) && Date.now() < deadline) await sleep(100);
				if (isProcessAlive(pid)) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						// Already exited.
					}
				}
			}
		}
	} catch {
		// Stale or unreadable pid file.
	}
	rmSync(pidFile, { force: true });
}

export async function startLlamaServer(options: LlamaOptions): Promise<LlamaServer> {
	const port = await freePort();
	const apiKey = randomBytes(24).toString("hex");
	const args = [
		"--model", options.weightsPath,
		"--alias", options.model.id,
		"--host", "127.0.0.1",
		"--port", String(port),
		"--ctx-size", String(options.model.contextWindow),
		"--parallel", "1",
		"--n-gpu-layers", "99",
		"--flash-attn", "on",
		"--cache-type-k", "q8_0",
		"--cache-type-v", "q8_0",
		"--jinja",
		"--no-ui",
		...(options.mmprojPath ? ["--mmproj", options.mmprojPath] : []),
	];

	const log = openSync(options.logFile, "w");
	let child: ChildProcess;
	try {
		// The key goes through the environment so it never shows up in `ps`.
		child = spawn(options.binary, args, {
			stdio: ["ignore", log, log],
			env: { ...process.env, LLAMA_API_KEY: apiKey },
		});
	} finally {
		closeSync(log);
	}

	let exitCode: number | null | undefined;
	const exited = new Promise<number | null>((resolve) => {
		child.once("exit", (code) => {
			exitCode = code;
			rmSync(options.pidFile, { force: true });
			resolve(code);
		});
		child.once("error", () => {
			exitCode = null;
			resolve(null);
		});
	});
	if (child.pid) writeFileSync(options.pidFile, JSON.stringify({ pid: child.pid, binary: options.binary }));

	const stop = async (): Promise<void> => {
		if (exitCode !== undefined) return;
		if (process.platform === "win32") {
			child.kill();
			await exited;
			return;
		}
		child.kill("SIGTERM");
		const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
		await exited;
		clearTimeout(killTimer);
	};

	const deadline = Date.now() + START_TIMEOUT_MS;
	while (true) {
		if (exitCode !== undefined) {
			throw new Error(`The model engine stopped while starting.\n${tailOf(options.logFile, 12)}`);
		}
		if (options.signal?.aborted) {
			await stop();
			throw new Error("Cancelled.");
		}
		if (Date.now() > deadline) {
			await stop();
			throw new Error(`The model engine took too long to start.\n${tailOf(options.logFile, 12)}`);
		}
		try {
			// /health answers 503 while the model is still loading.
			const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) });
			if (response.ok) break;
		} catch {
			// Not listening yet.
		}
		await sleep(POLL_INTERVAL_MS);
	}

	return { port, apiKey, stop, exited };
}

export function llamaBinary(runtimeDir: string): string {
	return join(runtimeDir, "llama", process.platform === "win32" ? "llama-server.exe" : "llama-server");
}
