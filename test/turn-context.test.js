import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const turnContext = require("../src/pkjs/agent/turn-context.js");

beforeEach(() => {
	localStorage.clear();
});

describe("turn context", () => {
	it("initializes every documented field", () => {
		const ctx = turnContext.createTurnContext({
			prompt: "hello",
			isCancelled: () => false,
		});
		expect(ctx.prompt).toBe("hello");
		expect(ctx.resolvedPrompt).toBe("");
		expect(ctx.searchQueries).toEqual([]);
		expect(ctx.resolvedFacts).toBe(null);
		expect(ctx.timeWindow).toBe(null);
		expect(ctx.factPlan).toBe(null);
		expect(ctx.usePrior).toBe(false);
		expect(ctx.polar).toBe(false);
		expect(ctx.ask).toBe(null);
		expect(ctx.cancelled()).toBe(false);
	});

	it("forwards ask to the watch dialog while the turn is live", () => {
		const ask = vi.fn();
		const reply = vi.fn();
		const ctx = turnContext.createTurnContext({
			prompt: "hello",
			ask,
			isCancelled: () => false,
		});
		ctx.ask({ title: "Pick" }, reply);
		expect(ask).toHaveBeenCalledTimes(1);
		expect(reply).not.toHaveBeenCalled();
	});

	it("answers its own question as declined once the turn is cancelled", () => {
		const ask = vi.fn();
		const reply = vi.fn();
		const ctx = turnContext.createTurnContext({
			prompt: "hello",
			ask,
			isCancelled: () => true,
		});
		ctx.ask({ title: "Pick" }, reply);
		expect(ask).not.toHaveBeenCalled();
		expect(reply).toHaveBeenCalledWith({ key: "cancel" });
		expect(ctx.cancelled()).toBe(true);
	});

	it("links the cancellation flag onto stage wrappers", () => {
		const callback = function() {};
		callback.cancelled = () => true;
		const wrapper = function() {};
		expect(turnContext.linkCancelled(callback, wrapper)).toBe(wrapper);
		expect(turnContext.cancelled(wrapper)).toBe(true);
		expect(turnContext.cancelled(null)).toBe(false);
	});
});
