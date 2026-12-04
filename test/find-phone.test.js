import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const findPhone = require("../src/pkjs/lib/find-phone.js");
const tool = require("../src/pkjs/agent/tools/find-phone.js").findPhone;
const tools = require("../src/pkjs/agent/tools/index.js");

const PLUGIN = "00000000-0000-0000-0001-000000000008";

function ringingEnvelope(value) {
	return {
		instances: [{
			properties: { ringing: { boolean: { value: value } } },
		}],
	};
}

function run(args) {
	return new Promise(resolve => tool.run(args || {}, {}, resolve));
}

function installBridge(options) {
	const settings = options || {};
	const subscribe = vi.fn(source => {
		if (settings.subscribeError) {
			if (source.onError)
				source.onError(settings.subscribeError);
			return;
		}
		if (settings.subscribeThrows)
			throw new Error(settings.subscribeThrows);
		if (source.onData)
			source.onData(ringingEnvelope(true));
	});
	const invoke = vi.fn(() => settings.invokeResult || Promise.resolve({ ok: true }));
	globalThis.Pebble.subscribeToSource = subscribe;
	globalThis.Pebble.invokeAction = invoke;
	return { subscribe, invoke };
}

beforeEach(() => {
	findPhone.reset();
	delete globalThis.Pebble.subscribeToSource;
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	findPhone.reset();
	delete globalThis.Pebble.subscribeToSource;
	delete globalThis.Pebble.invokeAction;
	vi.restoreAllMocks();
});

describe("find phone tool", () => {
	it("is registered with the router and chat", () => {
		expect(tools.get("find_phone")).toBe(tool);
		expect(tools.criteria().find_phone).toContain("Ring");
		const schema = tools.chatTools().find(entry => entry.name === "find_phone");
		expect(schema.parameters.properties.action.enum).toEqual(["ring", "stop"]);
	});

	it("subscribes to the phone source and rings on the first request", async () => {
		const bridge = installBridge();
		const result = await run({});
		expect(bridge.subscribe).toHaveBeenCalledTimes(1);
		expect(bridge.subscribe.mock.calls[0][0]).toMatchObject({
			category: "phone",
			item: "find_my_phone",
		});
		expect(bridge.invoke).toHaveBeenCalledWith({
			plugin: PLUGIN,
			action: "ring",
			args: {},
		});
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Ringing your phone.");
		expect(result.data.action).toBe("ring");
		expect(findPhone.isRinging()).toBe(true);
		expect(findPhone.isSubscribed()).toBe(true);
	});

	it("does not subscribe again on the next ring", async () => {
		const bridge = installBridge();
		await run({ action: "ring" });
		await run({ action: "ring" });
		expect(bridge.subscribe).toHaveBeenCalledTimes(1);
		const actions = bridge.invoke.mock.calls.map(call => call[0].action);
		expect(actions).toEqual(["ring", "ring"]);
	});

	it("stops the ring", async () => {
		const bridge = installBridge();
		const result = await run({ action: "stop" });
		expect(bridge.subscribe).not.toHaveBeenCalled();
		expect(bridge.invoke).toHaveBeenCalledWith({
			plugin: PLUGIN,
			action: "stop",
			args: {},
		});
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Stopped ringing your phone.");
		expect(findPhone.isRinging()).toBe(false);
	});

	it("falls back to the older phone_state source", async () => {
		const categories = [];
		globalThis.Pebble.subscribeToSource = vi.fn(source => {
			categories.push(source.category);
			if (source.category === "phone") {
				if (source.onError)
					source.onError({ code: "UNKNOWN_CATEGORY" });
				return;
			}
			if (source.onData)
				source.onData(ringingEnvelope(true));
		});
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({ ok: true }));
		const result = await run({ action: "ring" });
		expect(categories).toEqual(["phone", "phone_state"]);
		expect(result.ok).toBe(true);
		expect(findPhone.isSubscribed()).toBe(true);
	});

	it("reports a refused permission without retrying the fallback", async () => {
		const bridge = installBridge({
			subscribeError: { code: "PERMISSION_DENIED" },
		});
		const result = await run({ action: "ring" });
		expect(bridge.subscribe).toHaveBeenCalledTimes(1);
		expect(result.ok).toBe(false);
		expect(result.code).toBe("PERMISSION_DENIED");
		expect(result.error).toContain("Allow Find My Phone");
	});

	it("reports a rejected ring action as a permission error when the source is silent", async () => {
		globalThis.Pebble.subscribeToSource = vi.fn();
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.reject({ code: "PERMISSION_DENIED" }));
		const result = await run({ action: "ring" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Allow Find My Phone");
	});

	it("keeps a successful source ring when the extra action fails", async () => {
		installBridge({
			invokeResult: Promise.reject({ code: "UNKNOWN" }),
		});
		const result = await run({ action: "ring" });
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Ringing your phone.");
		expect(findPhone.isRinging()).toBe(true);
	});

	it("reports a failed subscription", async () => {
		installBridge({ subscribeThrows: "bridge exploded" });
		const result = await run({ action: "ring" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("bridge exploded");
	});

	it("fails clearly when the phone bridge is missing", async () => {
		const result = await run({ action: "ring" });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("unavailable");
		expect(result.error).toContain("cannot ring");
	});
});
