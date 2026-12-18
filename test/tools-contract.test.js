import { describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const tools = require("../src/pkjs/agent/tools/index.js");

// The registry is the one manual edit a new tool needs. These tests keep that
// registration safe: a bad object fails here instead of at the router or in a
// half-working tool call on the watch.
describe("tool contract", () => {
	const all = tools.all;

	it("declares the time tool's routing exceptions as tool flags", () => {
		// The engine reads these instead of hard-coding the tool name.
		const time = tools.find("time");
		expect(time.ignoresResolvedPlace).toBe(true);
		expect(time.chatWhenPrior).toBe(true);
	});

	it("registers uniquely named tools", () => {
		const names = all.map(tool => tool.name);
		expect(names.length).toBeGreaterThan(0);
		for (const name of names) {
			expect(name).toMatch(/^[a-z0-9_]+$/);
		}
		expect(new Set(names).size).toBe(names.length);
	});

	it("gives every tool routing, extraction and execution metadata", () => {
		for (const tool of all) {
			expect(tool.description, tool.name).toBeTruthy();
			expect(tool.criteria, tool.name).toBeTruthy();
			expect(typeof tool.run, tool.name).toBe("function");
			expect(Array.isArray(tool.required), tool.name).toBe(true);
			expect(Array.isArray(tool.requiresKeys), tool.name).toBe(true);
			expect(tool.fields === null || typeof tool.fields === "object", tool.name).toBe(true);
		}
	});

	it("never requires a field the tool does not declare", () => {
		for (const tool of all) {
			const fields = tool.fields || {};
			for (const field of tool.required) {
				expect(fields[field], `${tool.name}.${field}`).toBeTruthy();
			}
		}
	});

	it("keeps clarification for a required field inside the tool", () => {
		// The prompt a missing field produces belongs with the field, not in a
		// central question table that grows with every new tool.
		for (const tool of all) {
			const fields = tool.fields || {};
			for (const field of tool.required) {
				const spec = fields[field] || {};
				const hasQuestion = typeof spec.question === "string" ||
					typeof tool.clarify === "function";
				expect(hasQuestion, `${tool.name}.${field}`).toBe(true);
			}
		}
	});

	// The extracted datetime's minute is a low-confidence guess (it echoed the
	// hour for "eleven am", landing reminders at 11:11). A tool with a
	// datetime field must also declare the structured minute that overrides
	// it, so the next clock-time tool cannot repeat the mistake.
	it("pairs every datetime field with a structured minute field", () => {
		for (const tool of all) {
			const fields = tool.fields || {};
			const hasDatetime = Object.keys(fields).some(name => fields[name].type === "datetime");
			if (!hasDatetime) {
				continue;
			}
			expect(fields.minute && fields.minute.type, tool.name).toBe("number");
		}
	});

	// The extractor guesses the field the user did not name (a duration for a
	// clock time, the current time for a duration), so a tool taking both
	// forms must say which one the user gave via an explicit mode.
	it("pairs a datetime with a seconds field only behind an explicit mode", () => {
		for (const tool of all) {
			const fields = tool.fields || {};
			const names = Object.keys(fields);
			const hasDatetime = names.some(name => fields[name].type === "datetime");
			const hasSeconds = names.some(name => name.endsWith("_seconds"));
			if (!hasDatetime || !hasSeconds) {
				continue;
			}
			expect(fields.mode && fields.mode.type, tool.name).toBe("enum");
			expect(fields.mode.enum, tool.name).toEqual(expect.arrayContaining(["duration", "clock"]));
		}
	});

	// The datetime's date is a guess for relative days too ("tomorrow"
	// guessed a date nine days back). The structured window/weekday/date
	// fields are what fix the calendar date deterministically.
	it("pairs every datetime field with structured day fields", () => {
		for (const tool of all) {
			const fields = tool.fields || {};
			const hasDatetime = Object.keys(fields).some(name => fields[name].type === "datetime");
			if (!hasDatetime) {
				continue;
			}
			expect(fields.window && fields.window.type, tool.name).toBe("enum");
			expect(fields.weekday && fields.weekday.type, tool.name).toBe("enum");
			expect(fields.date && fields.date.type, tool.name).toBe("date");
		}
	});

	it("keeps every field spec usable by the extractor", () => {
		for (const tool of all) {
			const fields = tool.fields || {};
			for (const name of Object.keys(fields)) {
				const spec = fields[name];
				expect(spec && typeof spec === "object", `${tool.name}.${name}`).toBe(true);
				expect(
					typeof spec.type === "string" || typeof spec.instructions === "string",
					`${tool.name}.${name}`
				).toBe(true);
			}
		}
	});

	it("uses only supported optional hooks", () => {
		const hooks = [
			"formatResult", "clarify", "synthesisData",
			"resultFlow", "resolveArgs", "onExtractIssue", "onFailure",
			"available",
		];
		for (const tool of all) {
			for (const hook of hooks) {
				if (tool[hook] !== undefined) {
					expect(typeof tool[hook], `${tool.name}.${hook}`).toBe("function");
				}
			}
			if (tool.synthesisNote !== undefined) {
				expect(
					typeof tool.synthesisNote === "function" || typeof tool.synthesisNote === "string",
					`${tool.name}.synthesisNote`
				).toBe(true);
			}
		}
	});

	it("early-finishes deterministic action tools but not data queries", () => {
		const actionTools = [
			"save_note", "update_note", "delete_note", "undo_note_change",
			"send_message", "smart_home", "calculate", "find_phone",
			"set_timer", "set_alarm", "cancel_timer", "cancel_alarm",
			"set_reminder", "delete_reminder",
		];
		for (const name of actionTools) {
			const tool = tools.find(name);
			expect(tool, name).toBeTruthy();
			expect(tool.earlyFinishOnSuccess, name).toBe(true);
		}
		for (const name of ["get_notes", "get_agenda", "get_timers", "get_alarms", "weather", "websearch"]) {
			const tool = tools.find(name);
			expect(tool, name).toBeTruthy();
			expect(tool.earlyFinishOnSuccess, name).toBeUndefined();
		}
	});

	it("offers every routable tool to the router and every chat tool to the model", () => {
		const criteria = tools.criteria();
		const chat = tools.chatTools();
		const names = new Set(all.map(tool => tool.name));
		const available = new Set(tools.available().map(tool => tool.name));

		for (const tool of all) {
			if (!tool.noRouter && available.has(tool.name)) {
				expect(criteria[tool.name], tool.name).toBe(tool.criteria);
			}
		}
		for (const schema of chat) {
			expect(names.has(schema.name)).toBe(true);
			expect(schema.parameters.type).toBe("object");
		}
		expect(new Set(chat.map(schema => schema.name)).size).toBe(chat.length);
	});

	it("finds registered tools even when their setting gate is off", () => {
		for (const tool of all) {
			expect(tools.find(tool.name)).toBe(tool);
		}
		expect(tools.find("not_a_tool")).toBe(null);
	});
});
