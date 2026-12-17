import { readFileSync } from "node:fs";

export interface Access {
	roots: string[];
	files: string[];
	web: boolean;
	full: boolean;
	answerNow: boolean;
	requestId?: number;
}

export function loadAccess(): Access {
	const file = process.env.INHOUSE_ACCESS_FILE;
	try {
		if (file) {
			const data = JSON.parse(readFileSync(file, "utf8")) as Partial<Access>;
			return {
				roots: Array.isArray(data.roots) ? data.roots : [],
				files: Array.isArray(data.files) ? data.files : [],
				web: data.web === true,
				full: data.full === true,
				answerNow: data.answerNow === true,
				requestId: typeof data.requestId === "number" ? data.requestId : undefined,
			};
		}
	} catch {
		// The access file can disappear when its chat closes.
	}
	return { roots: [], files: [], web: false, full: false, answerNow: false };
}
