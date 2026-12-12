import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings, snapshot } from "./helpers.mjs";
const engine = require("../src/pkjs/agent/engine.js");
const resolver = require("../src/pkjs/agent/resolver.js");
const extract = require("../src/pkjs/agent/extract.js");
const location = require("../src/pkjs/location.js");
const libReminders = require("../src/pkjs/lib/reminders.js");

const restoreModules = snapshot(resolver, extract, location, libReminders);

let added;

beforeEach(() => {
	localStorage.clear();
	setClaySettings({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	});
	added = [];
	location.isReady = function() {
		return true;
	};
	resolver.resolve = function(prompt, recent, callback) {
		callback(null, {
			needed: false,
			decision: {
				kind: "tool",
				tool: "set_reminder",
				needsSynthesis: false,
				usesPrior: false,
				reason: "confident",
			},
		});
	};
	extract.run = function(tool, state, callback) {
		callback(null, {
			args: { what: "answer the phone", in_seconds: 600 },
			issues: [],
		});
	};
	libReminders.add = function(what, when) {
		added.push({ what, when });
		return "id";
	};
});

afterEach(() => {
	restoreModules();
	vi.restoreAllMocks();
});

// A reminder turn is an ordinary turn: one reply, sent when the tool has
// actually run, and nothing posted through the async notify channel.
describe("engine reminder turns", () => {
	it("replies once with the confirmation after the reminder is set", async () => {
		const notified = [];
		const result = await new Promise(resolve => {
			engine.runTurn({
				prompt: "remind me in ten minutes to answer the phone",
				notify: text => notified.push(text),
				done: (error, text) => resolve({ error, text }),
			});
		});

		expect(result.error).toBeNull();
		expect(result.text).toContain("Reminder set: answer the phone");
		expect(added).toHaveLength(1);
		expect(added[0].what).toBe("answer the phone");
		expect(notified).toEqual([]);
	});
});
