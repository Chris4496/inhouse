import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadAccess } from "../access.ts";

const BRIDGE = fileURLToPath(new URL("./ddgs_bridge.py", import.meta.url));
const EXTENSION_DIR = fileURLToPath(new URL(".", import.meta.url));
const RESULT_LIMIT = 5;

interface SearchHit {
	title: string;
	url: string;
	description: string;
}

interface SearchDetails {
	query: string;
	resultCount: number;
	hits: Omit<SearchHit, "description">[];
}

function pythonCommand(): string {
	const configured = process.env.PI_DDGS_PYTHON?.trim();
	if (configured) return configured;
	const local = join(EXTENSION_DIR, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
	if (existsSync(local)) return local;
	return process.platform === "win32" ? "python" : "python3";
}

function preview(value: unknown, limit: number): string {
	if (typeof value !== "string") return "";
	const line = value.replace(/\s+/g, " ").trim();
	const chars = Array.from(line);
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("").trimEnd()}…` : line;
}

function parseHits(output: string): SearchHit[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw new Error("The search provider returned an unreadable response.");
	}
	if (!Array.isArray(parsed)) throw new Error("The search provider returned an unreadable response.");
	const hits: SearchHit[] = [];
	const seen = new Set<string>();
	for (const result of parsed) {
		if (!result || typeof result.url !== "string") continue;
		const url = URL.parse(result.url);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
		seen.add(url.href);
		hits.push({
			title: preview(result.title, 180) || url.hostname,
			url: url.href,
			description: preview(result.description, 420),
		});
		if (hits.length === RESULT_LIMIT) break;
	}
	return hits;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "search",
		label: "Search",
		description: "Search the web with one query. Returns up to five titles, URLs, and snippets.",
		promptSnippet: "Search the web for sources",
		promptGuidelines: ["Use read to verify important facts in the source pages before citing them."],
		executionMode: "sequential",
		parameters: Type.Object({
			query: Type.String({ minLength: 1, description: "Web search query" }),
		}),

		async execute(_toolCallId, { query }, signal, onUpdate) {
			signal?.throwIfAborted();
			query = query.trim();
			if (!query) throw new Error("Search query must not be empty.");
			if (!loadAccess().web) throw new Error("Web search is switched off.");
			onUpdate?.({
				content: [{ type: "text", text: "Searching…" }],
				details: { query, resultCount: 0, hits: [] },
			});
			const run = await pi.exec(pythonCommand(), [BRIDGE, query, String(RESULT_LIMIT)], { signal, timeout: 20_000 });
			signal?.throwIfAborted();
			if (!loadAccess().web) throw new Error("Web search is switched off.");
			if (run.killed) throw new Error("Web search timed out.");
			if (run.code === 2) throw new Error("Inhouse could not start its bundled web search engine.");
			if (run.code !== 0) throw new Error("Web search could not get a response from its providers.");

			const hits = parseHits(run.stdout);
			const results = hits.map(({ title, url, description }, index) =>
				[`${index + 1}. ${title}`, url, description].filter(Boolean).join("\n"));
			return {
				content: [{ type: "text", text: results.join("\n\n") || "No results found." }],
				details: { query, resultCount: hits.length, hits: hits.map(({ title, url }) => ({ title, url })) } satisfies SearchDetails,
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `"${args.query ?? ""}"`), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Searching…"), 0, 0);
			const details = result.details as SearchDetails | undefined;
			if (!details) {
				const content = result.content[0];
				return new Text(theme.fg("error", content?.type === "text" ? content.text : "Search failed"), 0, 0);
			}
			if (!details.resultCount) return new Text(theme.fg("dim", "No results"), 0, 0);
			const label = `${details.resultCount} result${details.resultCount === 1 ? "" : "s"}`;
			const links = details.hits.map(({ title, url }) => `${theme.fg("muted", title)} ${theme.fg("dim", url)}`);
			return new Text([theme.fg("success", label), ...links].join("\n"), 0, 0);
		},
	});
}
