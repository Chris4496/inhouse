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
 * - text is read here with line numbers (`42│`): at most 200 lines or 8 KB
 *   by default, with offset to page or all: true to read the entire text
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
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
	type AgentToolResult,
	type AgentToolUpdateCallback,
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
import { listDirectory } from "./list.ts";
import { MAX_LIST_ENTRIES, normalizeToolPath, resolveToolPath } from "./paths.ts";
import { fileRevision, ReadCache, type SourceText } from "./read-cache.ts";

const FETCH_TIMEOUT_MS = 30_000;
const MARKITDOWN_TIMEOUT_MS = 120_000;
const TESSERACT_TIMEOUT_MS = 60_000;
const VENV_SETUP_TIMEOUT_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const READ_MAX_LINES = 200;
const READ_MAX_BYTES = 8 * 1024;
const READ_ALL_MAX_BYTES = 128 * 1024;
const PASSAGE_LINES = 12;
const WEB_CACHE_TTL_MS = 15 * 60_000;
const WEB_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MARKITDOWN_INSTALL = "pip install 'markitdown[pdf,docx,pptx,xlsx,xls,outlook]'";

export interface EnhancedReadOptions {
	/** Absolute path to a markitdown executable. */
	markitdownBin?: string;
	/** Absolute path to a Python executable that runs `python -B -m markitdown`. */
	markitdownPython?: string;
	/** Directory containing `requirements.txt` and optional `.venv`. */
	bundleDir?: string;
	/** Create `.venv` and pip-install requirements.txt when the CLI is missing. */
	ensureBundle?: boolean;
	/** Override the transport when testing retrieval without a network. */
	fetch?: typeof safeFetch;
}

interface MarkitdownInvocation {
	command: string;
	prefixArgs: string[];
}
type MarkitdownCommand = (signal?: AbortSignal, onInstall?: () => void) => Promise<MarkitdownInvocation>;
type ReadInput = ReadToolInput & { query?: string; all?: boolean };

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
		const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...(useShell && { shell: true }) });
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
			if (process.platform === "win32") {
				child.kill();
				return;
			}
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
): Promise<MarkitdownInvocation> {
	if (options.markitdownBin) return { command: options.markitdownBin, prefixArgs: [] };
	if (options.markitdownPython) return { command: options.markitdownPython, prefixArgs: ["-B", "-m", "markitdown"] };
	if (options.bundleDir) {
		if (options.ensureBundle) {
			return { command: await ensureMarkitdownBundle(options.bundleDir, signal, onInstall), prefixArgs: [] };
		}
		const bundled = bundledMarkitdownPath(options.bundleDir);
		if (existsSync(bundled)) return { command: bundled, prefixArgs: [] };
	}
	return { command: "markitdown", prefixArgs: [] };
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
 * Formats numbered text. By default, returns one window with a continuation
 * notice when more lines are available. An explicit full read returns all lines.
 */
function readTextWindow(text: string, { offset, limit, query: rawQuery, all }: ReadInput, source?: string): AgentToolResult<ReadToolDetails | undefined> {
	const allLines = text.replaceAll("\r\n", "\n").split("\n");
	const totalFileLines = allLines.length;
	if (offset !== undefined && (!Number.isInteger(offset) || offset < 1)) {
		throw new Error("offset must be a positive integer");
	}
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
		throw new Error("limit must be a positive integer");
	}

	let startLine = (offset ?? 1) - 1;
	if (startLine >= allLines.length) {
		throw new Error(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`);
	}

	const query = rawQuery?.trim();
	if (rawQuery !== undefined && !query) throw new Error("query must contain a heading or keyword");
	const origin = source ? `Source: ${truncateStartToBytes(source, 500)}\n` : "";
	let heading = "";
	if (query) {
		const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
		const needle = normalize(query);
		startLine = allLines.findIndex((line, index) => index >= startLine && normalize(line).includes(needle));
		if (startLine === -1) {
			return { content: [{ type: "text", text: `${origin}No matching line for ${JSON.stringify(query)}.` }], details: undefined };
		}
		for (let index = startLine; index >= 0; index--) {
			const match = /^\s{0,3}#{1,6}\s+(.+)$/.exec(allLines[index] ?? "");
			if (!match?.[1]) continue;
			heading = `Heading (line ${index + 1}): ${truncateStartToBytes(match[1], 240)}\n`;
			break;
		}
	}
	const startLineDisplay = startLine + 1;

	let selectedLines: string[];
	let limitWasCapped = false;
	if (limit !== undefined) {
		limitWasCapped = limit > READ_MAX_LINES;
		selectedLines = allLines.slice(startLine, startLine + Math.min(limit, READ_MAX_LINES));
	} else if (query) {
		selectedLines = allLines.slice(startLine, startLine + PASSAGE_LINES);
	} else {
		selectedLines = allLines.slice(startLine);
	}

	const numberedContent = selectedLines.map((line, index) => `${startLineDisplay + index}│${line}`).join("\n");
	if (all) {
		if (Buffer.byteLength(numberedContent, "utf-8") <= READ_ALL_MAX_BYTES) {
			return {
				content: [{ type: "text", text: `${origin}${origin ? "\n" : ""}${numberedContent}\n\n[Showing lines 1-${totalFileLines} of ${totalFileLines}.]` }],
				details: undefined,
			};
		}
		let allTruncation = truncateHead(numberedContent, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes: READ_ALL_MAX_BYTES });
		let displayed = allTruncation.content;
		if (allTruncation.firstLineExceedsLimit) {
			const prefix = "1│";
			const marker = "… [line truncated]";
			const available = Math.max(0, READ_ALL_MAX_BYTES - Buffer.byteLength(prefix + marker, "utf-8"));
			displayed = `${prefix}${truncateStartToBytes(allLines[0] ?? "", available)}${marker}`;
			allTruncation = {
				...allTruncation,
				content: displayed,
				outputLines: 1,
				outputBytes: Buffer.byteLength(displayed, "utf-8"),
			};
		}
		const endLine = allTruncation.outputLines;
		return {
			content: [
				{
					type: "text",
					text: `${origin}${origin ? "\n" : ""}${displayed}\n\n[Truncated at ${READ_ALL_MAX_BYTES / 1024}KB to fit context. Showing lines 1-${endLine} of ${totalFileLines}. Use query to search or offset=${endLine + 1} to continue.]`,
				},
			],
			details: { truncation: allTruncation },
		};
	}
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
	if (endLineDisplay < totalFileLines) rangeNotice += ` ${query ? "Omit query and use" : "Use"} offset=${endLineDisplay + 1} to continue.`;
	if (query && startLineDisplay < totalFileLines) rangeNotice += ` To find the next match, keep query and use offset=${startLineDisplay + 1}.`;
	notices.push(rangeNotice);

	return {
		content: [{ type: "text", text: `${origin}${heading}${origin || heading ? "\n" : ""}${displayedContent}\n\n[${notices.join(" ")}]` }],
		details: truncation.truncated ? { truncation } : undefined,
	};
}

/** Reads a local file: images through pi's built-in read, text as a numbered window. */
async function readLocalFile(
	toolCallId: string,
	filePath: string,
	params: ReadInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	if (signal?.aborted) throw new Error("Operation aborted");
	await access(filePath, constants.R_OK);
	const vision = modelSupportsImageInput(ctx);
	if (await detectImageTypeOfFile(filePath) || (!vision && await isLocalImageFile(filePath))) {
		if (!vision) {
			const text = await convertImage(filePath, signal, onUpdate, getMarkitdownCommand);
			return readTextWindow(text, params, params.path);
		}
		if (params.query) throw new Error("Use read without query to view an image.");
		return createReadToolDefinition(ctx.cwd).execute(
			toolCallId,
			{ path: filePath, offset: params.offset, limit: params.limit },
			signal,
			onUpdate,
			ctx,
		);
	}
	return readTextWindow(await readFile(filePath, { encoding: "utf8", signal }), params, normalizeToolPath(params.path));
}

async function runMarkitdown(
	invocation: MarkitdownInvocation,
	inputPath: string,
	outputPath: string,
	signal?: AbortSignal,
): Promise<void> {
	const result = await runProcess(
		invocation.command,
		[...invocation.prefixArgs, inputPath, "-o", outputPath],
		signal,
		MARKITDOWN_TIMEOUT_MS,
	);
	if (result.spawnError?.code === "ENOENT") throw markitdownMissingError(invocation.command);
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

async function convertDocument(
	inputPath: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<string> {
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
	const isPdf = extname(inputPath).toLowerCase() === ".pdf";
	try {
		let extracted = "";
		try {
			await runMarkitdown(command, inputPath, outputFile, signal);
			const outputInfo = await stat(outputFile).catch(() => undefined);
			if (outputInfo && outputInfo.size > MAX_DOCUMENT_BYTES) throw new Error("Extracted document text exceeds 20MB");
			if (outputInfo && outputInfo.size > 0) {
				extracted = await readFile(outputFile, { encoding: "utf8", signal });
			}
		} catch (error) {
			if (!isPdf || signal?.aborted) throw error;
		}
		if (!extracted.trim() && isPdf) {
			const ocr = await runTesseract(inputPath, signal);
			if (ocr) return `${ocr}\n`;
		}
		if (!extracted.trim()) {
			throw new Error("markitdown produced no output");
		}
		return extracted;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function runTesseract(inputPath: string, signal?: AbortSignal): Promise<string> {
	const result = await runProcess("tesseract", [inputPath, "stdout", "--psm", "6"], signal, TESSERACT_TIMEOUT_MS);
	if (signal?.aborted) throw new Error("Operation aborted");
	return result.code === 0 && !result.killed ? result.stdout.trim() : "";
}

async function convertImage(
	inputPath: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	getMarkitdownCommand: MarkitdownCommand,
): Promise<string> {
	const info = await stat(inputPath);
	if (info.size > MAX_DOCUMENT_BYTES) {
		throw new Error("Document exceeds 20MB limit for conversion");
	}

	// Run native on-device OCR directly first to avoid paying Python/markitdown startup on every image.
	const ocr = await runTesseract(inputPath, signal);
	if (ocr) return `${ocr}\n`;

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
		return markdown ? `${markdown}\n` : NON_VISION_IMAGE_FALLBACK;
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
	url: URL,
	params: ReadInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined,
	ctx: ExtensionToolContext,
	getMarkitdownCommand: MarkitdownCommand,
	cache: ReadCache,
	fetchPage: typeof safeFetch,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
	const key = url.href;
	const saved = cache.get(key);
	if (saved) return readTextWindow(saved.text, params, saved.source);
	const render = (text: string, source: string) => {
		signal?.throwIfAborted();
		cache.set(key, { source, text }, { ttl: WEB_CACHE_TTL_MS });
		return readTextWindow(text, params, source);
	};

	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: Response;
	try {
		response = await fetchPage(url, {
			signal: combined,
			redirect: "follow",
			headers: {
				Accept:
					"text/html,application/xhtml+xml,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/json,text/plain,image/*,*/*;q=0.8",
				"User-Agent": WEB_USER_AGENT,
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

	const documentExt = imageExt ? undefined : documentExtensionForUrl(finalUrl, contentType, body);
	const extension = imageExt ?? documentExt;
	if (!extension) {
		const text = decodeText(body, contentType);
		return render(isHtml(contentType, text) ? await htmlToMarkdown(text, finalUrl.href) : text, finalUrl.href);
	}

	const tempDir = await mkdtemp(join(tmpdir(), "pi-enhanced-read-"));
	const tempFile = join(tempDir, `content${extension}`);
	try {
		await writeFile(tempFile, body, { signal });
		if (documentExt) return render(await convertDocument(tempFile, signal, onUpdate, getMarkitdownCommand), finalUrl.href);
		if (!modelSupportsImageInput(ctx)) return render(await convertImage(tempFile, signal, onUpdate, getMarkitdownCommand), finalUrl.href);
		return await readLocalFile(toolCallId, tempFile, params, signal, onUpdate, ctx, getMarkitdownCommand);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export function createEnhancedReadExtension(options: EnhancedReadOptions = {}) {
	let commandPromise: Promise<MarkitdownInvocation> | undefined;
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
		const cache = new ReadCache();

		pi.registerTool({
			...builtinRead,
			executionMode: "sequential",
			description: `Read a file, directory, or http(s) URL. Supports text files, images (jpg, png, gif, webp, bmp), and common documents (${DOCUMENT_TYPES_LABEL}). Office documents and web pages are converted to text for reading. Text is prefixed with 1-based line numbers and capped at ${READ_MAX_LINES} lines or 8KB by default. Set all: true to read the entire text in one call, query to find a heading or keyword, or offset and limit to read a particular range.`,
			promptSnippet: "Read files, directories, documents, or http(s) URLs",
			promptGuidelines: [
				"Use read on a directory to list its contents.",
				"Use query to find a passage in a large document. For citations, use the source name and the line number before │.",
				"Images are read with OCR when the model cannot see them.",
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
				query: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "Heading, keyword or phrase to find, ignoring case. Returns a short passage from the first matching line; start at offset to find a later match." })),
				all: Type.Optional(Type.Boolean({ description: "Return the entire text in one call. Omit offset, limit, and query when true. Defaults to false." })),
			}),
			prepareArguments(args) {
				if (!args || typeof args !== "object") return args as ReadInput;
				const input = args as { path?: unknown; file_path?: unknown };
				if (typeof input.path === "string") return args as ReadInput;
				if (typeof input.file_path === "string") {
					return { ...input, path: input.file_path } as ReadInput;
				}
				return args as ReadInput;
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (params.all && (params.offset !== undefined || params.limit !== undefined || params.query !== undefined)) {
					throw new Error("To read the entire text with all: true, omit offset, limit, and query.");
				}
				const path = normalizeToolPath(params.path);
				const url = parseHttpUrl(path);
				if (url) {
					return readHttpUrl(toolCallId, url, { ...params, path }, signal, onUpdate, ctx, getMarkitdownCommand, cache, options.fetch ?? safeFetch);
				}
				const absolutePath = resolveToolPath(params.path, ctx.cwd);
				if (await isConvertibleLocalFile(absolutePath)) {
					const revision = await fileRevision(absolutePath);
					let result: SourceText | undefined = cache.get(absolutePath, revision);
					if (!result) {
						const text = await convertDocument(absolutePath, signal, onUpdate, getMarkitdownCommand);
						if (await fileRevision(absolutePath) !== revision) throw new Error("The document changed during conversion. Read it again.");
						result = { source: absolutePath, text };
						cache.set(absolutePath, result, { revision });
					}
					return readTextWindow(result.text, params, path);
				}
				try {
					return await readLocalFile(toolCallId, absolutePath, params, signal, onUpdate, ctx, getMarkitdownCommand);
				} catch (error) {
					if (!isDirectoryReadError(error)) throw error;
					if (params.query) throw new Error("Pass a file path to search its text. Use read without query to list a folder.");
					return {
						content: [
							{
								type: "text" as const,
								text: listDirectory(absolutePath, { limit: Math.min(params.limit ?? MAX_LIST_ENTRIES, MAX_LIST_ENTRIES) }),
							},
						],
						details: undefined,
					};
				}
			},
		});
	};
}

export default createEnhancedReadExtension({
	markitdownBin: process.env.INHOUSE_MARKITDOWN || undefined,
	markitdownPython: process.env.INHOUSE_MARKITDOWN_PYTHON || undefined,
});
