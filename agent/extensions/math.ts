/**
 * Safe recursive-descent arithmetic and aggregation evaluator.
 * Used by the `calculate` tool so small models do not miscalculate sums or arithmetic.
 */

type Token =
	| { kind: "num"; value: number }
	| { kind: "ident"; value: string }
	| { kind: "op"; value: "+" | "-" | "*" | "/" | "%" | "^" | "(" | ")" | "," };

export const MAX_EXPRESSION_LENGTH = 4096;

function tokenize(source: string): Token[] {
	if (source.length > MAX_EXPRESSION_LENGTH) throw new Error("Expression is too long.");
	const tokens: Token[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source[i] ?? "";
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
			const start = i;
			let sawDot = false;
			while (i < source.length) {
				const c = source[i] ?? "";
				if (c === ".") {
					if (sawDot) break;
					sawDot = true;
					i++;
				} else if (/[0-9_]/.test(c)) {
					i++;
				} else {
					break;
				}
			}
			// Optional scientific notation: 1.5e-3
			if ((source[i] === "e" || source[i] === "E") && /[0-9+-]/.test(source[i + 1] ?? "")) {
				i++;
				if (source[i] === "+" || source[i] === "-") i++;
				while (i < source.length && /[0-9]/.test(source[i] ?? "")) i++;
			}
			const raw = source.slice(start, i).replaceAll("_", "");
			const num = Number(raw);
			if (!Number.isFinite(num)) throw new Error(`Invalid number "${raw}".`);
			tokens.push({ kind: "num", value: num });
			continue;
		}
		if (/[A-Za-z]/.test(ch)) {
			const start = i;
			while (i < source.length && /[A-Za-z0-9_]/.test(source[i] ?? "")) i++;
			tokens.push({ kind: "ident", value: source.slice(start, i).toLowerCase() });
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^" || ch === "(" || ch === ")" || ch === ",") {
			tokens.push({ kind: "op", value: ch });
			i++;
			continue;
		}
		throw new Error(`Unexpected character "${ch}".`);
	}
	return tokens;
}

function callFunction(name: string, args: number[]): number {
	if (args.length === 0) throw new Error(`Function "${name}" requires at least one argument.`);
	switch (name) {
		case "sum":
			return args.reduce((total, value) => total + value, 0);
		case "avg":
		case "mean":
			return args.reduce((total, value) => total + value, 0) / args.length;
		case "min":
			return Math.min(...args);
		case "max":
			return Math.max(...args);
		case "count":
			return args.length;
		case "abs":
			if (args.length !== 1) throw new Error("abs() takes 1 argument.");
			return Math.abs(args[0] ?? 0);
		case "sqrt":
			if (args.length !== 1) throw new Error("sqrt() takes 1 argument.");
			return Math.sqrt(args[0] ?? 0);
		case "floor":
			if (args.length !== 1) throw new Error("floor() takes 1 argument.");
			return Math.floor(args[0] ?? 0);
		case "ceil":
			if (args.length !== 1) throw new Error("ceil() takes 1 argument.");
			return Math.ceil(args[0] ?? 0);
		case "round": {
			if (args.length > 2) throw new Error("round() takes 1 or 2 arguments.");
			const value = args[0] ?? 0;
			const digits = args[1] ?? 0;
			if (!Number.isInteger(digits) || digits < 0 || digits > 12) throw new Error("round() precision must be an integer between 0 and 12.");
			const factor = 10 ** digits;
			return Math.round((value + Number.EPSILON) * factor) / factor;
		}
		default:
			throw new Error(`Unknown function "${name}".`);
	}
}

export function evaluateExpression(expression: string): number {
	const tokens = tokenize(expression);
	if (tokens.length === 0) throw new Error("Expression is empty.");
	let index = 0;

	const peek = (): Token | undefined => tokens[index];
	const consume = (): Token | undefined => tokens[index++];

	function parseAddSub(): number {
		let left = parseMulDiv();
		while (true) {
			const token = peek();
			if (token?.kind === "op" && (token.value === "+" || token.value === "-")) {
				consume();
				const right = parseMulDiv();
				left = token.value === "+" ? left + right : left - right;
			} else {
				return left;
			}
		}
	}

	function parseMulDiv(): number {
		let left = parsePower();
		while (true) {
			const token = peek();
			if (token?.kind === "op" && (token.value === "*" || token.value === "/" || token.value === "%")) {
				consume();
				const right = parsePower();
				if ((token.value === "/" || token.value === "%") && right === 0) throw new Error("Division by zero.");
				left = token.value === "*" ? left * right : token.value === "/" ? left / right : left % right;
			} else {
				return left;
			}
		}
	}

	function parsePower(): number {
		const base = parseUnary();
		const token = peek();
		if (token?.kind === "op" && token.value === "^") {
			consume();
			return base ** parsePower();
		}
		return base;
	}

	function parseUnary(): number {
		const token = peek();
		if (token?.kind === "op" && (token.value === "+" || token.value === "-")) {
			consume();
			const value = parseUnary();
			return token.value === "-" ? -value : value;
		}
		return parsePrimary();
	}

	function parsePrimary(): number {
		const token = consume();
		if (!token) throw new Error("Unexpected end of expression.");
		if (token.kind === "num") return token.value;
		if (token.kind === "ident") {
			const next = peek();
			if (next?.kind === "op" && next.value === "(") {
				consume();
				const args: number[] = [];
				if (!(peek()?.kind === "op" && peek()?.value === ")")) {
					while (true) {
						args.push(parseAddSub());
						if (peek()?.kind === "op" && peek()?.value === ",") {
							consume();
							continue;
						}
						break;
					}
				}
				const closing = consume();
				if (closing?.kind !== "op" || closing.value !== ")") throw new Error(`Expected ")" after arguments to ${token.value}().`);
				return callFunction(token.value, args);
			}
			if (token.value === "pi") return Math.PI;
			if (token.value === "e") return Math.E;
			throw new Error(`Unknown identifier "${token.value}".`);
		}
		if (token.kind === "op" && token.value === "(") {
			const value = parseAddSub();
			const closing = consume();
			if (closing?.kind !== "op" || closing.value !== ")") throw new Error('Expected ")".');
			return value;
		}
		throw new Error(`Unexpected token "${token.value}".`);
	}

	const result = parseAddSub();
	if (index < tokens.length) throw new Error("Unexpected trailing tokens in expression.");
	if (!Number.isFinite(result)) throw new Error("Calculation did not produce a finite number.");
	return result;
}

/** Formats floating-point results cleanly without 0.30000000000000004 noise. */
export function formatResult(value: number): string {
	if (Object.is(value, -0)) return "0";
	if (Number.isInteger(value)) return String(value);
	return String(Number(value.toPrecision(12)));
}
