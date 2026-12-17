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
	} from "@earendil-works/pi-coding-agent";
import { isRefusedAddress, safeFetch } from "./safe-fetch.ts";
import { Defuddle } from "defuddle/node";
import { Type } from "typebox";
import { READ_MAX_LINES, type ReadInput, readTextFile, readTextWindow } from "./documents/text.ts";
import { extractDocument } from "./documents/bridge.ts";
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
const MAX_PAGED_BYTES = 256 * 1024 * 1024;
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
const PAGED = new Set([".pdf", ".xlsx", ".xlsm", ".xls"]);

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
	return readTextFile(filePath, params, normalizeToolPath(params.path), signal);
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
	if (info.size > MAX_DOCUMENT_BYTES) throw new Error("This format exceeds the 20 MB conversion limit. Split the document before reading.");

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
		const outputInfo = await stat(outputFile);
		if (outputInfo.size > MAX_DOCUMENT_BYTES) throw new Error("Extracted document text exceeds 20MB");
		const extracted = await readFile(outputFile, { encoding: "utf8", signal });
		if (!extracted.trim()) throw new Error("No text was extracted. Check the original document.");
		return extracted;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function convertSource(path: string, params: ReadInput, signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined, command: MarkitdownCommand): Promise<Omit<SourceText, "source">> {
	if (PAGED.has(extname(path).toLowerCase())) {
		if ((await stat(path)).size > MAX_PAGED_BYTES) throw new Error("This file exceeds the 256 MB limit. Split it before reading.");
		return extractDocument(path, params.page ?? 1, signal);
	}
	if (params.page) throw new Error("Use page only with a PDF or Excel workbook.");
	return { text: await convertDocument(path, signal, onUpdate, command) };
}

/** Keep extraction warnings visible even when the requested excerpt is on a different page. */
function sourceWindow(source: SourceText, params: ReadInput): AgentToolResult<ReadToolDetails | undefined> {
	const result = readTextWindow(source.text, params, source.source);
	if (source.warning) {
		result.content.unshift({ type: "text", text: `[Extraction note: ${source.warning}]\n` });
		result.details = { ...result.details, warning: source.warning } as ReadToolDetails;
	}
	return result;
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
	const key = `${url.href}\0${params.page ?? 1}`;
	const saved = cache.get(key);
	if (saved) return sourceWindow(saved, params);
	const render = (content: string | Omit<SourceText, "source">, source: string) => {
		signal?.throwIfAborted();
		const entry = { source, ...(typeof content === "string" ? { text: content } : content) };
		cache.set(key, entry, { ttl: WEB_CACHE_TTL_MS });
		return sourceWindow(entry, params);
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
		if (documentExt) return render(await convertSource(tempFile, params, signal, onUpdate, getMarkitdownCommand), finalUrl.href);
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
			description: `Read a file, directory, or http(s) URL. Supports text files, images (jpg, png, gif, webp, bmp), and common documents (${DOCUMENT_TYPES_LABEL}). Office documents and web pages are converted to text for reading. Text is prefixed with 1-based line numbers and capped at ${READ_MAX_LINES} lines or 8KB by default. Use query to find a phrase, offset for later lines, or all for a larger excerpt. Cite PDF page numbers and sheet names with cell addresses. Follow extraction notes for later batches.`,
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
				page: Type.Optional(Type.Integer({ minimum: 1, description: "Start at this PDF page, or Excel batch of 5000 rows. Keep page unchanged for line offsets." })),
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
				all: Type.Optional(Type.Boolean({ description: "Read up to 128 KB of this batch. Omit offset, limit, and query. Defaults to false." })),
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
					const key = `${absolutePath}\0${params.page ?? 1}`;
					let result: SourceText | undefined = cache.get(key, revision);
					if (!result) {
						const converted = await convertSource(absolutePath, params, signal, onUpdate, getMarkitdownCommand);
						if (await fileRevision(absolutePath) !== revision) throw new Error("The document changed during conversion. Read it again.");
						result = { source: absolutePath, ...converted };
						cache.set(key, result, { revision });
					}
					return sourceWindow({ ...result, source: path }, params);
				}
				if (params.page) throw new Error("Use page only with a PDF or Excel workbook.");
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
