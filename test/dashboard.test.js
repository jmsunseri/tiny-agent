import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectDashboard, parseNotesReport, normalizeReport, renderDashboard, reuseBenchData } from "../tools/eval/dashboard.mjs";

const notesReport = `# Notes evaluation: @cf/test/model

- effort: \`low\`
- repeats: 1
- runs: 2 (1 pass, 1 fail)
- generated: 2026-12-01T00:00:00.000Z

## Failures

- clean / clean-bad: expected "clean"

### clean / clean-bad

- checks: expected "clean"

\`\`\`
raw text
\`\`\`

\`\`\`
wrong text
\`\`\`

## All results

### clean

| case | result | note |
| --- | --- | --- |
| clean-good | pass | 1.2s |
| clean-bad | fail | wrong text |

## Details

### clean / clean-good

Before:

\`\`\`
uhh milk and eggs
\`\`\`

After:

\`\`\`
milk and eggs
\`\`\`

### clean / clean-bad

Before:

\`\`\`
raw text
\`\`\`

After:

\`\`\`
wrong text
\`\`\`
`;

describe("eval dashboard", () => {
	it("parses notes reports into prompts and responses", () => {
		const report = parseNotesReport("notes.md", notesReport);
		expect(report.model).toBe("@cf/test/model");
		expect(report.effort).toBe("low");
		expect(report.entries).toHaveLength(2);
		const good = report.entries.find(entry => entry.title === "clean / clean-good");
		expect(good.result).toBe("pass");
		expect(good.promptBlocks[0].text).toBe("uhh milk and eggs");
		expect(good.responseBlocks[0].text).toBe("milk and eggs");
		const bad = report.entries.find(entry => entry.title === "clean / clean-bad");
		expect(bad.result).toBe("fail");
	});

	it("parses structured note details from a notes report", () => {
		const report = parseNotesReport("notes.md", notesReport.replace(
			"```\nmilk and eggs\n```\n\n### clean / clean-bad",
			"```\nGroceries:\nmilk\neggs\n```\n\nTitle: Groceries\n\nContent:\n\n```\n```\n\nItems:\n\n```\nmilk\neggs\n```\n\n### clean / clean-bad",
		));
		const good = report.entries.find(entry => entry.title === "clean / clean-good");
		expect(good.extraBlocks).toContainEqual({ label: "Title", text: "Groceries" });
		expect(good.extraBlocks).toContainEqual({ label: "Items", text: "milk\neggs" });
	});

	it("normalizes note scenarios with a step trace and note state", () => {
		const report = normalizeReport("e2e-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			model: "@cf/test/model",
			cases: [{
				id: "notes-append-that",
				kind: "notes",
				prompt: "add bread to that note",
				totalMs: 900,
				failures: ["items missing \"bread\""],
				notes: [{ title: "Groceries", content: "", items: ["milk", "eggs"] }],
				turns: [
					{
						prompt: "make a note to buy milk and eggs",
						reply: "Noted",
						ms: 400,
						error: null,
						calls: { clef: 1, clairic: 1, chat: 1, tools: ["save_note"] },
						trace: [{ step: "tool", name: "save_note", args: { content: "milk and eggs" } }],
					},
					{
						prompt: "add bread to that note",
						reply: "Noted",
						ms: 500,
						error: null,
						calls: { clef: 1, clairic: 1, chat: 0, tools: ["update_note"] },
						trace: [{ step: "tool", name: "update_note", args: { find: "that note", change: "add bread" } }],
					},
				],
			}],
		});
		expect(report.kind).toBe("notes");
		expect(report.entries[0].kind).toBe("notes");
		expect(report.entries[0].result).toBe("fail");
		expect(report.entries[0].extraBlocks.map(block => block.label)).toContain("Expectation failures");
		expect(report.entries[0].extraBlocks.map(block => block.label)).toContain("Notes after the run");
		expect(report.entries[0].metrics).toContainEqual({ label: "Notes", value: "1" });
		expect(report.entries[0].steps[0].label).toContain("Turn 1");
	});

	it("normalizes preflight and router reports", () => {
		const preflight = normalizeReport("preflight-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			prompts: ["q01"],
			totals: {},
			rows: [{
				prompt: "What is the capital of Australia?",
				old: { decision: { kind: "tool", tool: "websearch" }, clef: 2, input: 100, ms: 10 },
				new: { decision: { kind: "tool", tool: "websearch" }, clef: 1, input: 80, ms: 5 },
				same: true,
				skipped: false,
				comparable: true,
			}],
		});
		expect(preflight.kind).toBe("preflight");
		expect(preflight.entries[0].metrics).toContainEqual({ label: "Clef calls", value: "2 -> 1" });
		expect(preflight.entries[0].responseBlocks.map(block => block.text)).toEqual([
			"kind=tool  tool=websearch  needsSynthesis=no  usesPrior=no",
			"kind=tool  tool=websearch  needsSynthesis=no  usesPrior=no",
		]);

		const router = normalizeReport("router-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			mode: "pairs",
			rows: [{
				id: "p1",
				prompt: "Is that taller?",
				prior: "User: How tall is Kilimanjaro?",
				expect: "a comparison",
				decision: {
					kind: "chat",
					tool: "chat",
					needsSynthesis: false,
					usesPrior: true,
					probabilities: { chat: 0.7, websearch: 0.2 },
				},
			}],
		});
		expect(router.kind).toBe("router");
		expect(router.entries[0].responseBlocks[0].text).toContain("kind=chat");
		expect(router.entries[0].responseBlocks[1].text).toContain("chat=0.700");
		expect(router.entries[0].extraBlocks.map(block => block.label)).toEqual([
			"Previous conversation",
			"Expected",
		]);
	});

	it("normalizes an e2e timing report", () => {
		const report = normalizeReport("e2e-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			model: "@cf/test/model",
			cases: [{
				id: "q01",
				kind: "question",
				prompt: "What is the capital of Australia?",
				totalMs: 1234,
				turns: [{
					prompt: "What is the capital of Australia?",
					reply: "Canberra.",
					ms: 1234,
					error: null,
					calls: { clef: 1, clairic: 1, chat: 1, tools: ["websearch"] },
					trace: [{ step: "tool", name: "websearch", args: { query: "Canberra" } }],
				}],
			}],
		});
		expect(report.kind).toBe("e2e");
		expect(report.entries[0].subtitle).toContain("1234 ms");
		expect(report.entries[0].responseBlocks[0].text).toBe("Canberra.");
		expect(report.entries[0].metrics).toContainEqual({ label: "E2E time", value: "1234 ms" });
		expect(report.entries[0].steps[0].label).toContain("tool");
	});

	it("normalizes a unit-conversion report", () => {
		const report = normalizeReport("convert-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			family: "convert",
			cases: [{
				id: "c-length-miles-km",
				prompt: "5 miles to km",
				expect: "length",
				tool: "convert",
				from: "mi",
				to: "km",
				value: 5,
				result: 8.04672,
				reply: "5 mi is 8.047 km.",
				clef: 1,
				clairicCalls: 1,
				ms: 800,
				failures: [],
				extracted: {
					args: { amount: "5", from: "miles", to: "km" },
					issues: [],
				},
				traces: [],
				error: null,
			}],
		});
		expect(report.kind).toBe("convert");
		expect(report.entries[0].metrics).toContainEqual({ label: "From", value: "mi" });
		expect(report.entries[0].responseBlocks[0].text).toBe("5 mi is 8.047 km.");
		expect(report.entries[0].extraBlocks.map(block => block.label))
			.toContain("Extracted arguments");
	});

	it("normalizes a messaging report", () => {
		const report = normalizeReport("messages-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			family: "messages",
			cases: [{
				id: "msg-text-late",
				prompt: "text Sarah that I'm running late",
				expect: "one Beeper send",
				tool: "send_message",
				kind: "tool",
				extracted: {
					args: { recipient: "Sarah", text: "I'm running late", connection: "" },
					issues: [],
				},
				calls: [{
					plugin: "beeper",
					action: "send_instant_message",
					args: { contact_name: "Sarah", text: "I'm running late" },
				}],
				reply: "Sent to Sarah.",
				clef: 1,
				clairicCalls: 1,
				ms: 1000,
				failures: [],
				error: null,
				traces: [],
			}, {
				id: "msg-imessage",
				prompt: "iMessage Sarah that I'm late",
				expect: "refused before the bridge",
				tool: "send_message",
				kind: "tool",
				extracted: {
					args: { recipient: "Sarah", text: "I'm late", connection: "iMessage" },
					issues: [],
				},
				calls: [],
				reply: "Only Beeper is available right now.",
				error: "Only Beeper is available right now.",
				clef: 1,
				clairicCalls: 1,
				ms: 900,
				failures: [],
				traces: [],
			}],
		});

		expect(report.kind).toBe("messages");
		expect(report.entries).toHaveLength(2);
		expect(report.entries[0].kind).toBe("messages");
		expect(report.entries[0].result).toBe("pass");
		expect(report.entries[0].metrics).toContainEqual({ label: "Recipient", value: "Sarah" });
		expect(report.entries[0].extraBlocks.map(block => block.label)).toContain("Bridge call");
		expect(report.entries[0].extraBlocks.find(block => block.label === "Bridge call").text)
			.toContain("contact_name=Sarah");
		expect(report.entries[1].result).toBe("pass");
	});

	it("collects messages-report.json into the dashboard", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-"));
		try {
			fs.writeFileSync(path.join(dir, "messages-report.json"), JSON.stringify({
				generatedAt: "2026-12-01T00:00:00.000Z",
				family: "messages",
				cases: [{
					id: "msg-text-late",
					prompt: "text Sarah that I'm running late",
					tool: "send_message",
					kind: "tool",
					extracted: { args: { recipient: "Sarah", text: "I'm running late" }, issues: [] },
					calls: [],
					reply: "Sent to Sarah.",
					clef: 1,
					clairicCalls: 1,
					ms: 500,
					failures: [],
					traces: [],
				}],
			}));
			const data = collectDashboard(dir);
			expect(data.reports.map(report => report.kind)).toContain("messages");
			expect(data.entries.some(entry => entry.kind === "messages")).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("annotates collected tool checks with routing, extraction and expected values", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-"));
		try {
			fs.writeFileSync(path.join(dir, "messages-report.json"), JSON.stringify({
				generatedAt: "2026-12-01T00:00:00.000Z",
				family: "messages",
				cases: [{
					id: "msg-text-late",
					prompt: "text Sarah that I'm running late",
					expect: "one Beeper send",
					tool: "send_message",
					kind: "tool",
					extracted: {
						args: { recipient: "Sarah", text: "I'm running late" },
						issues: [],
					},
					calls: [{ action: "send_instant_message", args: { contact_name: "Sarah", text: "I'm running late" } }],
					reply: "Sent to Sarah.",
					clef: 1,
					clairicCalls: 1,
					ms: 500,
					failures: [],
					traces: [{
						kind: "clef",
						stage: "preflight",
						ms: 100,
						state: "Current local time: now\nLocation available: yes\n\nUser: text Sarah that I'm running late",
						answers: {
							tool: {
								choice: "send_message",
								confidence: 0.95,
								probabilities: { send_message: 0.95, chat: 0.05 },
							},
						},
						error: null,
					}, {
						kind: "clairic",
						stage: "send-message-extract",
						ms: 100,
						state: "Current local time: now\n\nUser: text Sarah that I'm running late",
						fields: ["recipient", "text"],
						answers: {
							recipient: { value: "Sarah", confidence: 0.99 },
							text: { value: "I'm running late", confidence: 0.98 },
						},
						error: null,
					}],
				}],
			}));
			const data = collectDashboard(dir);
			const entry = data.entries.find(item => item.kind === "messages");
			expect(entry.caseId).toBe("msg-text-late");
			expect(entry.expected.expectTool).toBe("send_message");
			expect(entry.routes).toHaveLength(1);
			expect(entry.routes[0].chosen).toBe("send_message");
			expect(entry.routes[0].match).toBe(true);
			expect(entry.extractions).toHaveLength(1);
			expect(entry.extractions[0].fields.map(field => field.field)).toEqual(["recipient", "text"]);
			expect(entry.stateGaps).toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("collects find-phone reports that used to be skipped", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-"));
		try {
			fs.writeFileSync(path.join(dir, "find-phone-report.json"), JSON.stringify({
				generatedAt: "2026-12-01T00:00:00.000Z",
				family: "find-phone",
				cases: [{
					id: "fp-find",
					prompt: "find my phone",
					tool: "find_phone",
					kind: "tool",
					action: "ring",
					calls: [{ kind: "action", action: "ring" }],
					reply: "Ringing your phone.",
					clef: 1,
					clairicCalls: 1,
					ms: 500,
					failures: [],
					traces: [],
				}],
			}));
			const data = collectDashboard(dir);
			expect(data.reports.map(report => report.kind)).toContain("find-phone");
			expect(data.entries.some(entry => entry.kind === "find-phone")).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps app failures in the eval set without charging them to the model", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-"));
		try {
			fs.writeFileSync(path.join(dir, "e2e-report.json"), JSON.stringify({
				generatedAt: "2026-12-01T00:00:00.000Z",
				model: "@cf/test/model",
				cases: [{
					id: "p2",
					kind: "pair",
					prompt: "How much smaller is Osaka?",
					totalMs: 900,
					failures: [],
					turns: [{
						prompt: "What is the population of Tokyo?",
						reply: "About 14 million.",
						ms: 400,
						calls: { clef: 1, clairic: 1, chat: 1, tools: ["websearch"] },
						trace: [],
					}, {
						prompt: "How much smaller is Osaka?",
						reply: "Osaka is 9.8x smaller.",
						ms: 500,
						calls: { clef: 1, clairic: 1, chat: 1, tools: ["websearch"] },
						trace: [],
					}],
				}, {
					id: "q04",
					kind: "question",
					prompt: "What is the official website for the Moddable SDK?",
					totalMs: 400,
					failures: [],
					turns: [{
						prompt: "What is the official website for the Moddable SDK?",
						reply: "I could not find the URL.",
						ms: 400,
						calls: { clef: 1, clairic: 1, chat: 1, tools: ["websearch"] },
						trace: [],
					}],
				}],
			}));
			const data = collectDashboard(dir);
			const pair = data.entries.find(entry => entry.caseId === "p2");
			expect(pair.result).toBe("pass");
			expect(pair.status).toBe("fail");
			expect(pair.appFailures).toHaveLength(1);
			expect(pair.appFailures[0].turn).toBe(2);
			expect(pair.appFailures[0].reason).toContain("9.8x Bigger");
			expect(pair.causes).toEqual(["app", "extraction"]);
			const question = data.entries.find(entry => entry.caseId === "q04");
			expect(question.status).toBe("fail");
			expect(question.causes).toEqual(["app"]);
			expect(question.appFailures[0].turn).toBeNull();
			expect(question.appFailures[0].reason).toContain("drops result URLs");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reuses published bench data when out/ has no catalog or scores", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-"));
		try {
			const previous = path.join(dir, "previous.html");
			fs.writeFileSync(previous, renderDashboard({
				generatedAt: "2026-12-01T00:00:00.000Z",
				reports: [],
				entries: [],
				catalog: { rows: [{ id: "@cf/test/model" }] },
				scores: [{ model: "@cf/test/model", index: 91 }],
			}));
			const data = reuseBenchData({ reports: [], entries: [], catalog: null, scores: [] }, previous);
			expect(data.catalog.rows[0].id).toBe("@cf/test/model");
			expect(data.scores).toHaveLength(1);
			expect(data.scores[0].index).toBe(91);

			const fresh = reuseBenchData({
				reports: [],
				entries: [],
				catalog: { rows: [{ id: "@cf/new/model" }] },
				scores: [{ model: "@cf/new/model", index: 88 }],
			}, previous);
			expect(fresh.catalog.rows[0].id).toBe("@cf/new/model");
			expect(fresh.scores[0].index).toBe(88);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("normalizes a context report and marks the trace verdicts", () => {
		const item = {
			id: "ctx-clean",
			prompt: "Search the web for a price.",
			expect: "no leak",
			expectContext: false,
			turn: { error: null, text: "It costs $5." },
			records: [{
				case: { prior: [["user", "old"], ["assistant", "old answer"]] },
				kind: "clef",
				stage: "preflight",
				chars: 100,
				sentinel: 1,
				preview: "old",
			}, {
				kind: "clairic",
				stage: "extract",
				chars: 50,
				sentinel: 0,
				preview: "current",
			}],
		};
		const report = normalizeReport("context-report.json", {
			generatedAt: "2026-12-01T00:00:00.000Z",
			cases: [item],
			checks: { controller: { ok: true }, history: { ok: true } },
			failures: [],
		});
		expect(report.kind).toBe("context");
		expect(report.entries[0].result).toBe("pass");
		expect(report.entries[0].trace.map(row => row.verdict)).toEqual(["ALLOW", "PASS"]);
		expect(report.entries[0].extraBlocks[0].text).toContain("User: old");
	});
});
