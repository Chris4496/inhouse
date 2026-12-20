/** Only recorded HTTP(S) tool results can supply web links. Rendering them never fetches a page. */
export function webAddress(value: unknown): URL | undefined {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return;
	const url = URL.parse(value);
	if (url && !url.username && !url.password) return url;
}

export interface SearchHit {
	url: string;
	host: string;
	title: string;
}

export function searchHits(raw: unknown): SearchHit[] | undefined {
	if (!Array.isArray(raw)) return;
	const hits = new Map<string, SearchHit>();
	for (const hit of raw.slice(0, 5)) {
		const url = webAddress(hit?.url);
		if (!url || hits.has(url.href)) continue;
		const title = typeof hit.title === "string" ? hit.title.trim().slice(0, 180) : "";
		hits.set(url.href, { url: url.href, host: url.host, title: title || url.host });
	}
	return [...hits.values()];
}

/** The read tool puts the final address after redirects in a header before the numbered text. */
export function pageAddress(request: unknown, excerpt: string): string | undefined {
	const url = webAddress(request);
	if (!url) return;
	const header = /^(?:\[Extraction note:[^\n]*\]\s*)?Source: (https?:\/\/\S+)\r?\n/i.exec(excerpt)?.[1];
	// The header can be truncated to 500 bytes. Retain the requested URL in that case.
	if (header && new TextEncoder().encode(header).length < 500) return webAddress(header)?.href ?? url.href;
	return url.href;
}
