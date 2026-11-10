/**
 * Enhanced read - lets `read` fetch http(s) URLs, list directories, and
 * convert common documents to Markdown, with text windows sized for a small
 * model.
 *
 * Small models pass URLs, directories, or Office/PDF files to `read`. pi's
 * built-in `read` only reads local text and images, so this extension
 * replaces it:
 * - http(s) paths are fetched, then read like a local file
 * - directories are listed through the built-in ls implementation
 * - PDF, Word, Excel, PowerPoint, EPUB, and similar files are converted
 *   to Markdown with the `markitdown` CLI, then read as text
 * - when the current model does not support image input, local and remote
 *   images are converted to Markdown with markitdown plus OCR (tesseract)
 *   instead of being omitted
 * - other images go to the built-in read, which resizes and attaches them
 * - text is read here: at most 200 lines or 8 KB at a time, each line
 *   prefixed with its number (`42│`), so the model can page with offset
 *
 * HTML main content is extracted to Markdown with Defuddle before the line
 * window is applied. Other text and JSON responses are kept as-is.
 *
 * The app passes its bundled markitdown through INHOUSE_MARKITDOWN. Without
 * it, markitdown comes from a `.venv` beside the extension or from PATH.
 *
 * This started as pi-slm's examples/extensions/enhanced-read.ts and moved
 * here so that vendor/pi can stay an unmodified copy of pi.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import {
	type AgentToolResult,
	type AgentToolUpdateCallback,
	createLsToolDefinition,
	createReadToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ReadToolDetails,
	type ReadToolInput,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { isRefusedAddress, safeFetch } from "./safe-fetch.ts";
import { Defuddle } from "defuddle/node";
import { Type } from "typebox";
import { detectImageType, detectImageTypeOfFile } from "./image-type.ts";

const FETCH_TIMEOUT_MS = 30_000;
const MARKITDOWN_TIMEOUT_MS = 120_000;
const TESSERACT_TIMEOUT_MS = 60_000;
const VENV_SETUP_TIMEOUT_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const READ_MAX_LINES = 200;
const READ_MAX_BYTES = 8 * 1024;
const MARKITDOWN_INSTALL = "pip install 'markitdown[pdf,docx,pptx,xlsx,xls,outlook]'";

export interface EnhancedReadOptions {
	/** Absolute path to a markitdown executable. */
	markitdownBin?: string;
	/** Directory containing `requirements.txt` and optional `.venv`. */
	bundleDir?: string;
	/** Create `.venv` and pip-install requirements.txt when the CLI is missing. */
	ensureBundle?: boolean;
}

type MarkitdownCommand = (signal?: AbortSignal, onInstall?: () => void) => Promise<string>;

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/bmp": ".bmp",
	"image/gif": ".gif",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/png": ".png",
	"image/webp": ".webp",
};

const IMAGE_FILE_EXTENSIONS = new Set([".bmp", ".gif", ".jpeg", ".jpg", ".png", ".webp"]);

const NON_VISION_IMAGE_FALLBACK =
	"[No text could be extracted from this image. The current model does not support image input.]\n";

const CONVERTIBLE_EXTENSIONS = new Set([
	".pdf",
	".doc",
	".docx",
	".ppt",
	".pptx",
	".xls",
	".xlsx",
	".xlsm",
	".odt",
	".ods",
	".odp",
	".rtf",
	".epub",
	".msg",
	".ipynb",
]);

const DOCUMENT_MIME_EXTENSIONS: Record<string, string> = {
	"application/pdf": ".pdf",
	"application/msword": ".doc",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.ms-powerpoint": ".ppt",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.ms-excel": ".xls",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.ms-excel.sheet.macroenabled.12": ".xlsm",
	"application/vnd.oasis.opendocument.text": ".odt",
	"application/vnd.oasis.opendocument.spreadsheet": ".ods",
	"application/vnd.oasis.opendocument.presentation": ".odp",
	"application/rtf": ".rtf",
	"text/rtf": ".rtf",
	"application/epub+zip": ".epub",
	"application/vnd.ms-outlook": ".msg",
	"application/x-ipynb+json": ".ipynb",
};

const DOCUMENT_TYPES_LABEL = "pdf, doc, docx, ppt, pptx, xls, xlsx, xlsm, odt, ods, odp, rtf, epub, msg, ipynb";

function normalizeReadPath(path: string): string {
	const trimmed = path.trim();
	return trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
}

function isDirectoryReadError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if ("code" in error && error.code === "EISDIR") return true;
	return error instanceof Error && error.message.includes("EISDIR");
}

function parseHttpUrl(path: string): URL | undefined {
	if (!/^https?:\/\//i.test(path)) return undefined;
	try {
		const url = new URL(path);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url;
	} catch {
		return undefined;
	}
}

const NARROW_NO_BREAK_SPACE = "\u202F";

function resolveLocalPath(filePath: string, cwd: string): string {
	if (filePath === "~") return homedir();
	if (filePath.startsWith("~/")) return resolve(homedir(), filePath.slice(2));
	return isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
}

async function localPathExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

/** Match built-in read path fallbacks (macOS screenshot NNBSP, NFD, curly quotes). */
async function resolveExistingLocalPath(filePath: string, cwd: string): Promise<string> {
	const resolved = resolveLocalPath(filePath, cwd);
	if (await localPathExists(resolved)) return resolved;

	const amPmVariant = resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
	if (amPmVariant !== resolved && (await localPathExists(amPmVariant))) return amPmVariant;

	const nfdVariant = resolved.normalize("NFD");
	if (nfdVariant !== resolved && (await localPathExists(nfdVariant))) return nfdVariant;

	const curlyVariant = resolved.replace(/'/g, "\u2019");
	if (curlyVariant !== resolved && (await localPathExists(curlyVariant))) return curlyVariant;

	const nfdCurlyVariant = nfdVariant.replace(/'/g, "\u2019");
	if (nfdCurlyVariant !== resolved && (await localPathExists(nfdCurlyVariant))) return nfdCurlyVariant;

	return resolved;
}

function contentTypeMime(contentType: string | null): string {
	return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function charsetFromContentType(contentType: string | null): string {
	const match = contentType?.match(/charset\s*=\s*["']?([^;"'\s]+)/i);
	const charset = match?.[1]?.trim();
	return charset && charset.length > 0 ? charset : "utf-8";
}

function decodeText(buffer: Buffer, contentType: string | null): string {
	const charset = charsetFromContentType(contentType);
	try {
		return new TextDecoder(charset, { fatal: false }).decode(buffer);
	} catch {
		return buffer.toString("utf-8");
	}
}

async function htmlToMarkdown(html: string, url: string): Promise<string> {
	const extracted = await Defuddle(html, url, {
		markdown: true,
		useAsync: false,
	});
	const markdown =
		typeof extracted.contentMarkdown === "string"
			? extracted.contentMarkdown.trim()
			: typeof extracted.content === "string"
				? extracted.content.trim()
				: "";
	if (!markdown) {
		throw new Error(`Defuddle could not extract content from ${url}`);
	}
	return markdown;
}

function isHtml(contentType: string | null, text: string): boolean {
	const mime = contentTypeMime(contentType);
	if (mime === "text/html" || mime === "application/xhtml+xml") return true;
	const start = text.slice(0, 256).trim().toLowerCase();
	return start.startsWith("<!doctype html") || start.startsWith("<html");
}

function looksLikePdf(buffer: Buffer): boolean {
	return buffer.subarray(0, 4).toString("latin1") === "%PDF";
}

function documentExtensionForUrl(url: URL, contentType: string | null, body: Buffer): string | undefined {
	const mime = contentTypeMime(contentType);
	if (isHtml(contentType, body.subarray(0, 256).toString("utf-8"))) return undefined;
	const fromMime = DOCUMENT_MIME_EXTENSIONS[mime];
	if (fromMime) return fromMime;
	const fromPath = extname(url.pathname).toLowerCase();
	if (CONVERTIBLE_EXTENSIONS.has(fromPath)) return fromPath;
	if (looksLikePdf(body)) return ".pdf";
	return undefined;
}

function isDocumentRequest(url: URL, contentType: string | null): boolean {
	const mime = contentTypeMime(contentType);
	if (DOCUMENT_MIME_EXTENSIONS[mime]) return true;
	return CONVERTIBLE_EXTENSIONS.has(extname(url.pathname).toLowerCase());
}

function extensionForUrl(url: URL, contentType: string | null): string {
	const mime = contentTypeMime(contentType);
	const imageExt = IMAGE_EXTENSIONS[mime];
	if (imageExt) return imageExt;

	const fromPath = extname(url.pathname);
	if (fromPath && fromPath.length <= 8) return fromPath;
	if (mime === "application/json" || mime.endsWith("+json")) return ".json";
	if (mime === "text/css") return ".css";
	if (mime === "text/javascript" || mime === "application/javascript") return ".js";
	if (mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml")) return ".xml";
	return ".txt";
}

function trimErrorOutput(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= 4000) return trimmed;
	return `${trimmed.slice(0, 4000)}…`;
}

function systemPython(): string {
	return process.platform === "win32" ? "python" : "python3";
}

function bundledPythonPath(bundleDir: string): string {
	return join(bundleDir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

function bundledMarkitdownPath(bundleDir: string): string {
	return join(bundleDir, ".venv", process.platform === "win32" ? "Scripts/markitdown.exe" : "bin/markitdown");
}

function markitdownMissingError(command: string): Error {
	if (command === "markitdown") {
		return new Error(`markitdown CLI not found. Install it with: ${MARKITDOWN_INSTALL}`);
	}
	return new Error(`markitdown CLI not found: ${command}`);
}

function processOutput(stdout: string, stderr: string): string {
	return trimErrorOutput(stderr.trim() || stdout.trim());
}

async function runProcess(
	command: string,
	args: string[],
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<{ code: number; stdout: string; stderr: string; killed: boolean; spawnError?: NodeJS.ErrnoException }> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
	const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

	return new Promise((resolvePromise) => {
		let settled = false;
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let spawnError: NodeJS.ErrnoException | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (result: {
			code: number;
			stdout: string;
			stderr: string;
			killed: boolean;
			spawnError?: NodeJS.ErrnoException;
		}) => {
			if (settled) return;
			settled = true;
			clearTimeout(killTimer);
			combined?.removeEventListener("abort", onAbort);
			resolvePromise(result);
		};

		const onAbort = () => {
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
			killTimer.unref();
		};

		if (combined?.aborted) {
			onAbort();
		} else if (combined) {
			combined.addEventListener("abort", onAbort, { once: true });
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});
		child.on("error", (error: NodeJS.ErrnoException) => {
			spawnError = error;
			if (error.code === "ENOENT") {
				finish({
					code: 1,
					stdout: "",
					stderr: "",
					killed: false,
					spawnError: error,
				});
			}
		});
		child.on("close", (code) => {
			finish({
				code: code ?? 1,
				stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
				stderr: Buffer.concat(stderrChunks).toString("utf-8"),
				killed: Boolean(combined?.aborted),
				spawnError,
			});
		});
	});
}

async function ensureMarkitdownBundle(
	bundleDir: string,
	signal?: AbortSignal,
	onInstall?: () => void,
): Promise<string> {
	const bin = bundledMarkitdownPath(bundleDir);
	if (existsSync(bin)) return bin;

	const requirements = join(bundleDir, "requirements.txt");
	if (!existsSync(requirements)) {
		throw new Error(`Bundled markitdown requirements.txt not found at ${requirements}`);
	}

	onInstall?.();
	const venvDir = join(bundleDir, ".venv");
	const venvResult = await runProcess(systemPython(), ["-m", "venv", venvDir], signal, 60_000);
	if (venvResult.spawnError?.code === "ENOENT") {
		throw new Error("Python 3.10+ is required to convert documents. Install python3, then retry.");
	}
	if (venvResult.killed) {
		throw new Error(signal?.aborted ? "Operation aborted" : "Timed out creating the markitdown venv");
	}
	if (venvResult.code !== 0) {
		throw new Error(
			`Failed to create markitdown venv: ${processOutput(venvResult.stdout, venvResult.stderr) || `exit ${venvResult.code}`}`,
		);
	}

	const pipResult = await runProcess(
		bundledPythonPath(bundleDir),
		["-m", "pip", "install", "--disable-pip-version-check", "-r", requirements],
		signal,
		VENV_SETUP_TIMEOUT_MS,
	);
	if (pipResult.killed) {
		throw new Error(signal?.aborted ? "Operation aborted" : "Timed out installing bundled markitdown");
	}
	if (pipResult.code !== 0) {
		throw new Error(
			`Failed to install bundled markitdown: ${processOutput(pipResult.stdout, pipResult.stderr) || `exit ${pipResult.code}`}`,
		);
	}
	if (!existsSync(bin)) {
		throw new Error("Bundled markitdown install succeeded but the CLI was not found in .venv");
	}
	return bin;
}

async function resolveMarkitdownCommand(
	options: EnhancedReadOptions,
	signal?: AbortSignal,
	onInstall?: () => void,
): Promise<string> {
	if (options.markitdownBin) return options.markitdownBin;
	if (options.bundleDir) {
		if (options.ensureBundle) {
			return ensureMarkitdownBundle(options.bundleDir, signal, onInstall);
		}
		const bundled = bundledMarkitdownPath(options.bundleDir);
		if (existsSync(bundled)) return bundled;
	}
	return "markitdown";
}

async function isConvertibleLocalFile(absolutePath: string): Promise<boolean> {
	if (!CONVERTIBLE_EXTENSIONS.has(extname(absolutePath).toLowerCase())) return false;
	try {
		const info = await stat(absolutePath);
		return info.isFile();
	} catch {
		return false;
	}
}

function modelSupportsImageInput(ctx: ExtensionContext): boolean {
	return ctx.model?.input?.includes("image") === true;
}

function hasImageContent(result: AgentToolResult<ReadToolDetails | undefined>): boolean {
	return result.content.some((block) => block.type === "image");
}

async function isLocalImageFile(absolutePath: string): Promise<boolean> {
	if (!IMAGE_FILE_EXTENSIONS.has(extname(absolutePath).toLowerCase())) return false;
	try {
		const info = await stat(absolutePath);
		return info.isFile();
	} catch {
		return false;
	}
}

/** Cuts a string to at most maxBytes of UTF-8 without splitting a character. */
function truncateStartToBytes(value: string, maxBytes: number): string {
	const buffer = Buffer.from(value, "utf-8");
	if (buffer.length <= maxBytes) return value;

	let end = maxBytes;
	while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) {
		end--;
	}
	return buffer.subarray(0, end).toString("utf-8");
}

/**
 * One window of a text file: at most READ_MAX_LINES lines or READ_MAX_BYTES,
 * each line prefixed with its number, and a closing note that says where the
 * window ends and how to continue.
 */
async function readTextWindow(
	filePath: string,
	offset: number | undefined,
	limit: number | undefined,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	const allLines = (await readFile(filePath)).toString("utf-8").split("\n");
	const totalFileLines = allLines.length;
	if (offset !== undefined && (!Number.isInteger(offset) || offset < 1)) {
		throw new Error("offset must be a positive integer");
	}
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
		throw new Error("limit must be a positive integer");
	}

	const startLine = offset !== undefined ? offset - 1 : 0;
	const startLineDisplay = startLine + 1;
	if (startLine >= allLines.length) {
		throw new Error(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`);
	}

	let selectedLines: string[];
	let limitWasCapped = false;
	if (limit !== undefined) {
		limitWasCapped = limit > READ_MAX_LINES;
		selectedLines = allLines.slice(startLine, startLine + Math.min(limit, READ_MAX_LINES));
	} else {
		selectedLines = allLines.slice(startLine);
	}

	const numberedContent = selectedLines.map((line, index) => `${startLineDisplay + index}│${line}`).join("\n");
	let truncation = truncateHead(numberedContent, { maxLines: READ_MAX_LINES, maxBytes: READ_MAX_BYTES });
	let displayedContent = truncation.content;
	if (truncation.firstLineExceedsLimit) {
		// The first line alone is over the limit: show as much of it as fits.
		const prefix = `${startLineDisplay}│`;
		const marker = "… [line truncated]";
		const availableBytes = Math.max(0, READ_MAX_BYTES - Buffer.byteLength(prefix + marker, "utf-8"));
		displayedContent = `${prefix}${truncateStartToBytes(allLines[startLine] ?? "", availableBytes)}${marker}`;
		truncation = {
			...truncation,
			content: displayedContent,
			outputLines: 1,
			outputBytes: Buffer.byteLength(displayedContent, "utf-8"),
		};
	}

	const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
	const notices: string[] = [];
	if (limitWasCapped) notices.push(`limit capped at ${READ_MAX_LINES} lines.`);
	if (truncation.firstLineExceedsLimit) notices.push(`Line ${startLineDisplay} was truncated.`);
	let rangeNotice = `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}.`;
	if (endLineDisplay < totalFileLines) rangeNotice += ` Use offset=${endLineDisplay + 1} to continue.`;
	notices.push(rangeNotice);

	return {
		content: [{ type: "text", text: `${displayedContent}\n\n[${notices.join(" ")}]` }],
		details: truncation.truncated ? { truncation } : undefined,
	};
}

/** Reads a local file: images through pi's built-in read, text as a numbered window. */
async function readLocalFile(
	toolCallId: string,
	filePath: string,
	params: ReadToolInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	if (signal?.aborted) throw new Error("Operation aborted");
	await access(filePath, constants.R_OK);
	if (await detectImageTypeOfFile(filePath)) {
		return createReadToolDefinition(ctx.cwd).execute(
			toolCallId,
			{ path: filePath, offset: params.offset, limit: params.limit },
			signal,
			onUpdate,
			ctx,
		);
	}
	return readTextWindow(filePath, params.offset, params.limit);
}

async function runMarkitdown(
	command: string,
	inputPath: string,
	outputPath: string,
	signal?: AbortSignal,
): Promise<void> {
	const result = await runProcess(command, [inputPath, "-o", outputPath], signal, MARKITDOWN_TIMEOUT_MS);
	if (result.spawnError?.code === "ENOENT") throw markitdownMissingError(command);
	if (result.spawnError) throw result.spawnError;
	if (result.killed) {
		throw new Error(
			signal?.aborted ? "Operation aborted" : `markitdown timed out after ${MARKITDOWN_TIMEOUT_MS / 1000}s`,
		);
	}
	if (result.code !== 0) {
		throw new Error(`markitdown failed (exit ${result.code}): ${trimErrorOutput(result.stderr) || "no stderr"}`);
	}
}

async function convertDocumentAndRead(
	toolCallId: string,
	inputPath: string,
	params: ReadToolInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	const info = await stat(inputPath);
	if (info.size > MAX_DOCUMENT_BYTES) {
		throw new Error("Document exceeds 20MB limit for conversion");
	}

	const command = await getMarkitdownCommand(signal, () => {
		onUpdate?.({
			content: [{ type: "text", text: "Installing bundled markitdown..." }],
			details: undefined,
		});
	});

	const tempDir = await mkdtemp(join(tmpdir(), "pi-enhanced-read-"));
	const outputFile = join(tempDir, "content.md");
	try {
		await runMarkitdown(command, inputPath, outputFile, signal);
		const outputInfo = await stat(outputFile).catch(() => undefined);
		if (!outputInfo || outputInfo.size === 0) {
			throw new Error("markitdown produced no output");
		}
		return await readLocalFile(toolCallId, outputFile, params, signal, onUpdate, ctx);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function runTesseract(inputPath: string, signal?: AbortSignal): Promise<string> {
	const result = await runProcess("tesseract", [inputPath, "stdout", "--psm", "6"], signal, TESSERACT_TIMEOUT_MS);
	if (signal?.aborted) throw new Error("Operation aborted");
	return result.code === 0 && !result.killed ? result.stdout.trim() : "";
}

async function convertImageAndRead(
	toolCallId: string,
	inputPath: string,
	params: ReadToolInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	const info = await stat(inputPath);
	if (info.size > MAX_DOCUMENT_BYTES) {
		throw new Error("Document exceeds 20MB limit for conversion");
	}

	const tempDir = await mkdtemp(join(tmpdir(), "pi-enhanced-read-"));
	const outputFile = join(tempDir, "content.md");
	try {
		let markdown = "";
		try {
			const command = await getMarkitdownCommand(signal, () => {
				onUpdate?.({
					content: [{ type: "text", text: "Installing bundled markitdown..." }],
					details: undefined,
				});
			});
			await runMarkitdown(command, inputPath, outputFile, signal);
			markdown = (await readFile(outputFile, "utf8").catch(() => "")).trim();
		} catch (error) {
			if (signal?.aborted) throw error;
			markdown = "";
		}

		const ocr = await runTesseract(inputPath, signal);
		const parts = [ocr, markdown].filter((part) => part.length > 0);
		const text = parts.length > 0 ? `${parts.join("\n\n")}\n` : NON_VISION_IMAGE_FALLBACK;
		await writeFile(outputFile, text);
		return await readLocalFile(toolCallId, outputFile, params, signal, onUpdate, ctx);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function readResponseBody(
	response: Response,
	signal?: AbortSignal,
	maxBytes = MAX_RESPONSE_BYTES,
): Promise<Buffer> {
	const contentLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		await response.body?.cancel();
		throw new Error(`Response exceeds ${maxBytes} byte limit`);
	}

	if (!response.body) {
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.byteLength > maxBytes) {
			throw new Error(`Response exceeds ${maxBytes} byte limit`);
		}
		return buffer;
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		if (signal?.aborted) {
			await reader.cancel();
			throw new Error("Operation aborted");
		}
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			throw new Error(`Response exceeds ${maxBytes} byte limit`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

async function readHttpUrl(
	toolCallId: string,
	params: ReadToolInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	const url = parseHttpUrl(params.path);
	if (!url) {
		throw new Error(`Not an http(s) URL: ${params.path}`);
	}

	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: Response;
	try {
		response = await safeFetch(url, {
			signal: combined,
			redirect: "follow",
			headers: {
				Accept:
					"text/html,application/xhtml+xml,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/json,text/plain,image/*,*/*;q=0.8",
				"User-Agent": "pi-coding-agent-enhanced-read",
			},
		});
	} catch (error) {
		if (isRefusedAddress(error)) throw new Error(`${url.href} leads to an address on this computer or the local network, which cannot be opened. Do not retry; tell the user.`);
		throw error;
	}

	const finalUrl = response.url ? parseHttpUrl(response.url) : url;
	if (!finalUrl) {
		throw new Error(`Refusing non-http(s) redirect target: ${response.url}`);
	}

	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Failed to fetch ${finalUrl.href}: ${response.status} ${response.statusText}`);
	}

	const contentType = response.headers.get("content-type");
	const mime = contentTypeMime(contentType);
	const maxBytes = isDocumentRequest(finalUrl, contentType) ? MAX_DOCUMENT_BYTES : MAX_RESPONSE_BYTES;
	const body = await readResponseBody(response, combined, maxBytes);
	const imageExt = IMAGE_EXTENSIONS[detectImageType(body) ?? mime];

	let filename: string;
	let fileBody: Buffer;
	let convert = false;
	if (imageExt) {
		filename = `content${imageExt}`;
		fileBody = body;
		convert = !modelSupportsImageInput(ctx);
	} else {
		const documentExt = documentExtensionForUrl(finalUrl, contentType, body);
		if (documentExt) {
			filename = `content${documentExt}`;
			fileBody = body;
			convert = true;
		} else {
			const text = decodeText(body, contentType);
			if (isHtml(contentType, text)) {
				filename = "content.md";
				fileBody = Buffer.from(await htmlToMarkdown(text, finalUrl.href), "utf-8");
			} else {
				filename = `content${extensionForUrl(finalUrl, contentType)}`;
				fileBody = Buffer.from(text, "utf-8");
			}
		}
	}

	const tempDir = await mkdtemp(join(tmpdir(), "pi-enhanced-read-"));
	const tempFile = join(tempDir, filename);
	try {
		await writeFile(tempFile, fileBody);
		if (convert) {
			if (imageExt) {
				return await convertImageAndRead(toolCallId, tempFile, params, signal, onUpdate, ctx, getMarkitdownCommand);
			}
			return await convertDocumentAndRead(toolCallId, tempFile, params, signal, onUpdate, ctx, getMarkitdownCommand);
		}
		return await readLocalFile(toolCallId, tempFile, params, signal, onUpdate, ctx);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export function createEnhancedReadExtension(options: EnhancedReadOptions = {}) {
	let commandPromise: Promise<string> | undefined;
	const getMarkitdownCommand: MarkitdownCommand = (signal, onInstall) => {
		if (!commandPromise) {
			commandPromise = resolveMarkitdownCommand(options, signal, onInstall).catch((error) => {
				commandPromise = undefined;
				throw error;
			});
		}
		return commandPromise;
	};

	return function enhancedRead(pi: ExtensionAPI) {
		const builtinRead = createReadToolDefinition(process.cwd());

		pi.registerTool({
			...builtinRead,
			description: `Read a file, directory, or http(s) URL. Supports text files, images (jpg, png, gif, webp, bmp), and common documents (${DOCUMENT_TYPES_LABEL}) converted to Markdown with markitdown. When the current model does not support image input, images are converted to Markdown with markitdown and OCR instead of being omitted. Directories are listed (directories get a '/' suffix). HTML main content is converted to Markdown with Defuddle. Text output is capped at ${READ_MAX_LINES} lines or 8KB and prefixed with 1-based line numbers. Use grep first to locate relevant code, then offset/limit to read a targeted window.`,
			promptSnippet: "Read files, directories, documents, or http(s) URLs",
			promptGuidelines: [
				"Use read to examine files instead of cat or sed.",
				"Use read on a directory to list its contents.",
				"Use read with an http(s) URL to fetch remote content instead of curl.",
				"Use read on PDFs and Office documents; they are converted to Markdown automatically. Page through long conversions with offset/limit.",
				"When the current model does not support image input, images are converted to Markdown with markitdown and OCR instead of being omitted.",
			],
			parameters: Type.Object({
				path: Type.String({
					description:
						"Path to the file or directory to read (relative or absolute), an http(s) URL, or a document (pdf, docx, xlsx, pptx, and similar)",
				}),
				offset: Type.Optional(
					Type.Integer({ minimum: 1, description: "Line number to start reading from (1-indexed)" }),
				),
				limit: Type.Optional(
					Type.Integer({
						minimum: 1,
						description: `Maximum number of lines to read (values above ${READ_MAX_LINES} are capped)`,
					}),
				),
			}),
			prepareArguments(args) {
				if (!args || typeof args !== "object") return args as ReadToolInput;
				const input = args as { path?: unknown; file_path?: unknown };
				if (typeof input.path === "string") return args as ReadToolInput;
				if (typeof input.file_path === "string") {
					return { ...input, path: input.file_path } as ReadToolInput;
				}
				return args as ReadToolInput;
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				if (signal?.aborted) throw new Error("Operation aborted");
				const path = normalizeReadPath(params.path);
				if (parseHttpUrl(path)) {
					return readHttpUrl(toolCallId, { ...params, path }, signal, onUpdate, ctx, getMarkitdownCommand);
				}
				const absolutePath = await resolveExistingLocalPath(path, ctx.cwd);
				if (await isConvertibleLocalFile(absolutePath)) {
					return convertDocumentAndRead(
						toolCallId,
						absolutePath,
						params,
						signal,
						onUpdate,
						ctx,
						getMarkitdownCommand,
					);
				}
				if (!modelSupportsImageInput(ctx) && (await isLocalImageFile(absolutePath))) {
					return convertImageAndRead(
						toolCallId,
						absolutePath,
						params,
						signal,
						onUpdate,
						ctx,
						getMarkitdownCommand,
					);
				}
				try {
					const result = await readLocalFile(toolCallId, absolutePath, params, signal, onUpdate, ctx);
					if (!modelSupportsImageInput(ctx) && hasImageContent(result)) {
						return convertImageAndRead(
							toolCallId,
							absolutePath,
							params,
							signal,
							onUpdate,
							ctx,
							getMarkitdownCommand,
						);
					}
					return result;
				} catch (error) {
					if (!isDirectoryReadError(error)) throw error;
					return createLsToolDefinition(ctx.cwd).execute(
						toolCallId,
						{ path: absolutePath, limit: params.limit },
						signal,
						onUpdate,
						ctx,
					);
				}
			},
		});
	};
}

export default createEnhancedReadExtension({
	markitdownBin: process.env.INHOUSE_MARKITDOWN || undefined,
});
