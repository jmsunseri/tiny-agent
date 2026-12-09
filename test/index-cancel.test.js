import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");

function MockClay() {
	this.meta = {};
}
MockClay.prototype.registerComponent = function() {};
MockClay.prototype.setSettings = function() {};
MockClay.prototype.getSettings = function() {
	return {};
};
MockClay.prototype.generateUrl = function() {
	return "";
};

let deliver;

beforeAll(() => {
	const clayPath = require.resolve("@rebble/clay");
	require.cache[clayPath] = {
		id: clayPath,
		filename: clayPath,
		loaded: true,
		exports: MockClay,
	};
	const proxyPath = require.resolve("@moddable/pebbleproxy");
	require.cache[proxyPath] = {
		id: proxyPath,
		filename: proxyPath,
		loaded: true,
		exports: {
			readyReceived() {},
			appMessageReceived() {
				return false;
			},
		},
	};
	require("../src/pkjs/index.js");
	deliver = function(payload) {
		for (const handler of Pebble.listeners.appmessage || [])
			handler({ payload });
	};
});

let turns;

beforeEach(() => {
	Pebble.sent = [];
	turns = [];
	engine.runTurn = vi.fn(function(opts) {
		const turn = { opts, cancel: vi.fn() };
		turns.push(turn);
		return { cancel: turn.cancel };
	});
});

afterEach(() => {
	// Clear the index module's active turn so one case cannot leak into the next.
	deliver({ Cancel: 1 });
});

describe("watch cancellation bridge", () => {
	it("cancels the active turn and ignores its late reply", () => {
		deliver({ Prompt: "first question" });
		expect(turns).toHaveLength(1);
		expect(turns[0].opts.prompt).toBe("first question");

		deliver({ Cancel: 1 });
		expect(turns[0].cancel).toHaveBeenCalledTimes(1);

		turns[0].opts.done(null, "late answer");
		expect(Pebble.sent).toEqual([]);

		deliver({ Prompt: "second question" });
		expect(turns).toHaveLength(2);
		turns[1].opts.done(null, "second answer");
		expect(Pebble.sent).toContainEqual({ Reply: "second answer" });
	});

	it("cancels an active turn when a new prompt arrives without a Cancel", () => {
		deliver({ Prompt: "first question" });
		deliver({ Prompt: "second question" });

		expect(turns).toHaveLength(2);
		expect(turns[0].cancel).toHaveBeenCalledTimes(1);
		expect(turns[1].opts.prompt).toBe("second question");

		turns[0].opts.done(null, "late first answer");
		expect(Pebble.sent).toEqual([]);

		turns[1].opts.done(null, "second answer");
		expect(Pebble.sent).toContainEqual({ Reply: "second answer" });
	});

	it("ignores a duplicate Cancel after the turn has been cleared", () => {
		deliver({ Prompt: "first question" });
		deliver({ Cancel: 1 });
		deliver({ Cancel: 1 });

		expect(turns).toHaveLength(1);
		expect(turns[0].cancel).toHaveBeenCalledTimes(1);
	});

	it("sends a late error only from the active turn", () => {
		deliver({ Prompt: "first question" });
		deliver({ Cancel: 1 });
		turns[0].opts.done({ message: "late failure" });
		expect(Pebble.sent).toEqual([]);

		deliver({ Prompt: "second question" });
		turns[1].opts.done({ message: "second failure" });
		expect(Pebble.sent).toContainEqual({ Reply: "second failure" });
	});
});
