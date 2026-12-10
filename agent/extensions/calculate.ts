/**
 * Deterministic arithmetic and aggregation tool for small models.
 */

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { evaluateExpression, formatResult, MAX_EXPRESSION_LENGTH } from "./math.ts";

const CalculateParameters = Type.Object(
	{
		expression: Type.String({
			description: "Arithmetic expression, e.g. 'sum(1284.50, 9730, 412.75)' or '(41200 + 38900 + 45050) / 3'",
			minLength: 1,
			maxLength: MAX_EXPRESSION_LENGTH,
		}),
	},
	{ additionalProperties: false },
);

const calculateTool = defineTool({
	name: "calculate",
	label: "Calculate",
	description:
		"Evaluate an arithmetic expression accurately. Supports +, -, *, /, %, ^, parentheses, and functions: sum, avg, min, max, count, round(x, digits), abs, sqrt, floor, ceil.",
	promptSnippet: "Evaluate arithmetic expressions accurately",
	parameters: CalculateParameters,
	executionMode: "sequential",

	async execute(_toolCallId, params, signal) {
		signal?.throwIfAborted();
		const value = evaluateExpression(params.expression);
		return {
			content: [{ type: "text" as const, text: formatResult(value) }],
			details: { value },
		};
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(calculateTool);
}
