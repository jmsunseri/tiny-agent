import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const watch = require("../src/pkjs/lib/watch.js");

function respond(result) {
	const handlers = Pebble.listeners.appmessage || [];
	for (const handler of handlers)
		handler({ payload: { CommandResult: JSON.stringify(result) } });
}

beforeEach(() => {
	Pebble.sent = [];
	delete globalThis.__pebbleSend;
});

afterEach(() => {
	vi.useRealTimers();
	delete globalThis.__pebbleSend;
});

describe("watch command bridge", () => {
	it("sends a timer command and matches the result", async () => {
		const promise = new Promise(resolve => watch.set("timer", 1000, "pasta", "1 minute", resolve));
		const command = JSON.parse(Pebble.sent[0].Command);
		expect(command.action).toBe("set");
		expect(command.kind).toBe("timer");
		expect(command.target).toBe(1000);
		expect(command.title).toBe("pasta");
		expect(command.sub).toBe("1 minute");
		respond({ id: command.id, ok: true, data: { id: 42 } });
		const result = await promise;
		expect(result.ok).toBe(true);
		expect(result.data.id).toBe(42);
	});

	it("reports a disconnected watch", async () => {
		globalThis.__pebbleSend = (payload, success, failure) => failure("not connected");
		const result = await new Promise(resolve => watch.list("alarm", resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("The watch is not connected.");
	});

	it("times out when the watch does not answer", async () => {
		vi.useFakeTimers();
		const promise = new Promise(resolve => watch.list("timer", resolve));
		vi.advanceTimersByTime(3000);
		const result = await promise;
		expect(result.ok).toBe(false);
		expect(result.error).toBe("The watch did not answer.");
	});
});
