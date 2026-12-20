/**
 * File types "Open" hands to their app. Anything else is shown in Finder
 * instead: some files run commands when opened (.terminal, .command,
 * .webloc and the like), and the assistant can save files of any type.
 */
export const OPENABLE: ReadonlySet<string> = new Set(
	[
		"txt", "md", "markdown", "rtf", "csv", "tsv", "json", "log",
		"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "pages", "numbers", "key",
		"png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp",
	].map((extension) => `.${extension}`),
);
