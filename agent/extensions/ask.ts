/**
 * `ask` for the desktop app. Same contract as pi-slm's ask tool, but it uses the
 * RPC dialog protocol so the question appears in the app window.
 */

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OTHER_OPTION = "Something else…";

const AskParameters = Type.Object(
	{
		question: Type.String({
			description: "The specific decision the user should make",
			minLength: 1,
			maxLength: 500,
		}),
		options: Type.Array(Type.String({ description: "A concise option", minLength: 1, maxLength: 160 }), {
			description: "The distinct choices available to the user",
			minItems: 2,
			maxItems: 6,
			uniqueItems: true,
		}),
	},
	{ additionalProperties: false },
);

const askTool = defineTool({
	name: "ask",
	label: "Ask",
	description:
		"Ask the user to choose from explicit options or type their own answer. Use only when a decision from the user is needed to proceed.",
	parameters: AskParameters,
	executionMode: "sequential",

	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		signal?.throwIfAborted();
		const question = params.question.trim();
		const options = [...new Set(params.options.map((option) => option.trim()).filter(Boolean))];
		if (!question || options.length < 2) {
			throw new Error("Provide a question and at least two distinct options.");
		}
		const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
		if (!ctx.hasUI) return text("The user cannot be asked right now. Proceed with your best judgement.");

		const selected = await ctx.ui.select(question, [...options, OTHER_OPTION], { signal });
		signal?.throwIfAborted();
		if (!selected) return text(`The user dismissed the question without answering: ${question}`);
		if (selected !== OTHER_OPTION) return text(`The user chose "${selected}" for: ${question}`);

		const typed = (await ctx.ui.input(question, "Type your answer", { signal }))?.trim();
		signal?.throwIfAborted();
		if (!typed) return text(`The user dismissed the question without answering: ${question}`);
		return text(`The user answered "${typed}" for: ${question}`);
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(askTool);
}
