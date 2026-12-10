import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";

function freshLocation() {
	const path = require.resolve("../src/pkjs/location.js");
	delete require.cache[path];
	return require(path);
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("location", () => {
	it("returns a fresh position", async () => {
		vi.stubGlobal("navigator", {
			geolocation: {
				getCurrentPosition(success) {
					success({ coords: { latitude: 25.033, longitude: 121.5654 } });
				},
			},
		});
		const location = freshLocation();
		const result = await new Promise(resolve => location.request((error, pos) => resolve({ error, pos })));
		expect(result.error).toBe(null);
		expect(result.pos).toEqual({ lat: 25.033, lon: 121.5654 });
		expect(location.isReady()).toBe(true);
	});

	it("reports a pending request until the fix settles", async () => {
		let succeed;
		vi.stubGlobal("navigator", {
			geolocation: {
				getCurrentPosition(success) {
					succeed = success;
				},
			},
		});
		const location = freshLocation();
		expect(location.isPending()).toBe(false);
		const pending = new Promise(resolve => location.request((error, pos) => resolve({ error, pos })));
		expect(location.isPending()).toBe(true);
		succeed({ coords: { latitude: 25.033, longitude: 121.5654 } });
		const result = await pending;
		expect(result.pos).toEqual({ lat: 25.033, lon: 121.5654 });
		expect(location.isPending()).toBe(false);
	});

	it("explains a denied permission", async () => {
		vi.stubGlobal("navigator", {
			geolocation: {
				getCurrentPosition(success, failure) {
					failure({ code: 1 });
				},
			},
		});
		const location = freshLocation();
		const result = await new Promise(resolve => location.request((error) => resolve(error)));
		expect(result.code).toBe(1);
		expect(result.message).toContain("Location permission was denied");
	});

	it("reports unavailable geolocation", async () => {
		vi.stubGlobal("navigator", {});
		const location = freshLocation();
		const result = await new Promise(resolve => location.request((error) => resolve(error)));
		expect(result.message).toBe("Location isn't available on this phone.");
	});
});
