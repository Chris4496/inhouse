/** References are derived only from text the read tool actually returned. */
export interface Passage {
	line: number;
	text: string;
	fragment?: { part: number; continues: boolean };
	page?: number;
	sheet?: string;
	ocr?: boolean;
}

export interface ExtractedValue {
	line: number;
	page?: number;
	sheet?: string;
	key: string;
	value: string;
}

export function passages(excerpt: string): Passage[] {
	let page: number | undefined;
	let sheet: string | undefined;
	let ocr: boolean | undefined;
	const rows: Passage[] = [];
	for (const row of excerpt.split("\n")) {
		const line = /^(\d+)│(.*)$/.exec(row);
		const heading = /^Heading \(line \d+\): (.+)$/.exec(row);
		const title = heading?.[1] ?? line?.[2]?.match(/^## (.+)$/)?.[1];
		if (title) {
			const pdf = /^Page (\d+)( \(OCR\))?$/.exec(title);
			if (pdf) {
				page = Number(pdf[1]);
				ocr = Boolean(pdf[2]);
				sheet = undefined;
			} else if (title.startsWith("Sheet: ")) {
				sheet = title.slice(7);
				page = undefined;
				ocr = undefined;
			}
		}
		if (line) rows.push({ line: Number(line[1]), text: line[2] ?? "", page, sheet, ocr });
	}
	const fragment = lineFragment(excerpt);
	if (fragment && rows[0]?.line === Number(fragment[1])) {
		rows[0].fragment = { part: Number(fragment[2]), continues: fragment[3] === "continues" };
	}
	return rows;
}

function lineFragment(excerpt: string) {
	const footer = excerpt.slice(excerpt.lastIndexOf("\n") + 1);
	return /^\[(?:Showing lines|Excerpts only: Matching lines) \d+-\d+ of \d+\. Line (\d+), part (\d+) (continues|ends)\./.exec(footer);
}

/** Labels and raw values, never a model's interpretation. Bound the extra data persisted per tool call. */
export function extractedValues(rows: Passage[]): ExtractedValue[] {
	const values: ExtractedValue[] = [];
	for (const row of rows) {
		if (row.fragment || /^\s*#/.test(row.text)) continue;
		for (const cell of row.text.split(" | ")) {
			const field = /^\s*([^:=：]{1,72}?)\s*[:=：]\s*(.+)$/.exec(cell);
			const key = field?.[1]?.trim();
			const value = field?.[2]?.trim();
			if (!value || value.length > 256 || !key || (row.sheet && !/^[A-Z]{1,3}\d+$/.test(key))) continue;
			values.push({ key, value, line: row.line, page: row.page, sheet: row.sheet });
			if (values.length === 64) return values;
		}
	}
	return values;
}

export function extractionNote(excerpt: string) {
	const footer = excerpt.slice(excerpt.lastIndexOf("\n") + 1);
	const range = /Showing lines (\d+)-(\d+) of (\d+)\./.exec(footer);
	const partial = range && (range[1] !== "1" || range[2] !== range[3] || lineFragment(footer));
	if (footer.startsWith("[Excerpts only: ")) return "Excerpts only.";
	if (/… \[line truncated\]/.test(excerpt)) return "Part of a long line was omitted.";
	if (/No matching line for /.test(excerpt) && !/\d+│/.test(excerpt)) return "No matching passage was found.";
	if (partial) return `Excerpt only · lines ${range[1]}–${range[2]} of ${range[3]}.`;
	return undefined;
}
