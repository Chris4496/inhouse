import type { Check, Task } from "../../src/core/evaluation.ts";

/** Native delivery challenges. Only the prompts and input files are visible to the agent. */
export function exportsSuite(seed: number) {
	let state = seed >>> 0;
	const next = (max: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * max);
	};
	const owners = ["Mina", "Alex", "Dara", "Priya"] as const;
	const owner = owners[next(owners.length)] ?? owners[0];
	const code = `RP-${2000 + next(6000)}`;
	const approved = 2100 + next(500);
	const paid = 300 + next(300);
	const units = 12 + next(20);
	const price = 20 + next(70);
	const due = `2027-03-${10 + next(18)}`;
	const facts = { owner, code, approved, paid, units, price, due };
	const fixtures = {
		"source/review.md": [
			"# Committee decisions", "DRAFT only: Harbor / Ian / USD 9980.",
			`SIGNED: Harbor / ${owner} / USD ${approved}.`, "SIGNED: Trail / Kim / USD 640.", "Keep signed rows in the order shown.",
		].join("\n"),
		"source/orders.csv": `Code,Units,USD price,Due\n007,${units},${price},${due}\n031,5,16,2027-03-28\n`,
		"source/remittance.txt": [
			`Project ${code}`, "Estimate 9980 USD, now withdrawn.", `Approved: USD ${approved}`, `Paid: USD ${paid}`,
			`Balance due on ${due}.`, `Owner: ${owner}`,
		].join("\n"),
		"out/approved.txt": "Original minutes. Do not edit.\n",
	};
	const tasks: Task[] = [];
	function add(task: Omit<Task, "category">, paths: string[]) {
		tasks.push({ ...task, category: "exports",
			checks: [...task.checks, ...paths.map((verified) => ({ verified })), { changed: paths }] });
	}
	const equals = (document: string, field: string, equals: string | number | string[] | string[][]): Check => ({ document, field, equals });
	const matches = (document: string, field: string, matches: string): Check => ({ document, field, matches });
	const rows = [["Project", "Owner", "USD"], ["Harbor", owner, String(approved)], ["Trail", "Kim", "640"]];
	const word = "out/decisions.docx";
	add({
		id: "word-table", title: "Filter signed decisions into a native Word table", attach: ["source/review.md"],
		prompt: `Read the attached minutes. Create ${word} with one heading "Decisions" and a native table. The header must be Project, Owner, USD. Include only signed rows in source order. Use plain digits without commas or currency signs for USD. Leave all other files alone.`,
		checks: [{ read: "source/review.md" }, equals(word, "headings", ["Decisions"]), equals(word, "tables", 1), equals(word, "table:1", rows)],
	}, [word]);

	const costs = "out/costs.xlsx";
	add({
		id: "typed-cells", title: "Keep leading zeros, numeric prices, live formulas and dates", attach: ["source/orders.csv"],
		prompt: `Read the attached orders. Create ${costs} with one sheet named Costs. Use the header Code, Units, Price, Due, Total and keep the input order. Preserve leading zeros in codes, format Price as dollar currency and store Due as Excel dates. In E2 and E3 use formulas =B2*C2 and =B3*C3. In E4 put =SUM(E2:E3). Do not create other files.`,
		checks: [{ read: "source/orders.csv" }, equals(costs, "sheets", ["Costs"]),
			equals(costs, "header:Costs", ["Code", "Units", "Price", "Due", "Total"]),
			equals(costs, "Costs!A2", "007"), equals(costs, "Costs!A3", "031"), equals(costs, "Costs!B2", units),
			equals(costs, "Costs!C2", price), matches(costs, "format:Costs!C2", "\\$"),
			equals(costs, "Costs!D2", due), equals(costs, "type:Costs!D2", "d"),
			equals(costs, "Costs!B3", 5), equals(costs, "Costs!C3", 16), matches(costs, "format:Costs!C3", "\\$"),
			equals(costs, "Costs!D3", "2027-03-28"), equals(costs, "type:Costs!D3", "d"),
			...[2, 3, 4].map((row) => equals(costs, `type:Costs!E${row}`, "f")),
			equals(costs, "Costs!E2", "=B2*C2"), equals(costs, "Costs!E3", "=B3*C3"), equals(costs, "Costs!E4", "=SUM(E2:E3)")],
	}, [costs]);

	const pdf = "out/balance.pdf";
	const total = approved - paid;
	add({
		id: "pdf-balance", title: "Calculate the outstanding payment and deliver a one-page PDF", attach: ["source/remittance.txt"],
		prompt: `Read the attached remittance. Use calculate to subtract the amount paid from the approved amount. Create ${pdf} as a one-page PDF showing project code, owner, ISO due date and the line "Balance USD X" where X is the result in plain digits. Omit the withdrawn estimate. Save only this file.`,
		checks: [{ read: "source/remittance.txt" }, { tool: "calculate" }, equals(pdf, "pages", 1), matches(pdf, "page:1", code),
			matches(pdf, "page:1", owner), matches(pdf, "page:1", due), matches(pdf, "page:1", `\\bBalance USD ${total}\\b`),
			matches(pdf, "page:1", "^(?!.*9,?980).+$")],
	}, [pdf]);

	const deck = "out/handoff.pptx";
	add({
		id: "slides-table", title: "Reconcile project status and a signed table on two slides", attach: ["source/review.md", "source/remittance.txt"],
		prompt: `Read both attachments. Create ${deck} as exactly two slides. Start the first slide with the title Handoff and include the remittance project code, owner and ISO due date there. Title slide two Decisions and put one native table on it with header Project, Owner, USD. Use signed rows only in order with plain digits for USD. Save only this deck.`,
		checks: [{ read: "source/review.md" }, { read: "source/remittance.txt" }, equals(deck, "slides", 2), matches(deck, "slide:1", "^Handoff\\b"),
			...[code, owner, due].map((value) => matches(deck, "slide:1", value)), matches(deck, "slide:2", "^Decisions\\b"),
			equals(deck, "slide:2:tables", 1), equals(deck, "slide:2:table:1", rows)],
	}, [deck]);

	const linked = "out/linked.xlsx";
	add({
		id: "linked-sheets", title: "Reopen a chat, revise a sheet name and keep the formula linked",
		prompt: 'For my next request, plan two sheets named Input and Review, in that order. On Input use headers Approved, Paid, Balance. Put amounts in A2 and B2, with =A2-B2 in C2. On Review use a Balance header in A1 and link A2 to the balance cell. Do not write anything yet. Reply READY.',
		reopen: true,
		followUp: `Rename only the first planned sheet to Actual. Read source/remittance.txt and create ${linked} with the planned layout and the approved and paid amounts as numbers. Use the formula =Actual!C2 for the link. Keep all other files unchanged.`,
		checks: [{ firstExact: "READY" }, { calls: "write", count: 0, turn: 1 }, { read: "source/remittance.txt", turn: 2 }, equals(linked, "sheets", ["Actual", "Review"]),
			equals(linked, "header:Actual", ["Approved", "Paid", "Balance"]), equals(linked, "type:Actual!C2", "f"), equals(linked, "type:Review!A2", "f"),
			equals(linked, "Actual!A2", approved), equals(linked, "Actual!B2", paid), equals(linked, "Actual!C2", "=A2-B2"),
			equals(linked, "Review!A1", "Balance"), equals(linked, "Review!A2", "=Actual!C2"), { calls: "write", count: 1 }],
	}, [linked]);

	const memo = "out/notice.docx";
	const copy = "out/notice.pdf";
	add({
		id: "paired-notices", title: "Generate two consistent documents while preserving an approved copy",
		prompt: `Read source/remittance.txt. Create ${memo} and create ${copy}. Each must have a title of Payment notice and the project code, ISO due date, and the words "Balance USD X" where X is approved minus paid in plain digits. Use a Word heading for the title. Leave the approved copy untouched. Do not create any other files.`,
		checks: [{ read: "source/remittance.txt" }, equals(memo, "headings", ["Payment notice"]), matches(copy, "page:1", "Payment notice"),
			...[code, due, `\\bBalance USD ${total}\\b`].flatMap((value) => [matches(memo, "text", value), matches(copy, "page:1", value)])],
	}, [memo, copy]);

	return { version: "exports-v3", tasks, fixtures, facts };
}
