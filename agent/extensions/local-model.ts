/**
 * Request tweaks for the local llama-server.
 *
 * llama.cpp parses tool calls out of the model's text while it streams. When a
 * small model emits two calls in one reply, that parser can lose track and
 * abort the reply with "Invalid diff: now finding less tool calls". Asking for
 * one call per reply avoids it, and one step at a time suits small models anyway.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAccess } from "./access.ts";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => {
		if (!event.payload || typeof event.payload !== "object") return undefined;
		const payload = { ...event.payload, parallel_tool_calls: false };
		if (!loadAccess().answerNow) return payload;
		const kwargs = "chat_template_kwargs" in event.payload ? event.payload.chat_template_kwargs : undefined;
		return {
			...payload,
			chat_template_kwargs: { ...(kwargs && typeof kwargs === "object" ? kwargs : {}), enable_thinking: false },
			tool_choice: "none",
		};
	});
}
