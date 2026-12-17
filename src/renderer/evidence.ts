import { type ExtractedValue, type Passage, passages } from "../../agent/extensions/documents/records.ts";
import type { ToolItem } from "./state.ts";

export function fileName(path: string): string {
	return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

export function toolPath(item: ToolItem, workspace: string) {
	const path = typeof item.args.path === "string" ? item.args.path.replace(/^@/, "") : "";
	if (item.resolvedPath) return item.resolvedPath;
	if (!path || /^(?:[/\\]|~(?:[/\\]|$)|[a-z]:[/\\]|https?:\/\/)/i.test(path)) return path;
	const base = workspace.replace(/[/\\]+$/, "");
	const sep = workspace.includes("\\") ? "\\" : "/";
	return `${base}${sep}${path.replace(/^\.[/\\]/, "")}`;
}

export interface Source {
	path: string;
	name: string;
	label?: string;
	rows: Passage[];
	fields: ExtractedValue[];
	warnings: string[];
}

export function collectSources(tools: ToolItem[], workspace: string): Source[] {
	const byPath = new Map<string, Source>();
	for (const step of tools) {
		if (step.status !== "done" || step.name !== "read" || !step.excerpt) continue;
		const path = toolPath(step, workspace);
		if (!path || /^https?:\/\//i.test(path)) continue;
		const rows = passages(step.excerpt);
		if (!rows.length && !step.warning) continue;
		const source = byPath.get(path) ?? { path, name: fileName(path), rows: [], fields: [], warnings: [] } as Source;
		source.rows.push(...rows);
		if (step.values) source.fields.push(...step.values);
		if (step.warning && !source.warnings.includes(step.warning)) source.warnings.push(step.warning);
		byPath.set(path, source);
	}
	const all = [...byPath.values()];
	for (const source of all) {
		const peers = all.filter((other) => other.name.toLowerCase() === source.name.toLowerCase());
		if (peers.length > 1) {
			// Show enough of each path to distinguish two revisions with the same filename.
			const segments = source.path.split(/[/\\]/);
			for (let n = 2; n <= segments.length; n++) {
				const suffix = segments.slice(-n).join("/");
				source.label = suffix;
				if (!peers.some((other) => other !== source && other.path.split(/[/\\]/).slice(-n).join("/").toLowerCase() === suffix.toLowerCase())) break;
			}
		}
		// A later query often overlaps the opening excerpt.
		source.rows = [...new Map(source.rows.map((row) => [JSON.stringify(row), row])).values()]
			.sort((a, b) => (a.page ?? 0) - (b.page ?? 0) || a.line - b.line);
		source.fields = [...new Map(source.fields.map((value) => [JSON.stringify(value), value])).values()];
	}
	return all;
}

export interface Reference {
	source: Source;
	row: Passage;
	cell?: string;
}

export const references = /(?:'[^'\n]{1,31}'|[\p{L}\d_.-]+)!\$?[A-Z]{1,3}\$?[1-9]\d*|\b(?:page|p\.|line[s]?|L)\s*#?\d+(?:\s*[-–]\s*\d+)?|(?:#L|:)\d+\b|第\s*\d+\s*[頁页行]/giu;

/** Link a reference only if the returned evidence identifies exactly one location. */
export function locate(sources: Source[], label: string, context: string): Reference | undefined {
	const lower = context.toLowerCase().replaceAll("\\", "/");
	const mentionedName = (name: string, atEnd = false) => {
		const target = name.toLowerCase();
		const start = lower.lastIndexOf(target);
		if (start < 0 || (atEnd && !lower.endsWith(target))) return false;
		const end = start + target.length;
		return !/[\p{L}\p{N}._-]/u.test(lower[start - 1] ?? "") && !/[\p{L}\p{N}_-]/u.test(lower[end] ?? "");
	};
	const specific = sources.filter((source) => source.label && mentionedName(source.label));
	const mentioned = specific.length ? specific : sources.filter((source) => mentionedName(source.name));
	const direct = /^(:|#L)/i.test(label) ? mentioned.filter((source) => mentionedName(source.name, true)) : [];
	// Never silently substitute the only available source for an explicitly named, unread file.
	const filename = /[\p{L}\p{N}_.-]+\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|rtf|odt|ods|json)\b/giu;
	if (!direct.length && [...lower.matchAll(filename)].some(([name]) =>
		!mentioned.some((source) => source.name.toLowerCase().endsWith(name)))) return;
	const candidates = direct.length ? direct : mentioned.length ? mentioned : sources;
	if (candidates.some((source) => source.label && !specific.length &&
		candidates.some((other) => source !== other && source.name.toLowerCase() === other.name.toLowerCase()))) return;
	const cell = /^(.+)!\$?([a-z]{1,3})\$?([1-9]\d*)$/i.exec(label);
	const page = /^(?:p\.|page)|[頁页]/i.test(label);
	const number = Number(/\d+/.exec(label)?.[0]);
	const matches: Reference[] = [];
	if (label.startsWith(":") && !direct.length) return;
	for (const source of candidates) {
		if (cell) {
			const sheet = cell[1]?.replace(/^'|'$/g, "").toLowerCase();
			const address = `${cell[2]?.toUpperCase()}${cell[3]}`;
			const row = source.rows.find((item) => item.sheet?.toLowerCase() === sheet &&
				item.text.split(" | ").some((part) => part.startsWith(`${address}:`)));
			if (row) matches.push({ source, row, cell: address });
		} else if (page) {
			const row = source.rows.find((item) => item.page === number);
			if (row) matches.push({ source, row });
		} else {
			for (const row of source.rows.filter((item) => item.line === number)) matches.push({ source, row });
		}
	}
	return matches.length === 1 ? matches[0] : undefined;
}

export interface Difference {
	kind: "add" | "remove" | "same";
	left?: Passage;
	right?: Passage;
}

/** A bounded line diff. Never present a comparison of excerpts as a comparison of entire documents. */
export function comparePassages(left: Source, right: Source) {
	const cap = 500;
	const lines = (source: Source) => source.rows.filter((row) => row.text.trim() && !/^## (?:Page \d+|Sheet: )/.test(row.text));
	const a = lines(left);
	const b = lines(right);
	const n = Math.min(a.length, cap);
	const m = Math.min(b.length, cap);
	const stride = m + 1;
	const counts = new Uint16Array((n + 1) * stride);
	const at = (i: number, j: number) => counts[i * stride + j] ?? 0;
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			counts[i * stride + j] = a[i]?.text === b[j]?.text ? 1 + at(i + 1, j + 1) : Math.max(at(i, j + 1), at(i + 1, j));
		}
	}
	const changes: Difference[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && a[i]?.text === b[j]?.text) changes.push({ kind: "same", left: a[i++], right: b[j++] });
		else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1))) changes.push({ kind: "remove", left: a[i++] });
		else changes.push({ kind: "add", right: b[j++] });
	}
	return { changes, capped: a.length > n || b.length > m };
}

/** Preserve the actual destination in receipts, including when the model dropped a subfolder. */
export function destinationLabel(path: string, workspace: string): string {
	const windows = workspace.includes("\\");
	const prefix = `${workspace.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
	const normalized = path.replaceAll("\\", "/");
	const inside = windows ? normalized.toLowerCase().startsWith(prefix.toLowerCase()) : normalized.startsWith(prefix);
	if (!workspace || !inside) return path;
	const relative = normalized.slice(prefix.length);
	return windows ? relative.replaceAll("/", "\\") : relative;
}

export function savedFiles(tools: ToolItem[], workspace: string) {
	const files = new Map<string, ToolItem>();
	for (const step of tools) {
		if (step.status !== "done") continue;
		const path = toolPath(step, workspace);
		if (!path) continue;
		if (step.name === "write") files.set(path, step);
		if (step.name === "delete") files.delete(path);
	}
	return [...files].map(([path, item]) => ({ path, item }));
}

/** A named destination is a useful progress check. Never treat a source mentioned in free prose as a deliverable. */
function destinations(request: string) {
	const names = new Set<string>();
	const action = /(?:^|[.!?;\n]\s*|\b(?:and|then)\s+)(?:please\s+)?(?:also\s+)?(?:save|write|export|create|replace)\s+(?:(?:it|this|the (?:report|results?|summary|file))\s+)?(?:(?:as|to|in)\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s,;"'`]+))/giu;
	for (const match of request.matchAll(action)) {
		const name = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").replace(/[.)]+$/, "");
		if (/\.(?:txt|md|csv|tsv|json|docx|xlsx|pptx|pdf)$/i.test(name) && !name.includes("://")) names.add(name);
	}
	return [...names];
}

/** File status comes from completed tools, independently of any claim in the generated reply. */
export function reviewFiles(request: string, tools: ToolItem[], workspace: string) {
	const normalize = (name: string) => {
		const path = name.replaceAll("\\", "/").replace(/\/\.\//g, "/");
		return workspace.includes("\\") ? path.toLowerCase() : path;
	};
	const latest = new Map<string, ToolItem>();
	for (const tool of tools) {
		if (tool.name === "write" || tool.name === "delete") latest.set(normalize(toolPath(tool, workspace)), tool);
	}
	const problems: string[] = [];
	for (const [path, item] of latest) {
		if (item.status === "done" || item.status === "running") continue;
		const label = item.name === "write" ? "Save" : "Deletion";
		const declined = /user (?:chose not to|already declined)/i.test(item.note ?? "");
		const state = declined ? "declined" : item.status === "interrupted" ? "interrupted" : "could not be confirmed";
		problems.push(`${label} ${state} for ${fileName(path) || "this file"}.`);
	}
	const requested = destinations(request);
	let saved = 0;
	for (const name of requested) {
		const path = /^(?:[/\\]|[a-z]:[/\\]|~[/\\])/i.test(name) ? name : `${workspace.replace(/[/\\]+$/, "")}/${name}`;
		const result = latest.get(normalize(path));
		if (result?.name !== "write") {
			const elsewhere = savedFiles(tools, workspace).filter(({ path: actual }) => normalize(fileName(actual)) === normalize(fileName(name)));
			const otherPaths = elsewhere.map(({ path: actual }) => {
				const label = destinationLabel(actual, workspace);
				return label === fileName(actual) ? `${label} in the shared folder` : label;
			});
			problems.push(`No save recorded for ${name}.${otherPaths.length ? ` Saved as ${otherPaths.join(", ")}.` : ""}`);
		} else if (result.status === "done") saved++;
	}
	return { problems, saved, requested: requested.length };
}
