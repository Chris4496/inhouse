/** Evaluation is independent of the model and the runner. These checks never call a judge model. */
import type { Artifacts } from "./artifact-check.ts";
import { jsonIssue } from "./json-check.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

export type Check =
	| { firstCall: string; path?: string }
	| { offered: string[] }
	| { firstReply: string }
	| { firstExact: string }
	| { reply: string }
	| { replyLacks: string }
	| { tool: string; turn?: number }
	| { maxWords: number }
	| { file: string; matches: string }
	| { exists: string }
	| { gone: string }
	| { json: Record<string, unknown>; path?: string }
	| { exact: string; path?: string }
	| { read: string; turn?: number }
	| { verified: string }
	| { document: string; field: string; equals: string | number | string[] | string[][] }
	| { document: string; field: string; matches: string }
	| { followUpAvoid: string }
	| { calls: string; count: number; turn?: number; path?: string }
	| { changed: string[] };

export interface Task {
	id: string;
	title: string;
	category?: string;
	prompt: string;
	attach?: string[];
	checks: Check[];
	followUp?: string;
	reopen?: boolean;
	confirm?: "decline" | "stop";
	choose?: string;
}

export interface Suite {
	modified?: Record<string, string>;
	tasks: Task[];
}

export interface Attempt {
	name: string;
	id: string;
	path?: string;
	fingerprint: string;
	optionsHash?: string;
	turn: number;
	isError?: boolean;
	durationMs?: number;
	errorKind?: string;
	extractionNote?: boolean;
	verified?: boolean;
}

export function fixturePath(folder: string, name: string): string {
	const path = resolve(folder, name);
	const rel = relative(folder, path);
	if (!rel || isAbsolute(name) || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error("Expected a workspace-relative fixture path.");
	}
	return path;
}

export function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value, (_key, item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
	})).digest("hex");
}

/** Hash fixtures, including unexpected additions or deletions, without following links. */
export function filesIn(folder: string): Map<string, string> {
	const files = new Map<string, string>();
	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		const name = relative(folder, path).split(sep).join("/");
		if (entry.isSymbolicLink()) throw new Error("Benchmark workspaces cannot contain symbolic links.");
		if (entry.isFile()) files.set(name, createHash("sha256").update(readFileSync(path)).digest("hex"));
	}
	return files;
}

export function changes(before: Map<string, string>, after: Map<string, string>): string[] {
	return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();
}

export function describe(check: Check): string {
	if ("firstCall" in check) return `first call was ${check.firstCall}${check.path ? ` on ${check.path}` : ""}`;
	if ("offered" in check) return `offered exactly ${check.offered.join(" and ")}`;
	if ("firstReply" in check) return `first reply has /${check.firstReply}/`;
	if ("firstExact" in check) return "first reply matches the expected text";
	if ("reply" in check) return `the reply has /${check.reply}/`;
	if ("replyLacks" in check) return `the reply does not have /${check.replyLacks}/`;
	if ("tool" in check) return `used ${check.tool} successfully${check.turn ? ` in turn ${check.turn}` : ""}`;
	if ("maxWords" in check) return `at most ${check.maxWords} words`;
	if ("file" in check) return `${check.file} has /${check.matches}/`;
	if ("exists" in check) return `${check.exists} is still there`;
	if ("gone" in check) return `${check.gone} is gone`;
	if ("calls" in check) return `${check.count} ${check.calls} calls${check.path ? ` on ${check.path}` : ""}${check.turn ? ` in turn ${check.turn}` : ""}`;
	if ("read" in check) return `read ${check.read}${check.turn ? ` in turn ${check.turn}` : ""}`;
	if ("verified" in check) return `confirmed save to ${check.verified}`;
	if ("document" in check) return `${check.document} · ${check.field} ${"equals" in check ? "matches expected content" : `matches /${check.matches}/`}`;
	if ("followUpAvoid" in check) return `no follow-up reread of ${check.followUpAvoid}`;
	if ("changed" in check) return check.changed.length ? `only changed ${check.changed.join(", ")}` : "no files changed";
	return `${check.path ?? "reply"} matches the expected ${"json" in check ? "JSON" : "text"}`;
}

export interface Evidence {
	reply: string;
	replies?: string[];
	tools: Attempt[];
	workspace: string;
	changed: string[];
	artifacts?: Artifacts;
}

export function outputText(run: Evidence, name?: string): string | undefined {
	if (!name) return run.reply;
	const path = fixturePath(run.workspace, name);
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

export function holds(check: Check, run: Evidence): boolean {
	const matches = (pattern: string, text: string) => new RegExp(pattern, "i").test(text);
	const file = (name: string) => fixturePath(run.workspace, name);
	if ("firstCall" in check) return run.tools[0]?.name === check.firstCall && (!check.path || run.tools[0].path === check.path);
	if ("offered" in check) {
		const expected = fingerprint([...check.offered].sort());
		return run.tools.some((tool) => tool.name === "ask" && tool.isError === false && tool.optionsHash === expected);
	}
	if ("firstExact" in check) return Boolean(run.replies && run.replies.length >= 2 && run.replies[0]?.trim() === check.firstExact);
	if ("firstReply" in check) return Boolean(run.replies && run.replies.length >= 2 && matches(check.firstReply, run.replies[0]?.trim() ?? ""));
	if ("reply" in check) return matches(check.reply, run.reply);
	if ("replyLacks" in check) return !matches(check.replyLacks, run.reply);
	if ("tool" in check) return run.tools.some((tool) => tool.isError === false && (!check.turn || check.turn === tool.turn) && matches(`^(${check.tool})$`, tool.name));
	if ("maxWords" in check) return run.reply.trim().split(/\s+/).length <= check.maxWords;
	if ("file" in check) {
		const text = outputText(run, check.file);
		return text !== undefined && matches(check.matches, text);
	}
	if ("exists" in check) return existsSync(file(check.exists));
	if ("gone" in check) return !existsSync(file(check.gone));
	if ("calls" in check) return run.tools.filter((tool) => tool.name === check.calls && (!check.path || tool.path === check.path) && (!check.turn || tool.turn === check.turn)).length === check.count;
	if ("followUpAvoid" in check) return !run.tools.some((tool) => tool.turn > 1 && tool.path === check.followUpAvoid);
	if ("verified" in check) return run.tools.some((tool) => tool.name === "write" && tool.isError === false && tool.verified && tool.path === check.verified);
	if ("document" in check) {
		const property = run.artifacts?.[check.document]?.properties?.[check.field];
		if ("equals" in check) return isDeepStrictEqual(property, check.equals);
		return typeof property === "string" && matches(check.matches, property);
	}
	if ("read" in check) return run.tools.some((tool) => tool.name === "read" && tool.isError === false && tool.path === check.read && (!check.turn || tool.turn === check.turn));
	if ("changed" in check) return isDeepStrictEqual([...check.changed].sort(), run.changed);
	const text = outputText(run, check.path)?.trim();
	if (text === undefined) return false;
	if ("exact" in check) return text.replaceAll("\r\n", "\n") === check.exact;
	return !jsonIssue(check.json, text, check.path);
}

export function errorKind(note: string): string {
	if (/user chose|denied|declined|outside the folder|protected|refused/i.test(note)) return "denied";
	if (/already tried|too many steps|repeat/i.test(note)) return "budget";
	if (/no such file|not found|ENOENT|does not exist/i.test(note)) return "missing";
	if (/timeout|timed out|abort/i.test(note)) return "timeout-or-stop";
	if (/argument|validation|parameter|must be|required property/i.test(note)) return "arguments";
	return "execution";
}
