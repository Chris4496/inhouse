import { describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-responses.ts";
import { getModel } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

describe("OpenAI Responses reasoning effort compatibility", () => {
	it.each([undefined, "high"] as const)("omits unsupported effort with reasoning %s", async (reasoningEffort) => {
		const model = getModel("opencode", "grok-build-0.1");
		let payload: Record<string, unknown> | undefined;
		await stream(
			model,
			{ messages: [] },
			{
				apiKey: "test",
				reasoningEffort,
				onPayload(params) {
					payload = params as Record<string, unknown>;
					throw new Error("captured");
				},
			},
		).result();
		expect(payload).toBeDefined();
		expect(payload?.reasoning ?? {}).not.toHaveProperty("effort");
		if (reasoningEffort) {
			expect(payload?.reasoning).toEqual({ summary: "auto" });
			expect(payload?.include).toEqual(["reasoning.encrypted_content"]);
		}
	});

	it("sends effort by default and respects an explicit false override", async () => {
		for (const supportsReasoningEffort of [undefined, true, false]) {
			const model: Model<"openai-responses"> = {
				...getModel("openai", "gpt-5-mini"),
				compat: { supportsReasoningEffort },
			};
			let payload: Record<string, unknown> | undefined;
			await stream(
				model,
				{ messages: [] },
				{
					apiKey: "test",
					reasoningEffort: "high",
					reasoningSummary: "concise",
					onPayload(params) {
						payload = params as Record<string, unknown>;
						throw new Error("captured");
					},
				},
			).result();
			expect(payload?.reasoning).toEqual(
				supportsReasoningEffort === false ? { summary: "concise" } : { effort: "high", summary: "concise" },
			);
		}
	});
});
