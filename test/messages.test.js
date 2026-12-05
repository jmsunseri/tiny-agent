import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const messages = require("../src/pkjs/lib/messages.js");
const tool = require("../src/pkjs/agent/tools/messages.js").sendMessage;
const tools = require("../src/pkjs/agent/tools/index.js");

function installPlugin() {
	globalThis.Pebble.enumeratePlugins = vi.fn(() => [{
		uuid: messages.BEEPER_PLUGIN,
		name: "Beeper (Index)",
		actions: [{ name: messages.BEEPER_ACTION }],
	}]);
}

function installInvoke(handler) {
	const invoke = vi.fn(request => Promise.resolve(handler(request.args, request)));
	globalThis.Pebble.invokeAction = invoke;
	return invoke;
}

function send(args) {
	return new Promise(resolve => messages.send(args, resolve));
}

beforeEach(() => {
	localStorage.clear();
	delete globalThis.Pebble.invokeAction;
	delete globalThis.Pebble.enumeratePlugins;
	messages.reset();
	installPlugin();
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
		expect(tools.criteria().send_message).toContain("Beeper");
		const schema = tools.chatTools().find(entry => entry.name === "send_message");
		expect(schema.parameters.required).toEqual(["recipient", "text"]);
		expect(schema.parameters.properties.connection).toBeTruthy();
	});

	it("sends through Beeper (Index) and remembers the contact", async () => {
		const sent = [];
		const invoke = installInvoke(args => {
			sent.push(args);
			return { ok: true, text: "Sent to Sarah" };
		});

		const first = await send({ recipient: "Sarah", text: "Running late" });
		expect(first.ok).toBe(true);
		expect(first.text).toBe("Sent to Sarah.");
		expect(invoke).toHaveBeenNthCalledWith(1, {
			plugin: messages.BEEPER_PLUGIN,
			action: messages.BEEPER_ACTION,
			args: { contact_name: "Sarah", text: "Running late" },
		});

		const second = await send({ recipient: "Sarah", text: "Still running late" });
		expect(second.ok).toBe(true);
		expect(sent).toEqual([
			{ contact_name: "Sarah", text: "Running late" },
			{ contact_name: "Sarah", text: "Still running late" },
		]);
	});

	it("uses the resolved contact name for a nickname", async () => {
		const sent = [];
		installInvoke(args => {
			sent.push(args);
			return { ok: true, text: "Sent to Jane Doe" };
		});

		await send({ recipient: "Mom", text: "Happy birthday" });
		await send({ recipient: "Mom", text: "Call me" });

		expect(sent).toEqual([
			{ contact_name: "Mom", text: "Happy birthday" },
			{ contact_name: "Jane Doe", text: "Call me" },
		]);
	});

	it("accepts Beeper as the named service", async () => {
		const invoke = installInvoke(() => ({ ok: true, text: "Sent to Sarah" }));
		const result = await send({ recipient: "Sarah", text: "Hi", connection: "on Beeper" });
		expect(result.ok).toBe(true);
		expect(invoke).toHaveBeenCalledWith(expect.objectContaining({
			plugin: messages.BEEPER_PLUGIN,
			action: messages.BEEPER_ACTION,
		}));
	});

	it("refuses iMessage and SMS until the Chat plugin is public", async () => {
		const invoke = installInvoke(() => ({ ok: true, text: "Sent to Sarah" }));
		const imessage = await send({ recipient: "Sarah", text: "Hi", connection: "iMessage" });
		expect(imessage).toMatchObject({ ok: false, code: "unsupported" });
		expect(imessage.error).toContain("Only Beeper");
		const sms = await send({ recipient: "Sarah", text: "Hi", connection: "SMS" });
		expect(sms).toMatchObject({ ok: false, code: "unsupported" });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("reports a missing Beeper (Index) plugin", async () => {
		globalThis.Pebble.enumeratePlugins = vi.fn(() => []);
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result).toMatchObject({ ok: false, code: "unavailable" });
		expect(result.error).toContain("Beeper (Index)");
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

	it("explains when Beeper needs the contact approved", async () => {
		installInvoke(() => ({
			ok: false,
			code: "PERMISSION_DENIED",
			message: "send_instant_message needs the user's confirmation, which only the Index agent can ask for",
		}));
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("Approve that contact in Beeper (Index)");
	});

	it("reports no matching Beeper contact", async () => {
		installInvoke(() => ({
			ok: false,
			code: "INVALID_ARGS",
			message: "No contacts match 'Sarah'.",
		}));
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("No approved Beeper contact");
	});

	it("reports Beeper (Index) as not ready", async () => {
		installInvoke(() => ({
			ok: false,
			code: "PLUGIN_UNAVAILABLE",
			message: "send_instant_message is not available right now",
		}));
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("Beeper (Index) is not ready");
	});

	it("reports the iPhone limitation", async () => {
		installInvoke(() => ({
			ok: false,
			code: "UNKNOWN",
			message: "iOS does not support sending instant messages yet.",
		}));
		const result = await send({ recipient: "Sarah", text: "Hi" });
		expect(result.error).toContain("iPhone");
	});

	it("asks for the text and recipient when they are missing", async () => {
		const noText = await send({ recipient: "Sarah", text: "  " });
		expect(noText).toMatchObject({ ok: false, code: "text" });
		const noRecipient = await send({ recipient: "", text: "Hi" });
		expect(noRecipient).toMatchObject({ ok: false, code: "recipient" });
	});
});
