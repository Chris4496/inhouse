import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { type Check, fixturePath } from "./evaluation.ts";

export type Artifacts = Record<string, { properties?: Record<string, unknown>; error?: string }>;

/** Run after timing the agent. The independently opened documents are the source of truth for grading. */
export function inspectDocuments(workspace: string, checks: Check[], python: string): Artifacts {
	const requested = new Map<string, Set<string>>();
	for (const check of checks) {
		if (!("document" in check)) continue;
		fixturePath(workspace, check.document);
		const fields = requested.get(check.document) ?? new Set();
		fields.add(check.field);
		requested.set(check.document, fields);
	}
	if (!requested.size) return {};
	const input = JSON.stringify(Object.fromEntries([...requested].map(([name, fields]) => [name, [...fields]])));
	return JSON.parse(execFileSync(python, ["-I", "-B", "-X", "utf8", resolve("bench", "exports", "probe.py")], {
		input, cwd: workspace, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
	}));
}
