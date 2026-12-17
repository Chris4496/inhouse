interface AppTool {
	name: string;
	access: "file" | "file-or-web" | "web" | "dialog" | "local";
	change?: "write" | "trash";
	pathResolver?: "builtin";
	listing?: true;
	extension?: string;
	description: string;
	fullDescription?: string;
}

export const TOOL_CATALOG: readonly AppTool[] = [
	{
		name: "read", access: "file-or-web", extension: "enhanced-read.ts",
		description: "Open a file, folder, PDF/Office document, or web address. Use all: true when the task needs the entire text, query to find a heading or phrase, or offset to continue. Cite the source and line numbers when needed.",
	},
	{
		name: "grep", access: "file", pathResolver: "builtin", extension: "grep.ts",
		description: "Find matching text in files in the shared folder.",
		fullDescription: "Find matching text in files. Without a path, search in the shared folder.",
	},
	{
		name: "find", access: "file", pathResolver: "builtin", listing: true,
		description: "Find files by name or pattern in the shared folder.",
		fullDescription: "Find files by name or pattern. Without a path, search in the shared folder.",
	},
	{
		name: "ls", access: "file", listing: true, extension: "list.ts",
		description: 'List a folder by name, or use sort "newest" or "oldest" for date order.',
	},
	{
		name: "write", access: "file", change: "write", pathResolver: "builtin",
		description: "Save a file in the shared folder. Text, .docx, .xlsx, .pptx and .pdf supported. Only save when requested. Replacing needs confirmation.",
		fullDescription: "Save in the shared folder unless the user names another place. Text, .docx, .xlsx, .pptx and .pdf supported. Only save when requested. Replacing needs confirmation.",
	},
	{
		name: "delete", access: "file", change: "trash",
		description: "Move a file or folder to the Trash. Use only when the user asks to delete it. Every delete needs confirmation.",
	},
	{
		name: "search", access: "web", extension: "web-search/index.ts",
		description: "Search the web for links and snippets. Use read to open a source page.",
	},
	{
		name: "calculate", access: "local", extension: "calculate.ts",
		description: "Evaluate arithmetic expressions and aggregations (sum, avg, min, max, round, abs, sqrt, count) accurately.",
	},
	{
		name: "ask", access: "dialog", extension: "ask.ts",
		description: "Ask the user when a decision is needed to continue.",
	},
];

export function toolsFor(web: boolean): AppTool[] {
	return TOOL_CATALOG.filter((tool) => web || tool.access !== "web");
}
