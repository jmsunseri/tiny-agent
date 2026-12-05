import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const messages = require("../src/pkjs/lib/messages.js");
const tool = require("../src/pkjs/agent/tools/messages.js").sendMessage;
const tools = require("../src/pkjs/agent/tools/index.js");

function smsChat(overrides) {
	const chat = {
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
	};
	return Object.assign(chat, overrides || {});
}

function iMessageChat(overrides) {
	const chat = {
		chat_id: "chat:imessage:apple-account:tel%3A%2B14155550123",
		connection: "imessage",
		connection_name: "iMessage",
		network: "iMessage",
		name: "Sarah",
		nickname: "Sarah",
		recipient_name: "Sarah",
		phone: "+14155550123",
		roomId: "tel:+14155550123",
		aliases: ["+14155550123"],
		is_group: false,
	};
	return Object.assign(chat, overrides || {});
}

function send(args) {
	return new Promise(resolve => messages.send(args, resolve));
}

function installInvoke(handlers) {
	const invoke = vi.fn(request => {
		const handler = handlers[request.action];
		if (!handler) {
			throw new Error("unexpected action " + request.action);
		}
		return Promise.resolve(handler(request.args, request));
	});
	globalThis.Pebble.invokeAction = invoke;
	return invoke;
}

function installChatPlugin() {
	globalThis.Pebble.enumeratePlugins = vi.fn(() => [{
		uuid: messages.CHAT_PLUGIN,
		name: "Chat",
		actions: [{ name: messages.CHAT_ACTION }],
	}]);
}

function installBeeperPlugin() {
	globalThis.Pebble.enumeratePlugins = vi.fn(() => [{
		uuid: messages.BEEPER_PLUGIN,
		name: "Beeper (Index)",
		actions: [{ name: messages.BEEPER_ACTION }],
	}]);
}

function sentResult(args, overrides) {
	return Object.assign({
		ok: true,
		text: "Sent to Sarah",
		data: {
			chat_id: args.chat_id,
			connection: args.chat_id.indexOf("sms") !== -1 ? "sms-android" : "imessage",
			recipient_name: "Sarah",
		},
	}, overrides || {});
}

beforeEach(() => {
	localStorage.clear();
	delete globalThis.Pebble.invokeAction;
	delete globalThis.Pebble.enumeratePlugins;
	messages.reset();
	installChatPlugin();
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	delete globalThis.Pebble.enumeratePlugins;
	messages.reset();
	vi.restoreAllMocks();
});

describe("send message tool", () => {
	it("is registered with the router and chat", () => {
		expect(tools.get("send_message")).toBe(tool);
		expect(tools.criteria().send_message).toContain("message");
		const schema = tools.chatTools().find(entry => entry.name === "send_message");
		expect(schema.parameters.required).toEqual(["recipient", "text"]);
	});

	it("asks instead of guessing, then remembers the chosen chat", async () => {
		const sms = smsChat();
		const imessage = iMessageChat();
		const sent = [];
		const invoke = installInvoke({
			list_chats: () => ({
				ok: true,
				text: "2 allowed chats",
				data: { chats: [imessage, sms], errors: [] },
			}),
			send_message: args => {
				sent.push(args);
				return sentResult(args);
			},
		});

		const first = await send({ recipient: "Sarah", text: "Running late" });
		expect(first.ok).toBe(false);
		expect(first.code).toBe("choice");
		expect(first.error).toContain("iMessage");
		expect(first.error).toContain("SMS");
		expect(sent).toHaveLength(0);

		const pending = messages.pendingReply("SMS");
		expect(pending.chat.chat_id).toBe(sms.chat_id);

		const second = await send({
			recipient: "Sarah",
			text: "Running late",
			chat: pending.chat,
		});
		expect(second.ok).toBe(true);
		expect(second.text).toBe("Sent to Sarah.");
		expect(sent[0].chat_id).toBe(sms.chat_id);

		const third = await send({ recipient: "Sarah", text: "Still running late" });
		expect(third.ok).toBe(true);
		expect(sent[1].chat_id).toBe(sms.chat_id);
		expect(invoke.mock.calls.filter(call => call[0].action === "list_chats")).toHaveLength(1);
	});

	it("filters by an explicitly named connection", async () => {
		const sms = smsChat();
		const imessage = iMessageChat();
		const sent = [];
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [imessage, sms], errors: [] } }),
			send_message: args => {
				sent.push(args);
				return sentResult(args);
			},
		});

		const result = await send({ recipient: "Sarah", text: "Hi", connection: "iMessage" });
		expect(result.ok).toBe(true);
		expect(sent).toHaveLength(1);
		expect(sent[0].chat_id).toBe(imessage.chat_id);
	});

	it("lets the last used connection become the default", async () => {
		const sms = smsChat();
		const imessage = iMessageChat();
		const sent = [];
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [imessage, sms], errors: [] } }),
			send_message: args => {
				sent.push(args);
				return sentResult(args);
			},
		});

		await send({ recipient: "Sarah", text: "One", connection: "iMessage" });
		await send({ recipient: "Sarah", text: "Two", connection: "SMS" });
		await send({ recipient: "Sarah", text: "Three" });

		expect(sent.map(call => call.chat_id)).toEqual([
			imessage.chat_id,
			sms.chat_id,
			sms.chat_id,
		]);
	});

	it("forgets a stale route and resolves the recipient again", async () => {
		const sms = smsChat();
		const imessage = iMessageChat();
		const sent = [];
		let stale = false;
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [sms], errors: [] } }),
			send_message: args => {
				sent.push(args);
				if (args.chat_id === imessage.chat_id && stale) {
					return {
						ok: false,
						code: "CHAT_SEND_FAILED",
						message: "This chat is no longer allowed. Choose an allowed chat in Chat settings.",
					};
				}
				return sentResult(args);
			},
		});

		await send({ recipient: "Sarah", text: "First", chat: imessage });
		stale = true;
		const result = await send({ recipient: "Sarah", text: "Second" });

		expect(result.ok).toBe(true);
		expect(sent[1].chat_id).toBe(imessage.chat_id);
		expect(sent[2].chat_id).toBe(sms.chat_id);
		expect(messages.findRoute("Sarah").route.chat_id).toBe(sms.chat_id);
	});

	it("does not fall back to another connection when the stale route is ambiguous", async () => {
		const sms = smsChat();
		const imessage = iMessageChat();
		const sent = [];
		let stale = false;
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [imessage, sms], errors: [] } }),
			send_message: args => {
				sent.push(args);
				if (args.chat_id === imessage.chat_id && stale) {
					return {
						ok: false,
						code: "CHAT_SEND_FAILED",
						message: "This chat is no longer allowed. Choose an allowed chat in Chat settings.",
					};
				}
				return sentResult(args);
			},
		});

		await send({ recipient: "Sarah", text: "First", chat: imessage });
		stale = true;
		const result = await send({ recipient: "Sarah", text: "Second" });

		expect(result.ok).toBe(false);
		expect(result.code).toBe("choice");
		expect(result.error).toContain("SMS");
		expect(result.error).toContain("iMessage");
		expect(sent.map(call => call.chat_id)).toEqual([imessage.chat_id, imessage.chat_id]);
	});

	it("reports a missing Chat plugin", async () => {
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result).toMatchObject({ ok: false, code: "unavailable" });
		expect(result.error).toContain("Chat plugin");
	});

	it("reports a refused permission", async () => {
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.reject({
			code: "PERMISSION_DENIED",
			message: "not allowed",
		}));
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
		expect(result.error).toContain("Allow Tiny");
	});

	it("reports when no chat is approved", async () => {
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [], errors: [] } }),
		});
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result).toMatchObject({ ok: false, code: "no-chats" });
		expect(result.error).toContain("Chat plugin");
	});

	it("explains that the Chat plugin cannot pick a SIM", async () => {
		installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [smsChat()], errors: [] } }),
		});
		const result = await send({
			recipient: "Sarah",
			text: "Hi",
			connection: "second SIM",
		});
		expect(result).toMatchObject({ ok: false, code: "sim" });
		expect(result.error).toContain("default SMS SIM");
	});

	it("matches a route by phone number", async () => {
		const sms = smsChat();
		const sent = [];
		installInvoke({
			send_message: args => {
				sent.push(args);
				return sentResult(args);
			},
		});
		await send({ recipient: "Sarah", text: "One", chat: sms });
		const result = await send({ recipient: "+1 (415) 555-0123", text: "Two" });
		expect(result.ok).toBe(true);
		expect(sent[1].chat_id).toBe(sms.chat_id);
	});

	it("asks when two different people match the same first name", async () => {
		const first = smsChat({
			chat_id: "chat:sms-android:acct-1:tel%3A%2B14155550123",
			name: "Sarah Smith",
			nickname: "Sarah Smith",
			recipient_name: "Sarah Smith",
		});
		const second = smsChat({
			chat_id: "chat:sms-android:acct-2:tel%3A%2B14155550124",
			name: "Sarah Jones",
			nickname: "Sarah Jones",
			recipient_name: "Sarah Jones",
			phone: "+14155550124",
		});
		messages.remember(first, "Sarah");
		messages.remember(second, "Sarah");

		installInvoke({ list_chats: () => ({ ok: false, code: "unexpected" }) });
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result).toMatchObject({ ok: false, code: "choice" });
	});

	it("uses Beeper (Index) when the Chat plugin is not installed", async () => {
		installBeeperPlugin();
		const sent = [];
		const invoke = installInvoke({
			send_instant_message: args => {
				sent.push(args);
				return { ok: true, text: "Sent to Sarah" };
			},
		});

		const first = await send({ recipient: "Sarah", text: "Hi" });
		expect(first.ok).toBe(true);
		expect(first.text).toBe("Sent to Sarah.");
		expect(invoke.mock.calls[0][0]).toMatchObject({
			plugin: messages.BEEPER_PLUGIN,
			action: messages.BEEPER_ACTION,
			args: { contact_name: "Sarah", text: "Hi" },
		});

		const second = await send({ recipient: "Sarah", text: "Again" });
		expect(second.ok).toBe(true);
		expect(sent).toEqual([
			{ contact_name: "Sarah", text: "Hi" },
			{ contact_name: "Sarah", text: "Again" },
		]);
	});

	it("explains when Beeper needs the contact approved", async () => {
		installBeeperPlugin();
		installInvoke({
			send_instant_message: () => ({
				ok: false,
				code: "PERMISSION_DENIED",
				message: "send_instant_message needs the user's confirmation, which only the Index agent can ask for",
			}),
		});
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Approve that contact in Beeper (Index)");
	});

	it("reports no matches from Beeper (Index)", async () => {
		installBeeperPlugin();
		installInvoke({
			send_instant_message: () => ({
				ok: false,
				code: "INVALID_ARGS",
				message: "No contacts match 'Sarah'.",
			}),
		});
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("No approved Beeper contact");
	});

	it("reports Beeper (Index) as not ready", async () => {
		installBeeperPlugin();
		installInvoke({
			send_instant_message: () => ({
				ok: false,
				code: "PLUGIN_UNAVAILABLE",
				message: "send_instant_message is not available right now",
			}),
		});
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("Beeper (Index) is not ready");
	});

	it("prefers Chat when both messaging plugins are installed", async () => {
		globalThis.Pebble.enumeratePlugins = vi.fn(() => [
			{
				uuid: messages.BEEPER_PLUGIN,
				name: "Beeper (Index)",
				actions: [{ name: messages.BEEPER_ACTION }],
			},
			{
				uuid: messages.CHAT_PLUGIN,
				name: "Chat",
				actions: [{ name: messages.CHAT_ACTION }],
			},
		]);
		const sent = [];
		const invoke = installInvoke({
			list_chats: () => ({ ok: true, data: { chats: [smsChat()], errors: [] } }),
			send_message: args => {
				sent.push(args);
				return sentResult(args);
			},
		});

		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.ok).toBe(true);
		expect(invoke.mock.calls[0][0].plugin).toBe(messages.CHAT_PLUGIN);
		expect(sent).toHaveLength(1);
	});
});

describe("message choice replies", () => {
	it("understands services, synonyms, ordinals, and account endings", () => {
		messages.setPending("Sarah", "Hi", [smsChat(), iMessageChat()]);
		expect(messages.pendingReply("the text one").chat.connection).toBe("sms-android");

		messages.setPending("Sarah", "Hi", [smsChat(), iMessageChat()]);
		expect(messages.pendingReply("blue").chat.connection).toBe("imessage");

		messages.setPending("Sarah", "Hi", [smsChat(), iMessageChat()]);
		expect(messages.pendingReply("the second one").chat.connection).toBe("imessage");

		const firstSim = smsChat({
			chat_id: "chat:sms-android:acct-1111:tel%3A%2B14155550123",
		});
		const secondSim = smsChat({
			chat_id: "chat:sms-android:acct-2222:tel%3A%2B14155550123",
		});
		messages.setPending("Sarah", "Hi", [firstSim, secondSim]);
		expect(messages.pendingReply("1111").chat.chat_id).toBe(firstSim.chat_id);

		messages.setPending("Sarah", "Hi", [firstSim, secondSim]);
		expect(messages.pendingReply("the second one").chat.chat_id).toBe(secondSim.chat_id);
	});

	it("clears the pending question for a new send request", () => {
		messages.setPending("Sarah", "Hi", [smsChat(), iMessageChat()]);
		expect(messages.pendingReply("text Sarah on SMS")).toBeNull();
		expect(messages.pendingReply("SMS")).toBeNull();
	});

	it("asks again when the answer matches several chats", () => {
		const first = smsChat({
			chat_id: "chat:sms-android:acct-1111:tel%3A%2B14155550123",
		});
		const second = smsChat({
			chat_id: "chat:sms-android:acct-2222:tel%3A%2B14155550123",
		});
		messages.setPending("Sarah", "Hi", [first, second]);
		const result = messages.pendingReply("SMS");
		expect(result.question).toContain("SMS");
		expect(result.question).toContain("1111");
		expect(result.question).toContain("2222");
	});
});
