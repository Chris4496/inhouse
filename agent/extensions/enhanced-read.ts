/**
 * pi-slm's enhanced read (documents, URLs, directories), pointed at the
 * markitdown that ships inside the app instead of a venv built at runtime.
 */

import { createEnhancedReadExtension } from "../node_modules/@earendil-works/pi-coding-agent/examples/extensions/enhanced-read.ts";

export default createEnhancedReadExtension({
	markitdownBin: process.env.PIDESK_MARKITDOWN || undefined,
});
