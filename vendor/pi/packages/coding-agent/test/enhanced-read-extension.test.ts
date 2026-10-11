import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import enhancedReadExtension, { createEnhancedReadExtension } from "../examples/extensions/enhanced-read.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/index.ts";
import type { ReadToolInput } from "../src/index.ts";

const ORIGINAL_PATH = process.env.PATH;

function getTextOutput(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n") || ""
	);
}

function loadReadTool(extension: (api: ExtensionAPI) => void = enhancedReadExtension): ToolDefinition {
	let tool: ToolDefinition | undefined;
	const api = {
		registerTool(definition: ToolDefinition) {
			tool = definition;
		},
	} as unknown as ExtensionAPI;
	extension(api);
	if (!tool) throw new Error("enhanced-read extension did not register a tool");
	return tool;
}

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

function createCtx(cwd: string, input?: ("text" | "image")[]): ExtensionContext {
	return { cwd, model: input ? { input } : undefined } as ExtensionContext;
}

function hasImageBlock(result: { content?: Array<{ type: string }> }): boolean {
	return result.content?.some((block) => block.type === "image") ?? false;
}

function writeFakeMarkitdownCli(binPath: string, label: string, empty = false): void {
	mkdirSync(dirname(binPath), { recursive: true });
	writeFileSync(
		binPath,
		`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const outputIndex = args.indexOf("-o");
if (outputIndex < 0 || !args[outputIndex + 1]) {
	process.stderr.write("fake markitdown: missing -o\\n");
	process.exit(2);
}
const outputPath = args[outputIndex + 1];
const inputPath = args.find((arg, index) => index !== outputIndex && index !== outputIndex + 1) ?? "unknown";
if (String(inputPath).includes("fail-convert")) {
	process.stderr.write("conversion failed\\n");
	process.exit(1);
}
writeFileSync(outputPath, ${empty ? '""' : `"# ${label}\\n\\nSource: " + inputPath + "\\n"`});
`,
	);
	chmodSync(binPath, 0o755);
}

function installFakeMarkitdown(dir: string, label = "Converted", empty = false): void {
	const binDir = join(dir, "bin");
	writeFakeMarkitdownCli(join(binDir, "markitdown"), label, empty);
	process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
}

function installFakeTesseract(dir: string, text: string): void {
	const binDir = join(dir, "bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "tesseract"),
		`#!/usr/bin/env node
process.stdout.write(${JSON.stringify(text)} + "\\n");
`,
	);
	chmodSync(join(binDir, "tesseract"), 0o755);
	if (!process.env.PATH?.includes(binDir)) {
		process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
	}
}

function installBundledFakeMarkitdown(bundleDir: string, label = "Bundled"): string {
	const bin = join(bundleDir, ".venv", process.platform === "win32" ? "Scripts/markitdown.exe" : "bin/markitdown");
	writeFakeMarkitdownCli(bin, label);
	return bin;
}

describe("enhanced-read example extension", () => {
	let tempDir: string | undefined;

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		if (ORIGINAL_PATH === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = ORIGINAL_PATH;
		}
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it.each(["https://example.com/image.png", "https://example.com/download"])(
		"preserves image bytes without an image content type: %s",
		async (url) => {
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(TINY_PNG, {
							headers: { "content-type": "application/octet-stream" },
						}),
				),
			);
			const result = await loadReadTool().execute(
				"binary",
				{ path: url },
				undefined,
				undefined,
				createCtx(process.cwd(), ["text", "image"]),
			);
			expect(hasImageBlock(result)).toBe(true);
		},
	);

	it("converts extensionless downloaded images for text-only models", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-binary-"));
		installFakeMarkitdown(tempDir);
		installFakeTesseract(tempDir, "Downloaded image OCR");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(TINY_PNG)),
		);
		const result = await loadReadTool().execute(
			"binary",
			{ path: "https://example.com/download" },
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);
		expect(getTextOutput(result)).toContain("Downloaded image OCR");
		expect(hasImageBlock(result)).toBe(false);
	});

	it("drains converter stdout so verbose document conversion can finish", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-stdout-"));
		const cli = join(tempDir, "markitdown");
		writeFileSync(
			cli,
			`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
setTimeout(() => process.exit(9), 2000);
process.stdout.write("x".repeat(2 * 1024 * 1024), () => {
  writeFileSync(process.argv[process.argv.indexOf("-o") + 1], "Converted verbose document");
  process.exit(0);
});
`,
		);
		chmodSync(cli, 0o755);
		writeFileSync(join(tempDir, "report.pdf"), "%PDF-placeholder");
		const tool = loadReadTool(createEnhancedReadExtension({ markitdownBin: cli }));
		const result = await tool.execute("verbose", { path: "report.pdf" }, undefined, undefined, createCtx(tempDir));
		expect(getTextOutput(result)).toContain("Converted verbose document");
	});

	it("drains OCR stderr so verbose OCR can finish", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-stderr-"));
		installFakeMarkitdown(tempDir, "Converted", true);
		const cli = join(tempDir, "bin", "tesseract");
		writeFileSync(
			cli,
			`#!/usr/bin/env node
setTimeout(() => process.exit(9), 2000);
process.stderr.write("x".repeat(2 * 1024 * 1024), () => {
  process.stdout.write("Verbose OCR succeeded");
  process.exit(0);
});
`,
		);
		chmodSync(cli, 0o755);
		writeFileSync(join(tempDir, "image.png"), TINY_PNG);
		const result = await loadReadTool().execute(
			"ocr",
			{ path: "image.png" },
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);
		expect(getTextOutput(result)).toContain("Verbose OCR succeeded");
	});

	it("cancels an oversized response body before rejecting its content-length", async () => {
		const cancel = vi.fn();
		const body = new ReadableStream({ cancel });
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(body, {
						headers: { "content-length": String(3 * 1024 * 1024) },
					}),
			),
		);
		await expect(
			loadReadTool().execute(
				"huge",
				{ path: "https://example.com/huge" },
				undefined,
				undefined,
				createCtx(process.cwd()),
			),
		).rejects.toThrow(/byte limit/);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("reads local files through the built-in read implementation", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-local-"));
		const filePath = join(tempDir, "note.txt");
		writeFileSync(filePath, "alpha\nbeta\ngamma");

		const tool = loadReadTool();
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		const result = await tool.execute(
			"call-1",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir),
		);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(getTextOutput(result)).toContain("alpha");
		expect(getTextOutput(result)).toContain("beta");
		expect(getTextOutput(result)).toContain("gamma");
	});

	it("lists directory contents instead of failing with EISDIR", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-dir-"));
		writeFileSync(join(tempDir, "note.txt"), "alpha");
		mkdirSync(join(tempDir, "subdir"));

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-dir",
			{ path: tempDir } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir),
		);

		const output = getTextOutput(result);
		expect(output).toContain("note.txt");
		expect(output).toContain("subdir/");
		expect(output).not.toContain("EISDIR");
	});

	it("fetches http(s) URLs and returns the remote text", async () => {
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("hello\nworld", { status: 200, headers: { "content-type": "text/plain" } })),
		);

		const result = await tool.execute(
			"call-2",
			{ path: "https://example.com/readme.txt" } as ReadToolInput,
			undefined,
			undefined,
			createCtx(process.cwd()),
		);

		const output = getTextOutput(result);
		expect(output).toContain("hello");
		expect(output).toContain("world");
	});

	it("accepts an @-prefixed URL and a file_path argument", async () => {
		const tool = loadReadTool();
		const prepared = tool.prepareArguments?.({ file_path: "@https://example.com/a.txt" });
		expect(prepared).toEqual(expect.objectContaining({ path: "@https://example.com/a.txt" }));

		const fetchMock = vi.fn(
			async () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
		);
		vi.stubGlobal("fetch", fetchMock);

		const result = await tool.execute(
			"call-3",
			{ path: "@https://example.com/a.txt" } as ReadToolInput,
			undefined,
			undefined,
			createCtx(process.cwd()),
		);

		expect(fetchMock).toHaveBeenCalled();
		expect(getTextOutput(result)).toContain("ok");
	});

	it("extracts HTML main content as Markdown with Defuddle", async () => {
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						"<html><head><title>Guide</title><style>p{color:red}</style></head><body><nav>Navigation junk</nav><main><article><h1>Title</h1><p>Hello <a href='https://example.com/docs'>documentation</a>.</p><p>This guide contains enough useful article text for main-content extraction.</p></article></main></body></html>",
						{
							status: 200,
							headers: { "content-type": "text/html; charset=utf-8" },
						},
					),
			),
		);

		const result = await tool.execute(
			"call-4",
			{ path: "https://example.com/docs" } as ReadToolInput,
			undefined,
			undefined,
			createCtx(process.cwd()),
		);

		const output = getTextOutput(result);
		expect(output).toContain("# Title");
		expect(output).toContain("Hello");
		expect(output).toContain("[documentation](https://example.com/docs)");
		expect(output).not.toContain("Navigation junk");
		expect(output).not.toContain("<h1>");
		expect(output).not.toContain("color:red");
	});

	it("throws when the HTTP response is not ok", async () => {
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("missing", { status: 404, statusText: "Not Found" })),
		);

		await expect(
			tool.execute(
				"call-5",
				{ path: "https://example.com/missing" } as ReadToolInput,
				undefined,
				undefined,
				createCtx(process.cwd()),
			),
		).rejects.toThrow(/404/);
	});

	it("reads HTML download pages at PDF URLs without invoking the converter", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						"<html><body><article><h1>Download report</h1><p>Please sign in to download the requested report. This page provides access instructions for the document.</p></article></body></html>",
						{ headers: { "content-type": "text/html" } },
					),
			),
		);
		const tool = loadReadTool(createEnhancedReadExtension({ markitdownBin: "/nonexistent/markitdown" }));
		const result = await tool.execute(
			"html-pdf",
			{ path: "https://example.com/report.pdf" },
			undefined,
			undefined,
			createCtx(process.cwd()),
		);
		expect(getTextOutput(result)).toContain("Please sign in to download the requested report");
	});

	it("decodes quoted HTTP charsets", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(Buffer.from([0x63, 0x61, 0x66, 0xe9]), {
						headers: { "content-type": 'text/plain; charset="windows-1252"' },
					}),
			),
		);
		const result = await loadReadTool().execute(
			"charset",
			{ path: "https://example.com/text" },
			undefined,
			undefined,
			createCtx(process.cwd()),
		);
		expect(getTextOutput(result)).toContain("café");
	});

	it("lists directories using the resolved curly-quote path", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-directory-"));
		mkdirSync(join(tempDir, "user’s files"));
		writeFileSync(join(tempDir, "user’s files", "note.txt"), "hello");
		const result = await loadReadTool().execute(
			"directory",
			{ path: "user's files" },
			undefined,
			undefined,
			createCtx(tempDir),
		);
		expect(getTextOutput(result)).toContain("note.txt");
	});

	it("does not convert plain text files when markitdown is available", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-skip-md-"));
		installFakeMarkitdown(tempDir);
		const filePath = join(tempDir, "note.txt");
		writeFileSync(filePath, "alpha\nbeta\ngamma");

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-txt",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir),
		);

		const output = getTextOutput(result);
		expect(output).toContain("alpha");
		expect(output).not.toContain("# Converted");
	});

	it("converts local pdf, docx, and xlsx files with markitdown", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-docs-"));
		installFakeMarkitdown(tempDir);
		const tool = loadReadTool();

		for (const name of ["report.pdf", "notes.docx", "data.xlsx"]) {
			const filePath = join(tempDir, name);
			writeFileSync(filePath, "binary-placeholder");
			const result = await tool.execute(
				`call-${name}`,
				{ path: filePath } as ReadToolInput,
				undefined,
				undefined,
				createCtx(tempDir),
			);
			const output = getTextOutput(result);
			expect(output).toContain("# Converted");
			expect(output).toContain(filePath);
		}
	});

	it("prefers a bundled .venv markitdown over PATH", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-venv-"));
		installFakeMarkitdown(tempDir, "Converted");
		installBundledFakeMarkitdown(tempDir, "Bundled");
		const filePath = join(tempDir, "report.pdf");
		writeFileSync(filePath, "binary-placeholder");

		const tool = loadReadTool(createEnhancedReadExtension({ bundleDir: tempDir }));
		const result = await tool.execute(
			"call-bundled",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir),
		);

		const output = getTextOutput(result);
		expect(output).toContain("# Bundled");
		expect(output).not.toContain("# Converted");
	});

	it("converts fetched PDF responses with markitdown", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-http-pdf-"));
		installFakeMarkitdown(tempDir);
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(Buffer.from("%PDF-1.4 placeholder"), {
						status: 200,
						headers: { "content-type": "application/pdf" },
					}),
			),
		);

		const result = await tool.execute(
			"call-http-pdf",
			{ path: "https://example.com/report.pdf" } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir),
		);

		expect(getTextOutput(result)).toContain("# Converted");
	});

	it("converts local images with markitdown when the model does not support image input", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-image-"));
		installFakeMarkitdown(tempDir);
		const filePath = join(tempDir, "screenshot.png");
		writeFileSync(filePath, TINY_PNG);

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-image-text-only",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);

		expect(getTextOutput(result)).toContain("# Converted");
		expect(getTextOutput(result)).toContain(filePath);
		expect(hasImageBlock(result)).toBe(false);
	});

	it("keeps built-in image content when the model supports image input", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-image-vision-"));
		installFakeMarkitdown(tempDir);
		const filePath = join(tempDir, "screenshot.png");
		writeFileSync(filePath, TINY_PNG);

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-image-vision",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text", "image"]),
		);

		expect(hasImageBlock(result)).toBe(true);
		expect(getTextOutput(result)).not.toContain("# Converted");
	});

	it("converts fetched images with markitdown when the model does not support image input", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-http-image-"));
		installFakeMarkitdown(tempDir);
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(TINY_PNG, {
						status: 200,
						headers: { "content-type": "image/png" },
					}),
			),
		);

		const result = await tool.execute(
			"call-http-image",
			{ path: "https://example.com/screenshot.png" } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);

		expect(getTextOutput(result)).toContain("# Converted");
		expect(hasImageBlock(result)).toBe(false);
	});

	it("uses OCR text when markitdown extracts nothing from an image", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-ocr-"));
		installFakeMarkitdown(tempDir, "Converted", true);
		installFakeTesseract(tempDir, "OCR extracted screenshot text");
		const filePath = join(tempDir, "screenshot.png");
		writeFileSync(filePath, TINY_PNG);

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-image-ocr",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);

		expect(getTextOutput(result)).toContain("OCR extracted screenshot text");
		expect(getTextOutput(result)).not.toContain("No text could be extracted");
		expect(hasImageBlock(result)).toBe(false);
	});

	it("converts macOS screenshot paths that use a regular space before AM/PM", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-nnbsp-"));
		installFakeMarkitdown(tempDir, "Converted", true);
		installFakeTesseract(tempDir, "OCR from macOS screenshot");
		const realName = "Screenshot 2026-08-23 at 7.56.47\u202FPM.png";
		writeFileSync(join(tempDir, realName), TINY_PNG);

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-image-nnbsp",
			{ path: join(tempDir, "Screenshot 2026-08-23 at 7.56.47 PM.png") } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);

		expect(hasImageBlock(result)).toBe(false);
		expect(getTextOutput(result)).toContain("OCR from macOS screenshot");
		expect(getTextOutput(result)).not.toContain("does not support images");
	});

	it("converts extensionless images for non-vision models", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-extless-"));
		installFakeMarkitdown(tempDir);
		installFakeTesseract(tempDir, "OCR from extensionless image");
		const filePath = join(tempDir, "screenshot");
		writeFileSync(filePath, TINY_PNG);

		const tool = loadReadTool();
		const result = await tool.execute(
			"call-image-extless",
			{ path: filePath } as ReadToolInput,
			undefined,
			undefined,
			createCtx(tempDir, ["text"]),
		);

		expect(hasImageBlock(result)).toBe(false);
		expect(getTextOutput(result)).toMatch(/Converted|OCR from extensionless image/);
	});

	it("throws when markitdown is missing for a document file", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-no-cli-"));
		mkdirSync(join(tempDir, "empty-bin"));
		process.env.PATH = join(tempDir, "empty-bin");
		const filePath = join(tempDir, "report.pdf");
		writeFileSync(filePath, "binary-placeholder");

		const tool = loadReadTool();
		await expect(
			tool.execute(
				"call-missing-cli",
				{ path: filePath } as ReadToolInput,
				undefined,
				undefined,
				createCtx(tempDir),
			),
		).rejects.toThrow(/markitdown CLI not found/);
	});

	it("throws when markitdown conversion fails", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-enhanced-read-fail-"));
		installFakeMarkitdown(tempDir);
		const filePath = join(tempDir, "fail-convert.pdf");
		writeFileSync(filePath, "binary-placeholder");

		const tool = loadReadTool();
		await expect(
			tool.execute("call-fail", { path: filePath } as ReadToolInput, undefined, undefined, createCtx(tempDir)),
		).rejects.toThrow(/conversion failed/);
	});

	it("rejects oversized responses from content-length", async () => {
		const tool = loadReadTool();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response("ignored", {
						status: 200,
						headers: { "content-type": "text/plain", "content-length": String(3 * 1024 * 1024) },
					}),
			),
		);

		await expect(
			tool.execute(
				"call-6",
				{ path: "https://example.com/huge.txt" } as ReadToolInput,
				undefined,
				undefined,
				createCtx(process.cwd()),
			),
		).rejects.toThrow(/byte limit/);
	});
});
