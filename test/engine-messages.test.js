import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const router = require("../src/pkjs/agent/router.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const history = require("../src/pkjs/agent/history.js");
const messages = require("../src/pkjs/lib/messages.js");

const originals = {
	decide: router.decide,
	chat: cloudflare.chat,
	isReady: location.isReady,
};

function chat(overrides) {
	return Object.assign({
		chat_id: "chat:sms-android:acct-sim1:tel%3A%2B14155550123",
		connection: "sms-android",
		connection_name: "SMS",
		network: "SMS",
		name: "Sarah",
		nickname: "Sarah",
		recipient_name: "Sarah",
		phone: "+14155550123",
		roomId: "tel:+14155550123",
		aliases: ["+14155550123"],
		is_group: false,
	}, overrides || {});
}

function turn(prompt) {
	return new Promise(resolve => engine.runTurn({
		prompt: prompt,
		done: (error, text) => resolve({ error, text }),
	}));
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	history.clear();
	messages.reset();
	delete globalThis.Pebble.invokeAction;
	location.isReady = function() {
		return true;
	};
});

afterEach(() => {
	router.decide = originals.decide;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	delete globalThis.Pebble.invokeAction;
	messages.reset();
	vi.restoreAllMocks();
});

describe("pending message choices", () => {
	it("sends the chosen chat before the router sees the reply", async () => {
		const selected = chat();
		messages.setPending("Sarah", "Running late", [selected]);
		const invoke = vi.fn(request => Promise.resolve({
			ok: true,
			text: "Sent to Sarah",
			data: {
				chat_id: request.args.chat_id,
				connection: "sms-android",
				recipient_name: "Sarah",
			},
		}));
		globalThis.Pebble.invokeAction = invoke;
		router.decide = vi.fn();

		const result = await turn("SMS");

		expect(result).toEqual({ error: null, text: "Sent to Sarah." });
		expect(router.decide).not.toHaveBeenCalled();
		expect(invoke).toHaveBeenCalledWith(expect.objectContaining({
			plugin: messages.PLUGIN_UUID,
			action: "send_message",
			args: expect.objectContaining({ chat_id: selected.chat_id }),
		}));
		expect(messages.pendingReply("SMS")).toBeNull();
	});

	it("clears the pending question when the next turn is not a choice", async () => {
		messages.setPending("Sarah", "Running late", [chat()]);
		router.decide = vi.fn(function(state, criteria, callback) {
			callback(null, { kind: "chat", tool: "chat", needsSynthesis: false, reason: "test" });
		});
		cloudflare.chat = vi.fn((model, messagesForChat, schemas, options, callback) => {
			callback(null, { text: "Hello.", toolCalls: [] });
		});

		const result = await turn("What is the weather?");

		expect(result).toEqual({ error: null, text: "Hello." });
		expect(router.decide).toHaveBeenCalledTimes(1);
		expect(messages.pendingReply("SMS")).toBeNull();
	});
});
