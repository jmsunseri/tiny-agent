import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const resolver = require("../src/pkjs/agent/resolver.js");
const router = require("../src/pkjs/agent/router.js");
const extract = require("../src/pkjs/agent/extract.js");
const controller = require("../src/pkjs/agent/controller.js");
const factCheck = require("../src/pkjs/agent/fact-check.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const history = require("../src/pkjs/agent/history.js");
const location = require("../src/pkjs/location.js");
const tools = require("../src/pkjs/agent/tools/index.js");

const originals = {
	resolve: resolver.resolve,
	decide: router.decide,
	extract: extract.run,
	extractFacts: controller.extractFacts,
	buildPlan: factCheck.buildPlan,
	chat: cloudflare.chat,
	isReady: location.isReady,
	request: location.request,
	execute: tools.execute,
	get: tools.get,
};

function chatDecision() {
	return {
		needed: false,
		decision: { kind: "chat", reason: "model-choice" },
	};
}

function toolDecision(tool, needsSynthesis) {
	return {
		needed: false,
		decision: {
			kind: "tool",
			tool,
			needsSynthesis: !!needsSynthesis,
			reason: "confident",
		},
	};
}

function start(prompt, opts) {
	const done = vi.fn();
	const turn = engine.runTurn(Object.assign({ prompt, done }, opts));
	return { turn, done };
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	location.isReady = function() {
		return true;
	};
});

afterEach(() => {
	resolver.resolve = originals.resolve;
	router.decide = originals.decide;
	extract.run = originals.extract;
	controller.extractFacts = originals.extractFacts;
	factCheck.buildPlan = originals.buildPlan;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	location.request = originals.request;
	tools.execute = originals.execute;
	tools.get = originals.get;
	vi.restoreAllMocks();
});

describe("cancelling a turn", () => {
	it("drops a resolution that lands after the watch cancels", () => {
		let resolve;
		resolver.resolve = function(prompt, recent, callback) {
			resolve = callback;
		};
		cloudflare.chat = vi.fn();

		const { turn, done } = start("set a timer for ten minutes");
		expect(history.load().turns.map(entry => entry.text)).toEqual([
			"set a timer for ten minutes",
		]);

		turn.cancel();
		expect(history.load().turns).toEqual([]);

		resolve(null, chatDecision());

		expect(cloudflare.chat).not.toHaveBeenCalled();
		expect(done).not.toHaveBeenCalled();
	});

	it("drops a router decision that lands after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, { needed: true, prompt: prompt });
		};
		let decide;
		router.decide = function(state, criteria, callback) {
			decide = callback;
		};
		cloudflare.chat = vi.fn();

		const { turn, done } = start("what happened next?");
		turn.cancel();
		decide(null, { kind: "chat", reason: "model-choice" });

		expect(cloudflare.chat).not.toHaveBeenCalled();
		expect(done).not.toHaveBeenCalled();
	});

	it("drops an extraction that lands after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("set_timer", false));
		};
		let extracted;
		extract.run = function(tool, state, callback) {
			extracted = callback;
		};
		tools.execute = vi.fn();

		// A clock-time timer keeps the extraction stage this test cancels;
		// a spoken duration is built from the prompt without extraction.
		const { turn, done } = start("set a timer until 8 am");
		turn.cancel();
		extracted(null, { args: { minutes: 10 }, issues: [] });

		expect(tools.execute).not.toHaveBeenCalled();
		expect(done).not.toHaveBeenCalled();
	});

	it("drops a tool result that lands after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("get_timers", false));
		};
		let toolResult;
		tools.execute = function(name, args, ctx, callback) {
			toolResult = callback;
		};

		const { turn, done } = start("how long is left on my timer?");
		turn.cancel();
		toolResult({ ok: true, text: "Timer: 5m 0s left.", data: { timers: [] } });

		expect(done).not.toHaveBeenCalled();
		expect(history.load().turns).toEqual([]);
	});

	it("drops a synthesis reply that lands after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("get_timers", true));
		};
		tools.execute = function(name, args, ctx, callback) {
			callback({ ok: true, text: "Timer: 5m 0s left.", data: { timers: [] } });
		};
		let synthReply;
		cloudflare.chat = function(model, messages, schemas, options, callback) {
			synthReply = callback;
		};

		const { turn, done } = start("how long is left on my timer?");
		turn.cancel();
		synthReply(null, { text: "Five minutes left." });

		expect(done).not.toHaveBeenCalled();
		expect(history.load().turns).toEqual([]);
	});

	it("stops the chat loop when a tool result lands after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, chatDecision());
		};
		let firstChat;
		let toolResult;
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			firstChat = callback;
		});
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			toolResult = callback;
		});

		const { turn, done } = start("what is on my timer?");
		firstChat(null, {
			text: "",
			toolCalls: [{ name: "get_timers", arguments: {} }],
		});
		expect(tools.execute).toHaveBeenCalledTimes(1);

		turn.cancel();
		toolResult({ ok: true, text: "Timer: 5m 0s left.", data: { timers: [] } });

		expect(cloudflare.chat).toHaveBeenCalledTimes(1);
		expect(done).not.toHaveBeenCalled();
	});

	it("drops an early fast-path reply from a chat fallback after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("set_timer", false));
		};
		extract.run = function(tool, state, callback) {
			callback({ message: "Could not extract the time." });
		};
		let chatReply;
		let toolResult;
		cloudflare.chat = vi.fn(function(model, messages, schemas, options, callback) {
			chatReply = callback;
		});
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			toolResult = callback;
		});

		const { turn, done } = start("set a timer");
		chatReply(null, {
			text: "",
			toolCalls: [{ name: "get_timers", arguments: {} }],
		});
		turn.cancel();
		toolResult({ ok: true, text: "A timer is running.", data: {} });

		expect(done).not.toHaveBeenCalled();
		expect(history.load().turns).toEqual([]);
	});

	it("drops a remembered-event answer that lands after cancellation", () => {
		history.begin();
		history.setEventFact({
			reference: "Pelicans",
			title: "Pelicans vs Kings",
			description: "Pelicans vs Sacramento Kings, 9:00 PM CST.",
		});
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, {
				needed: true,
				prompt: prompt,
				needsContext: true,
				reference: "Pelicans",
			});
		};
		let recalled;
		controller.extractFacts = function(payload, question, callback) {
			recalled = callback;
		};

		const { turn, done } = start("who are they playing?");
		expect(recalled).toBeTypeOf("function");
		turn.cancel();
		recalled(null, { answer: "Sacramento Kings" });

		expect(done).not.toHaveBeenCalled();
		expect(history.load().turns).toEqual([]);
	});

	it("declines a dialog instead of opening one after cancellation", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("get_timers", false));
		};
		let ctx;
		tools.execute = function(name, args, toolCtx, callback) {
			ctx = toolCtx;
		};
		const ask = vi.fn();

		const { turn, done } = start("delete that note", { ask });
		turn.cancel();
		const answer = vi.fn();
		ctx.ask({ title: "Delete Groceries?" }, answer);

		expect(answer).toHaveBeenCalledWith({ key: "cancel" });
		expect(ask).not.toHaveBeenCalled();
		expect(done).not.toHaveBeenCalled();
	});

	it("does not remove an earlier identical prompt when cancelled before the turn starts", () => {
		history.begin();
		history.append("user", "hello");
		history.append("assistant", "Hi.");
		location.isReady = function() {
			return false;
		};
		let requested;
		location.request = function(callback) {
			requested = callback;
		};

		const { turn, done } = start("hello");
		expect(history.load().turns).toHaveLength(2);

		turn.cancel();
		expect(history.load().turns).toHaveLength(2);

		requested(null);
		expect(history.load().turns).toHaveLength(2);
		expect(done).not.toHaveBeenCalled();
	});

	it("restores the facts that were current before a cancelled turn", () => {
		history.begin();
		history.setFactPlan({
			needs: [{ subject: "prior", property: "value", role: "subject" }],
			relation: "value",
		});
		factCheck.buildPlan = function() {
			return {
				needs: [{ subject: "cancelled", property: "value", role: "subject" }],
				relation: "value",
			};
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, chatDecision());
		};
		cloudflare.chat = vi.fn();

		const { turn } = start("a question the user stops");
		expect(history.getFactPlan().needs[0].subject).toBe("cancelled");

		turn.cancel();
		expect(history.getFactPlan().needs[0].subject).toBe("prior");
	});

	it("stops a result flow's in-flight tool and later synthesis after cancellation", () => {
		const fakeTool = {
			name: "websearch",
			fields: null,
			noSynthesis: false,
			alwaysSynthesis: false,
			resultFlow(ctx, tool, result, args, ops) {
				this.ops = ops;
			},
		};
		tools.get = function() {
			return fakeTool;
		};
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, toolDecision("websearch", true));
		};
		const toolCallbacks = [];
		tools.execute = vi.fn(function(name, args, ctx, callback) {
			toolCallbacks.push(callback);
			if (toolCallbacks.length === 1)
				callback({ ok: true, text: "Results.", data: { results: [] } });
		});
		cloudflare.chat = vi.fn();

		const { turn, done } = start("search the web");
		expect(fakeTool.ops).toBeTruthy();

		const next = vi.fn();
		fakeTool.ops.execute("websearch", { query: "again" }, {}, next);
		expect(tools.execute).toHaveBeenCalledTimes(2);

		turn.cancel();
		toolCallbacks[1]({ ok: true, text: "More results.", data: { results: [] } });
		expect(next).not.toHaveBeenCalled();

		fakeTool.ops.synthesizeResult({ ok: true, data: {} }, false);
		expect(cloudflare.chat).not.toHaveBeenCalled();
		expect(done).not.toHaveBeenCalled();
	});

	it("lets a second question run cleanly while the cancelled turn is still in flight", () => {
		let firstResolve;
		resolver.resolve = function(prompt, recent, callback) {
			if (prompt === "first question") {
				firstResolve = callback;
				return;
			}
			callback(null, chatDecision());
		};
		cloudflare.chat = function(model, messages, schemas, options, callback) {
			callback(null, { text: "second answer" });
		};

		const first = start("first question");
		first.turn.cancel();
		const second = start("second question");

		expect(second.done).toHaveBeenCalledTimes(1);
		expect(second.done.mock.calls[0][1]).toBe("second answer");
		expect(history.load().turns.map(entry => entry.text)).toEqual([
			"second question",
			"second answer",
		]);

		firstResolve(null, chatDecision());

		expect(first.done).not.toHaveBeenCalled();
		expect(second.done).toHaveBeenCalledTimes(1);
		expect(history.load().turns.map(entry => entry.text)).toEqual([
			"second question",
			"second answer",
		]);
	});

	it("is idempotent when cancelled twice", () => {
		let resolve;
		resolver.resolve = function(prompt, recent, callback) {
			resolve = callback;
		};

		const { turn, done } = start("a question");
		turn.cancel();
		turn.cancel();
		resolve(null, chatDecision());

		expect(done).not.toHaveBeenCalled();
		expect(history.load().turns).toEqual([]);
	});

	it("does nothing when the turn already finished", () => {
		resolver.resolve = function(prompt, recent, callback) {
			callback(null, chatDecision());
		};
		cloudflare.chat = function(model, messages, schemas, options, callback) {
			callback(null, { text: "Done." });
		};

		const { turn, done } = start("hello");
		turn.cancel();

		expect(done).toHaveBeenCalledTimes(1);
		expect(history.load().turns.map(entry => entry.text)).toEqual(["hello", "Done."]);
	});
});
