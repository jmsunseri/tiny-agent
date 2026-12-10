import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";
const chatLoop = require("../src/pkjs/agent/chat-loop.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const turnContext = require("../src/pkjs/agent/turn-context.js");
const history = require("../src/pkjs/agent/history.js");

const originalChat = cloudflare.chat;
const originalExecute = tools.execute;

beforeEach(() => {
	localStorage.clear();
	history.clear();
});

afterEach(() => {
	cloudflare.chat = originalChat;
	tools.execute = originalExecute;
	vi.restoreAllMocks();
});

function scriptedChat(responses) {
	const queue = responses.slice();
	return vi.fn((model, messages, schemas, options, callback) => {
		const response = queue.shift() || { text: "no scripted response" };
		callback(null, {
			text: response.text || "",
			toolCalls: response.toolCalls || [],
		});
	});
}

function runChat() {
	return new Promise(resolve => {
		const ctx = turnContext.createTurnContext({ prompt: "compare two things" });
		chatLoop.runChat(ctx, {}, (err, text) => resolve({ err, text }));
	});
}

function stubExecute() {
	const execute = vi.fn((name, args, ctx, callback) => {
		callback({ ok: true, data: { called: name }, text: "ok" });
	});
	tools.execute = execute;
	return execute;
}

describe("chat loop repeat guard", () => {
	it("forces a final answer when a call repeats after a different call (A-B-A)", async () => {
		const execute = stubExecute();
		cloudflare.chat = scriptedChat([
			{ toolCalls: [{ name: "weather", arguments: { location: "here" } }] },
			{ toolCalls: [{ name: "websearch", arguments: { query: "second thing" } }] },
			{ toolCalls: [{ name: "weather", arguments: { location: "here" } }] },
			{ text: "answered from history" },
		]);

		const result = await runChat();

		expect(result.err).toBeNull();
		expect(result.text).toBe("answered from history");
		// The repeated weather call is not executed a second time, and the
		// final answer costs one tool-less call instead of more rounds.
		expect(execute.mock.calls.map(call => call[0])).toEqual(["weather", "websearch"]);
		expect(cloudflare.chat).toHaveBeenCalledTimes(4);
	});

	it("treats the same arguments in a different key order as a repeat", async () => {
		const execute = stubExecute();
		cloudflare.chat = scriptedChat([
			{ toolCalls: [{ name: "websearch", arguments: { query: "one", subject: "two" } }] },
			{ toolCalls: [{ name: "websearch", arguments: { subject: "two", query: "one" } }] },
			{ text: "answered from history" },
		]);

		const result = await runChat();

		expect(result.text).toBe("answered from history");
		expect(execute).toHaveBeenCalledTimes(1);
	});
});

describe("chat loop multiple tool calls", () => {
	it("executes every call a model returns instead of dropping extras", async () => {
		const execute = stubExecute();
		cloudflare.chat = scriptedChat([
			{ toolCalls: [
				{ name: "weather", arguments: { location: "here" } },
				{ name: "websearch", arguments: { query: "second thing" } },
			] },
			{ text: "combined answer" },
		]);

		const result = await runChat();

		expect(result.err).toBeNull();
		expect(result.text).toBe("combined answer");
		expect(execute.mock.calls.map(call => call[0])).toEqual(["weather", "websearch"]);
		expect(cloudflare.chat).toHaveBeenCalledTimes(2);
	});
});
