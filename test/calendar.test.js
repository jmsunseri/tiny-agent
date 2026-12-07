import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const calendar = require("../src/pkjs/lib/calendar.js");

function instance(title, startMs, options) {
	const value = options || {};
	const endMs = value.endMs || startMs + 3600000;
	const properties = {
		name: { shortText: { text: title }, longText: { text: title } },
		starts_at: {
			timestamp: { value: Math.floor(startMs / 1000) },
			shortText: { text: "10:00 AM" },
		},
		ends_at: {
			timestamp: { value: Math.floor(endMs / 1000) },
			shortText: { text: "11:00 AM" },
		},
		all_day: { boolean: { value: !!value.allDay } },
		calendar: { shortText: { text: value.calendar || "Home" } },
	};
	if (value.location) {
		properties.location = { shortText: { text: value.location } };
	}
	return {
		instanceId: String(value.id || 0),
		properties,
	};
}

function envelope(instances) {
	return { pluginUuid: "calendar", instances };
}

beforeEach(() => {
	delete globalThis.Pebble.subscribeToSource;
});

afterEach(() => {
	delete globalThis.Pebble.subscribeToSource;
	vi.restoreAllMocks();
});

describe("calendar source", () => {
	it("reads calendar/event and unsubscribes after the first update", async () => {
		const unsubscribe = vi.fn();
		const subscribe = vi.fn(source => {
			expect(source.category).toBe("calendar");
			expect(source.item).toBe("event");
			expect(source.properties).toContain("starts_at");
			expect(source.properties).toContain("all_day");
			source.onData(envelope([instance("Dentist", Date.now())]));
			return { unsubscribe };
		});
		globalThis.Pebble.subscribeToSource = subscribe;
		const result = await new Promise(resolve => calendar.read(resolve));
		expect(result.ok).toBe(true);
		expect(result.events[0]).toMatchObject({ title: "Dentist", calendar: "Home" });
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("normalises only events with a readable start", () => {
		expect(calendar.normalize({ properties: {} })).toBe(null);
		const event = calendar.normalize(instance("Dentist", 1000));
		expect(event).toMatchObject({ title: "Dentist", start: 1000, calendar: "Home" });
	});

	it("reports a refused Calendar permission", async () => {
		globalThis.Pebble.subscribeToSource = vi.fn(source => {
			source.onError({ code: "PERMISSION_DENIED" });
			return { unsubscribe: vi.fn() };
		});
		const result = await new Promise(resolve => calendar.read(resolve));
		expect(result.ok).toBe(false);
		expect(result.code).toBe("PERMISSION_DENIED");
		expect(result.error).toContain("Allow Calendar");
	});

	it("fails clearly when the phone bridge is missing", async () => {
		const result = await new Promise(resolve => calendar.read(resolve));
		expect(result.ok).toBe(false);
		expect(result.code).toBe("PLUGIN_UNAVAILABLE");
	});
});
