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
		const payload: Record<string, unknown> = { ...event.payload, parallel_tool_calls: false };
		// The desktop agent receives a clean environment. Only the benchmark runner
		// sets these overrides, to compare one inference change at a time.
		const env = process.env;
		if (env.INHOUSE_BENCH_THINKING === "off" || env.INHOUSE_BENCH_THINKING === "on") {
			const kwargs = payload.chat_template_kwargs;
			payload.chat_template_kwargs = {
				...(kwargs && typeof kwargs === "object" ? kwargs : {}),
				enable_thinking: env.INHOUSE_BENCH_THINKING === "on",
			};
		}
		if (env.INHOUSE_BENCH_TEMPERATURE !== undefined) payload.temperature = Number(env.INHOUSE_BENCH_TEMPERATURE);
		if (env.INHOUSE_BENCH_SEED !== undefined) payload.seed = Number(env.INHOUSE_BENCH_SEED);
		if (env.INHOUSE_BENCH_MAX_OUTPUT) {
			const key = "max_completion_tokens" in payload ? "max_completion_tokens" : "max_tokens";
			payload[key] = Math.min(Number(payload[key]) || Infinity, Number(env.INHOUSE_BENCH_MAX_OUTPUT));
		}
		if (!loadAccess().answerNow) return payload;
		const kwargs = "chat_template_kwargs" in event.payload ? event.payload.chat_template_kwargs : undefined;
		return {
			...payload,
			chat_template_kwargs: { ...(kwargs && typeof kwargs === "object" ? kwargs : {}), enable_thinking: false },
			tool_choice: "none",
		};
	});
}
