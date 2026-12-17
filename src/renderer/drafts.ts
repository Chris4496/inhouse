/** Unsent work stays in memory and belongs to one chat, including while its agent is idle. */
export interface Draft {
	text: string;
	files: string[];
}

export const blank: Draft = { text: "", files: [] };

type Drafts = Record<string, Draft>;
export type DraftAction =
	| { type: "text"; key: string; text: string }
	| { type: "add"; key: string; paths: string[] }
	| { type: "remove"; key: string; path: string }
	| { type: "clear"; key: string }
	| { type: "replace" | "restore"; key: string; draft: Draft }
	| { type: "move"; key: string; to: string };

export function draftsReducer(state: Drafts, action: DraftAction): Drafts {
	const { key } = action;
	const draft = state[key] ?? blank;
	switch (action.type) {
		case "text":
			return { ...state, [key]: { ...draft, text: action.text } };
		case "add":
			return { ...state, [key]: { ...draft, files: [...new Set([...draft.files, ...action.paths.filter(Boolean)])] } };
		case "remove":
			return { ...state, [key]: { ...draft, files: draft.files.filter((path) => path !== action.path) } };
		case "clear":
		case "move": {
			if (!state[key]) return state;
			const next = { ...state };
			delete next[key];
			if (action.type === "move" && !next[action.to]) next[action.to] = draft;
			return next;
		}
		case "restore":
			// A delayed failure must never overwrite the next message being composed.
			if (draft.text || draft.files.length) return state;
			return { ...state, [key]: action.draft };
		case "replace":
			return { ...state, [key]: action.draft };
	}
}
