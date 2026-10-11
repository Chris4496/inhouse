import { afterEach, describe, expect, it, vi } from "vitest";
import { createAskTool } from "../../../.pi/extensions/ask.ts";
import webSearch from "../../../.pi/extensions/web-search/index.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/index.ts";

const ctx = {} as ExtensionContext;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("project-local ask", () => {
	it.each([
		{ question: "  ", options: ["Yes", "No"] },
		{ question: "Continue?", options: ["Yes", " "] },
		{ question: "Continue?", options: ["Yes", " Yes "] },
	])("rejects invalid trimmed choices: %j", async (params) => {
		const select = vi.fn();
		const tool = createAskTool({ select, input: vi.fn() });
		await expect(tool.execute("ask", params, undefined, undefined, ctx)).rejects.toThrow(/blank|distinct/);
		expect(select).not.toHaveBeenCalled();
	});

	it("returns the selected option without its display number", async () => {
		const tool = createAskTool({ select: vi.fn().mockResolvedValue("1. Yes"), input: vi.fn() });
		const result = await tool.execute(
			"ask",
			{ question: "Continue?", options: ["Yes", "No"] },
			undefined,
			undefined,
			ctx,
		);
		expect(result.details).toMatchObject({ answer: "Yes", answerType: "option" });
	});

	it("does not reopen a dialog after cancellation during custom input", async () => {
		const controller = new AbortController();
		const select = vi.fn().mockResolvedValue("3. Other (type a response)");
		const input = vi.fn(async () => {
			controller.abort(new Error("Stopped"));
			return undefined;
		});
		await expect(
			createAskTool({ select, input }).execute(
				"ask",
				{ question: "Continue?", options: ["Yes", "No"] },
				controller.signal,
				undefined,
				ctx,
			),
		).rejects.toThrow("Stopped");
		expect(select).toHaveBeenCalledOnce();
	});
});

function searchTool(exec: ExtensionAPI["exec"]): ToolDefinition {
	let tool: ToolDefinition | undefined;
	webSearch({
		exec,
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
	} as ExtensionAPI);
	if (!tool) throw new Error("Search tool was not registered");
	return tool;
}

describe("project-local search", () => {
	it("rejects blank queries without running Python", async () => {
		const exec = vi.fn();
		await expect(searchTool(exec).execute("search", { query: "  " }, undefined, undefined, ctx)).rejects.toThrow(
			"must not be empty",
		);
		expect(exec).not.toHaveBeenCalled();
	});

	it.each([
		["text/plain", "A CAPTCHA guide describes how to verify you are human."],
		[
			"text/html",
			`<html><head><title>CAPTCHA guide</title></head><body><article><h1>Human verification</h1><p>${"A CAPTCHA guide explains how websites verify you are human and handle unusual traffic. ".repeat(8)}</p></article></body></html>`,
		],
	])("does not mistake ordinary %s content for bot protection", async (mime, body) => {
		const exec = vi.fn().mockResolvedValue({
			code: 0,
			killed: false,
			stderr: "",
			stdout: JSON.stringify([{ title: "Guide", url: "https://example.com/guide" }]),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { headers: { "content-type": mime } })),
		);
		const result = await searchTool(exec).execute(
			"search",
			{ query: `captcha guide ${mime}` },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining("A CAPTCHA guide") })]);
		expect(result.content).toEqual([
			expect.objectContaining({ text: expect.not.stringContaining("Blocked by bot protection") }),
		]);
	});

	it("still identifies a challenge page by its title", async () => {
		const exec = vi.fn().mockResolvedValue({
			code: 0,
			killed: false,
			stderr: "",
			stdout: JSON.stringify([{ title: "Guide", url: "https://example.com/challenge" }]),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response("<html><head><title>Just a moment...</title></head><body>Please wait</body></html>", {
						headers: { "content-type": "text/html" },
					}),
			),
		);
		const result = await searchTool(exec).execute(
			"search",
			{ query: "challenge regression" },
			undefined,
			undefined,
			ctx,
		);
		expect(result.content).toEqual([
			expect.objectContaining({ text: expect.stringContaining("Blocked by bot protection") }),
		]);
	});

	it("does not run a queued search after it is aborted", async () => {
		let finish!: (result: Awaited<ReturnType<ExtensionAPI["exec"]>>) => void;
		const exec = vi.fn(
			() =>
				new Promise<Awaited<ReturnType<ExtensionAPI["exec"]>>>((resolve) => {
					finish = resolve;
				}),
		);
		const tool = searchTool(exec);
		const first = tool.execute("first", { query: "queue first" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce());
		const controller = new AbortController();
		const second = tool.execute("second", { query: "queue second" }, controller.signal, undefined, ctx);
		const rejected = expect(second).rejects.toThrow("Stopped");
		controller.abort(new Error("Stopped"));
		finish({ code: 0, stdout: "[]", stderr: "", killed: false });
		await first;
		await rejected;
		expect(exec).toHaveBeenCalledOnce();
	});
});
