import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const runtime = fileURLToPath(new URL("../../../", import.meta.url));
const windows = process.platform === "win32";
const python = process.env.INHOUSE_PYTHON ?? join(runtime, "python", windows ? "python.exe" : "bin/python3");
const ocr = join(runtime, "bin", windows ? "tesseract.exe" : "tesseract");

/** Use the bundled interpreter in isolated mode. Content never becomes Python code or command-line text. */
export async function runDocumentTool(tool: "extract" | "export", args: string[], signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const script = fileURLToPath(new URL(`./${tool}.py`, import.meta.url));
	return new Promise((resolve, reject) => {
		execFile(python, ["-I", "-B", "-X", "utf8", script, ...args], {
			signal, timeout: 150_000, maxBuffer: 64 * 1024, windowsHide: true, env: { ...process.env, INHOUSE_OCR: ocr },
		}, (error, stdout, stderr) => {
			if (signal?.aborted) return reject(signal.reason);
			if (error?.killed) return reject(new Error("Document processing took too long. Try a smaller section."));
			if (error) return reject(new Error(stderr.trim().slice(-800) || error.message));
			resolve(stdout);
		});
	});
}

export async function extractDocument(path: string, page: number, signal?: AbortSignal): Promise<{ text: string; warning?: string }> {
	const work = await mkdtemp(join(tmpdir(), "inhouse-parse-"));
	try {
		const output = join(work, "document.txt");
		const meta = JSON.parse(await runDocumentTool("extract", [path, output, String(page)], signal));
		const text = await readFile(output, { encoding: "utf8", signal });
		if (!text.trim()) throw new Error("No readable text found. Check the source or try another page.");
		return { text, warning: meta.warning || undefined };
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}
