export const TOOL_COLLECTIONS = ["general", "documents", "research", "files"] as const;
export type ToolCollection = (typeof TOOL_COLLECTIONS)[number];

interface AppTool {
	name: string;
	collections: Exclude<ToolCollection, "general">[];
	access: "file" | "file-or-web" | "web" | "dialog";
	change?: "write" | "trash";
	pathResolver?: "builtin";
	listing?: true;
	extension?: string;
	description: string;
	fullDescription?: string;
}

export const TOOL_CATALOG: readonly AppTool[] = [
	{
		name: "read", collections: ["documents", "research", "files"], access: "file-or-web", extension: "enhanced-read.ts",
		description: "Open a file, folder, PDF/Office document, or web address. Use all: true when the task needs the entire text, query to find a heading or phrase, or offset to continue. Cite the source and line numbers when needed.",
	},
	{
		name: "grep", collections: ["files"], access: "file", pathResolver: "builtin", extension: "grep.ts",
		description: "Find matching text in files in the shared folder.",
		fullDescription: "Find matching text in files. Without a path, search in the shared folder.",
	},
	{
		name: "find", collections: ["documents", "files"], access: "file", pathResolver: "builtin", listing: true,
		description: "Find files by name or pattern in the shared folder.",
		fullDescription: "Find files by name or pattern. Without a path, search in the shared folder.",
	},
	{
		name: "ls", collections: ["files"], access: "file", listing: true, extension: "list.ts",
		description: 'List a folder by name, or use sort "newest" or "oldest" for date order.',
	},
	{
		name: "write", collections: ["documents", "files"], access: "file", change: "write", pathResolver: "builtin",
		description: "Save a file in the shared folder. Use only when the user asks for a file. Replacing a file needs confirmation.",
		fullDescription: "Save in the shared folder unless the user names another place. Use only when the user asks for a file. Replacing a file needs confirmation.",
	},
	{
		name: "delete", collections: ["files"], access: "file", change: "trash", extension: "delete.ts",
		description: "Move a file or folder to the Trash. Use only when the user asks to delete it. Every delete needs confirmation.",
	},
	{
		name: "search", collections: ["research"], access: "web", extension: "web-search/index.ts",
		description: "Search the web for links and snippets. Use read to open a source page.",
	},
	{
		name: "ask", collections: ["documents", "research", "files"], access: "dialog", extension: "ask.ts",
		description: "Ask the user when a decision is needed to continue.",
	},
];

export function isToolCollection(value: unknown): value is ToolCollection {
	return TOOL_COLLECTIONS.some((name) => name === value);
}

export function toolsFor(collection: ToolCollection, web: boolean): AppTool[] {
	return TOOL_CATALOG.filter((tool) => (collection === "general" || tool.collections.includes(collection)) && (web || tool.access !== "web"));
}
