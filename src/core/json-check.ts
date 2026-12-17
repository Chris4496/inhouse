import { isDeepStrictEqual } from "node:util";

/** Diagnostic detail only. Finding a correct object inside extra prose never earns a pass. */
export interface JsonIssue {
	target: string;
	kind: "empty" | "invalid" | "wrapped" | "fields" | "type" | "value";
	extraText?: boolean;
	missing?: string[];
	extra?: string[];
	wrongType?: string[];
	wrongValue?: string[];
}

function typeOf(value: unknown) {
	return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/** Chat may surround a complete answer with a single code fence. Files must be valid JSON as written. */
export function jsonIssue(expected: Record<string, unknown>, text?: string, path?: string): JsonIssue | undefined {
	const target = path || "reply";
	if (!text?.trim()) return { target, kind: "empty" };
	const body = text.trim();
	const candidate = path ? body : body.replace(/^```(?:json)?\s*\n([\s\S]+?)\n```$/i, "$1");
	let actual: unknown;
	let wrapped = false;
	try {
		actual = JSON.parse(candidate);
	} catch {
		// Inspect one unambiguous object. Never select the most favorable of several answers.
		const start = body.indexOf("{");
		const end = body.lastIndexOf("}");
		if (start < 0 || end < start) return { target, kind: "invalid" };
		try {
			actual = JSON.parse(body.slice(start, end + 1));
			wrapped = true;
		} catch {
			return { target, kind: "invalid" };
		}
	}
	if (isDeepStrictEqual(actual, expected)) return wrapped ? { target, kind: "wrapped" } : undefined;
	if (typeOf(actual) !== "object") return { target, kind: "type", wrongType: ["(root)"] };
	const object = actual as Record<string, unknown>;
	const keys = Object.keys(expected);
	const missing = keys.filter((key) => !Object.hasOwn(object, key));
	const extra = Object.keys(object).filter((key) => !Object.hasOwn(expected, key));
	const supplied = keys.filter((key) => Object.hasOwn(object, key));
	const wrongType = supplied.filter((key) => typeOf(object[key]) !== typeOf(expected[key]));
	const wrongValue = supplied.filter((key) => !wrongType.includes(key) && !isDeepStrictEqual(object[key], expected[key]));
	const kind = missing.length || extra.length ? "fields" : wrongType.length ? "type" : "value";
	return { target, kind, extraText: wrapped, missing, extra, wrongType, wrongValue };
}

export function explainJson(issue: JsonIssue): string {
	const { target, kind, extraText, missing, extra, wrongType, wrongValue } = issue;
	if (kind === "invalid") return `${target} did not contain a single parseable JSON object`;
	if (kind === "empty") return `${target} was empty or missing`;
	if (kind === "wrapped") return `${target} had correct JSON surrounded by extra text`;
	const details = [
		extraText && "extra text", missing?.length && `missing ${missing.join(", ")}`,
		extra?.length && `unexpected ${extra.join(", ")}`, wrongType?.length && `wrong type for ${wrongType.join(", ")}`,
		wrongValue?.length && `wrong value for ${wrongValue.join(", ")}`,
	];
	return `${target} — ${details.filter(Boolean).join(" · ")}`;
}
