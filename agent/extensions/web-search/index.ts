/**
 * Web search - DDGS result discovery, with optional extraction of top pages.
 *
 * No API key. DDGS handles provider failover; page cleanup uses fetch + Defuddle.
 * Pages are fetched through safe-fetch.ts, which never reaches this computer
 * or the local network. The app's bundled Python (PI_DDGS_PYTHON) runs DDGS;
 * `npm run bundle` installs it.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type AgentToolUpdateCallback,
	type ExtensionAPI,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadAccess } from "../access.ts";
import { safeFetch } from "../safe-fetch.ts";

const DEFAULT_LIMIT = 3;
const PER_RESULT_MAX_BYTES = 6 * 1024;
const PER_RESULT_MAX_LINES = 200;
const SEARCH_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 20_000;
const SEARCH_CACHE_TTL_MS = 15 * 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 50;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const DDGS_BRIDGE_PATH = join(EXTENSION_DIR, "ddgs_bridge.py");
const DDGS_VENV_PYTHON = join(
	EXTENSION_DIR,
	".venv",
	process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHROME_SELECTORS = [
	"nav",
	"header",
	"footer",
	"aside",
	"script",
	"style",
	"noscript",
	"iframe",
	"template",
	"[role='banner']",
	"[role='navigation']",
	"[role='complementary']",
	"[role='dialog']",
	".sidebar",
	"#sidebar",
];
const FETCH_HEADERS = {
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.9",
	"User-Agent": USER_AGENT,
	"Upgrade-Insecure-Requests": "1",
	"Sec-Fetch-Dest": "document",
	"Sec-Fetch-Mode": "navigate",
	"Sec-Fetch-Site": "none",
	"Sec-Fetch-User": "?1",
};

interface SearchHit {
	title: string;
	url: string;
}

interface SearchDetails {
	query: string;
	resultCount: number;
	hits: SearchHit[];
	status?: "ok" | "unavailable" | "setup-required";
	error?: string;
}

interface ScrapedResult {
	title: string;
	url: string;
	description?: string;
	markdown?: string;
	error?: string;
}

interface RawHit {
	title: string;
	url: string;
	description?: string;
}

interface SearchOutcome {
	hits: RawHit[];
	unavailable: boolean;
	setupError?: string;
	error?: string;
}

interface SearchCacheEntry {
	expiresAt: number;
	hits: RawHit[];
}

let searchLock: Promise<void> = Promise.resolve();
const searchCache = new Map<string, SearchCacheEntry>();

class DdgsSetupError extends Error {}

function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	return String(error);
}

function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
		return true;
	}
	return "name" in error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function ddgsPythonCommand(): string {
	const configured = process.env.PI_DDGS_PYTHON?.trim();
	if (configured) return configured;
	if (existsSync(DDGS_VENV_PYTHON)) return DDGS_VENV_PYTHON;
	return process.platform === "win32" ? "python" : "python3";
}

function withSearchLock<T>(fn: () => Promise<T>): Promise<T> {
	const run = searchLock.then(fn, fn);
	searchLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

function searchingUpdate(
	onUpdate: AgentToolUpdateCallback<SearchDetails | undefined> | undefined,
	query: string,
	status: string,
): void {
	onUpdate?.({
		content: [{ type: "text", text: status }],
		details: { query, resultCount: 0, hits: [] },
	});
}

function parseDdgsOutput(output: string): RawHit[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw new Error("DDGS returned invalid JSON");
	}
	if (!Array.isArray(parsed)) {
		throw new Error("DDGS returned an unexpected result");
	}

	const hits: RawHit[] = [];
	const seen = new Set<string>();
	for (const result of parsed) {
		if (!result || typeof result !== "object") continue;
		const item = result as Record<string, unknown>;
		const title = typeof item.title === "string" ? item.title.trim() : "";
		const url = typeof item.url === "string" ? item.url.trim() : "";
		const description = typeof item.description === "string" ? item.description.trim() : "";
		if (!parseHttpUrl(url)) continue;
		if (seen.has(url)) continue;
		seen.add(url);
		hits.push({
			title: title || "(no title)",
			url,
			description: description || undefined,
		});
		if (hits.length >= DEFAULT_LIMIT) break;
	}
	return hits;
}

async function ddgsSearchOnce(
	pi: ExtensionAPI,
	query: string,
	signal: AbortSignal | undefined,
): Promise<RawHit[]> {
	const result = await pi.exec(
		ddgsPythonCommand(),
		[DDGS_BRIDGE_PATH, query, String(DEFAULT_LIMIT + 2)],
		{ signal, timeout: SEARCH_TIMEOUT_MS },
	);
	if (signal?.aborted) {
		throw signal.reason ?? new Error("Operation aborted");
	}
	if (result.killed) {
		throw new Error(`DDGS search timed out after ${SEARCH_TIMEOUT_MS / 1000} seconds`);
	}
	if (result.code !== 0) {
		const message = result.stderr.trim().slice(0, 1_000);
		if (result.code === 2 || !message) {
			throw new DdgsSetupError(
				message ||
					"Python or DDGS is unavailable. Create .pi/extensions/web-search/.venv and install requirements.txt.",
			);
		}
		throw new Error(message);
	}
	return parseDdgsOutput(result.stdout);
}

function normalizeSearchQuery(query: string): string {
	return query.trim().replace(/\s+/g, " ").toLowerCase();
}

function cachedSearch(query: string): RawHit[] | undefined {
	const key = normalizeSearchQuery(query);
	const cached = searchCache.get(key);
	if (!cached) return undefined;
	if (cached.expiresAt <= Date.now()) {
		searchCache.delete(key);
		return undefined;
	}
	searchCache.delete(key);
	searchCache.set(key, cached);
	return cached.hits;
}

function cacheSearch(query: string, hits: RawHit[]): void {
	const key = normalizeSearchQuery(query);
	searchCache.delete(key);
	searchCache.set(key, {
		expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
		hits,
	});
	while (searchCache.size > SEARCH_CACHE_MAX_ENTRIES) {
		const oldest = searchCache.keys().next().value;
		if (typeof oldest !== "string") break;
		searchCache.delete(oldest);
	}
}

async function searchHits(
	pi: ExtensionAPI,
	query: string,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SearchDetails | undefined> | undefined,
): Promise<SearchOutcome> {
	return withSearchLock(async () => {
		signal?.throwIfAborted();
		const cached = cachedSearch(query);
		if (cached) {
			searchingUpdate(onUpdate, query, "Using cached search results...");
			return { hits: cached, unavailable: false };
		}

		searchingUpdate(onUpdate, query, "Searching...");
		try {
			const hits = await ddgsSearchOnce(pi, query, signal);
			if (hits.length > 0) {
				cacheSearch(query, hits);
			}
			return { hits, unavailable: false };
		} catch (error) {
			if (isAbortError(error) || signal?.aborted) throw error;
			if (error instanceof DdgsSetupError) {
				return {
					hits: [],
					unavailable: true,
					setupError: error.message,
				};
			}
			return {
				hits: [],
				unavailable: true,
				error: errorMessage(error).slice(0, 1_000),
			};
		}
	});
}

function parseHttpUrl(value: string): URL | undefined {
	try {
		const url = new URL(value);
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

function isHtml(contentType: string | null, text: string): boolean {
	const mime = contentTypeMime(contentType);
	if (mime === "text/html" || mime === "application/xhtml+xml") return true;
	const start = text.slice(0, 256).trim().toLowerCase();
	return start.startsWith("<!doctype html") || start.startsWith("<html");
}

function truncateText(text: string, maxBytes: number, maxLines: number): string {
	const truncation = truncateHead(text, { maxBytes, maxLines });
	if (!truncation.truncated) return truncation.content;
	return `${truncation.content}\n\n[truncated]`;
}

async function readResponseBody(response: Response, signal?: AbortSignal): Promise<Buffer> {
	if (!response.body) {
		const buffer = Buffer.from(await response.arrayBuffer());
		return buffer.byteLength > MAX_RESPONSE_BYTES ? buffer.subarray(0, MAX_RESPONSE_BYTES) : buffer;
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
		if (size + value.byteLength > MAX_RESPONSE_BYTES) {
			chunks.push(value.subarray(0, MAX_RESPONSE_BYTES - size));
			await reader.cancel();
			break;
		}
		chunks.push(value);
		size += value.byteLength;
	}
	return Buffer.concat(chunks);
}

function stripChrome(document: { querySelectorAll: (selector: string) => Iterable<{ remove: () => void }> }): void {
	for (const selector of CHROME_SELECTORS) {
		try {
			for (const el of [...document.querySelectorAll(selector)]) {
				el.remove();
			}
		} catch {
			// linkedom rejects some selectors used by live pages
		}
	}
}

function sanitizeCanonicalLinks(
	document: {
		querySelectorAll: (selector: string) => Iterable<{
			remove: () => void;
			getAttribute: (name: string) => string | null;
			setAttribute: (name: string, value: string) => void;
		}>;
	},
	pageUrl: string,
): void {
	try {
		for (const link of [...document.querySelectorAll('link[rel="canonical"]')]) {
			const href = (link.getAttribute("href") ?? "").split(",")[0]?.trim() ?? "";
			if (parseHttpUrl(href)) {
				link.setAttribute("href", href);
			} else {
				link.setAttribute("href", pageUrl);
			}
		}
	} catch {
		// ignore
	}
}

function isChallengeHtml(html: string, title = ""): boolean {
	const head = html.slice(0, 12_000).toLowerCase();
	const challengeTitle =
		/^(just a moment|attention required|checking your browser|verify you are human|captcha)[.!…]*(\s*\|\s*cloudflare)?$/i.test(
			title.trim(),
		);
	return (
		challengeTitle ||
		head.includes("cf-browser-verification") ||
		head.includes("/cdn-cgi/challenge-platform/") ||
		head.includes("enable javascript and cookies to continue")
	);
}

function dropLeadingChrome(markdown: string): string {
	const heading = markdown.search(/^#{1,6} /m);
	if (heading <= 0) return markdown;
	const prefix = markdown.slice(0, heading);
	const prefixText = prefix.replace(/\s+/g, " ").trim();
	const looksLikeChrome =
		prefixText.length < 160 || /購物車|your cart is empty|skip to main content/i.test(prefixText);
	if (looksLikeChrome && prefix.length < 1500) {
		return markdown.slice(heading).trim();
	}
	return markdown;
}

function cleanMarkdown(markdown: string): string {
	return dropLeadingChrome(
		markdown
			.replace(/\{\{[^}]*\}\}/g, "")
			.replace(/\[Skip to [^\]]+\]\([^)]*\)/gi, "")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
	);
}

function isUsefulMarkdown(markdown: string): boolean {
	const withoutLinks = markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
	const withoutMarkup = withoutLinks.replace(/[#>*`|_~-]/g, " ").replace(/\s+/g, " ").trim();
	return withoutMarkup.length >= 200;
}

function markdownFromDefuddle(result: { content?: unknown; contentMarkdown?: unknown }): string {
	if (typeof result.contentMarkdown === "string" && result.contentMarkdown.trim()) {
		return result.contentMarkdown.trim();
	}
	if (typeof result.content === "string" && result.content.trim()) {
		return result.content.trim();
	}
	return "";
}

async function scrapeToMarkdown(url: string, signal: AbortSignal): Promise<string> {
	const parsed = parseHttpUrl(url);
	if (!parsed) {
		throw new Error(`Not an http(s) URL: ${url}`);
	}

	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	const combined = AbortSignal.any([signal, timeout]);
	const response = await safeFetch(parsed, {
		signal: combined,
		redirect: "follow",
		headers: FETCH_HEADERS,
	});

	const finalUrl = response.url ? parseHttpUrl(response.url) : parsed;
	if (!finalUrl) {
		throw new Error(`Refusing non-http(s) redirect target: ${response.url}`);
	}

	const contentType = response.headers.get("content-type");
	const body = await readResponseBody(response, combined);
	const text = decodeText(body, contentType);
	if (!response.ok) {
		throw new Error(`${response.status} ${response.statusText}`);
	}

	const mime = contentTypeMime(contentType);

	if (mime.startsWith("text/") && mime !== "text/html" && mime !== "text/xml" && !mime.endsWith("+xml")) {
		if (!text.trim()) throw new Error("Empty text response");
		return text.trim();
	}

	if (!isHtml(contentType, text)) {
		throw new Error(`Unsupported content type: ${mime || "unknown"}`);
	}

	const { document } = parseHTML(text);
	const title = document.querySelector("title")?.textContent?.trim() ?? "";
	if (isChallengeHtml(text, title)) {
		throw new Error("Blocked by bot protection");
	}
	sanitizeCanonicalLinks(document, finalUrl.href);
	stripChrome(document);

	let markdown = "";
	try {
		const extracted = await Defuddle(document, finalUrl.href, {
			markdown: true,
			useAsync: false,
			removeImages: true,
		});
		markdown = cleanMarkdown(markdownFromDefuddle(extracted));
	} catch (error) {
		throw new Error(`Failed to extract content: ${errorMessage(error)}`);
	}
	if (!isUsefulMarkdown(markdown)) {
		throw new Error("No main content extracted");
	}
	return markdown;
}

function formatResults(results: ScrapedResult[], discoveryOnly: boolean): string {
	if (results.length === 0) return "No results found.";

	const parts: string[] = [];
	for (const [i, r] of results.entries()) {
		const lines = [`## Result ${i + 1}: ${r.title}`, `URL: ${r.url}`];
		if (r.description) lines.push(`Description: ${truncateText(r.description, 800, 4)}`);
		if (r.markdown) {
			lines.push("", truncateText(r.markdown, PER_RESULT_MAX_BYTES, PER_RESULT_MAX_LINES));
		} else if (r.error) {
			lines.push("", `(no page content: ${r.error})`);
		} else if (!discoveryOnly) {
			lines.push("", "(no page content)");
		}
		parts.push(lines.join("\n"));
	}
	if (discoveryOnly) parts.push("Use read with a result URL to verify the page before citing it.");
	return parts.join("\n\n---\n\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "search",
		label: "Search",
		description: "Search the web for titles, URLs, and snippets. Outside the Research collection, also fetch the top pages.",
		promptSnippet: "Search the web for sources",
		promptGuidelines: [
			"Use search when you need current web information or online documentation.",
			"Issue at most one search per turn. Do not retry in the same turn after no results or temporary unavailability.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
		}),

		async execute(_toolCallId, params, signal, onUpdate) {
			signal?.throwIfAborted();
			const discoveryOnly = loadAccess().collection === "research";
			if (!params.query.trim()) throw new Error("Search query must not be empty");
			onUpdate?.({
				content: [{ type: "text", text: "Searching..." }],
				details: { query: params.query, resultCount: 0, hits: [] },
			});

			let outcome: SearchOutcome;
			try {
				outcome = await searchHits(pi, params.query, signal, onUpdate);
			} catch (error) {
				if (isAbortError(error) || signal?.aborted) throw error;
				outcome = {
					hits: [],
					unavailable: true,
					error: errorMessage(error).slice(0, 1_000),
				};
			}
			const rawHits = outcome.hits;

			const hits: SearchHit[] = [];
			const pending: ScrapedResult[] = [];

			for (const result of rawHits) {
				const hit = {
					title: result.title,
					url: result.url,
				};
				hits.push(hit);
				pending.push({
					...hit,
					description: result.description,
				});
			}

			if (pending.length === 0) {
				const text = outcome.setupError
					? `Search setup required: ${outcome.setupError}`
					: outcome.unavailable
						? "Search is temporarily unavailable. Do not retry this turn."
						: "No results found.";
				return {
					content: [{ type: "text" as const, text }],
					details: {
						query: params.query,
						resultCount: 0,
						hits: [],
						status: outcome.setupError ? "setup-required" : outcome.unavailable ? "unavailable" : "ok",
						error: outcome.error,
					} satisfies SearchDetails,
				};
			}

			let results = pending;
			if (!discoveryOnly) {
				onUpdate?.({
					content: [{ type: "text", text: "Fetching pages..." }],
					details: { query: params.query, resultCount: pending.length, hits },
				});
				results = await Promise.all(pending.map(async (item) => {
					try {
						const markdown = await scrapeToMarkdown(item.url, signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS));
						return { ...item, markdown };
					} catch (error) {
						if (signal?.aborted) throw error;
						return { ...item, error: errorMessage(error) };
					}
				}));
			}

			const text = truncateHead(formatResults(results, discoveryOnly), {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			}).content;

			return {
				content: [{ type: "text" as const, text }],
				details: {
					query: params.query,
					resultCount: results.length,
					hits,
					status: "ok",
				} satisfies SearchDetails,
			};
		},

		renderCall(args, theme) {
			const text = theme.fg("toolTitle", theme.bold("search ")) + theme.fg("accent", `"${args.query ?? ""}"`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) {
				const partial = result.content[0];
				const status = partial?.type === "text" && partial.text ? partial.text : "Searching...";
				return new Text(theme.fg("warning", status), 0, 0);
			}

			const details = result.details as SearchDetails | undefined;
			if (!details) {
				return new Text(theme.fg("dim", "Done"), 0, 0);
			}

			if (details.resultCount === 0) {
				const text =
					details.status === "setup-required"
						? "Search setup required"
						: details.status === "unavailable"
							? "Search temporarily unavailable"
							: "No results";
				return new Text(theme.fg("dim", text), 0, 0);
			}

			let text = theme.fg(
				"success",
				`${details.resultCount} result${details.resultCount === 1 ? "" : "s"}`,
			);
			for (const hit of details.hits) {
				text += `\n${theme.fg("muted", hit.title)} ${theme.fg("dim", hit.url)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}
