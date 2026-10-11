/**
 * Request tweaks for the local llama-server.
 *
 * llama.cpp parses tool calls out of the model's text while it streams. When a
 * small model emits two calls in one reply, that parser can lose track and
 * abort the reply with "Invalid diff: now finding less tool calls". Asking for
 * one call per reply avoids it, and one step at a time suits small models anyway.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => {
		if (!event.payload || typeof event.payload !== "object") return undefined;
		return { ...event.payload, parallel_tool_calls: false };
	});
}
