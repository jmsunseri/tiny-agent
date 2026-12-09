import fs from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("app manifest", () => {
	it("declares the Index feed, reminder and phone clock permissions", () => {
		const notePermission = pkg.pebble.usesPermissions.find(entry => entry.name === "WriteIndexNotes");
		expect(notePermission).toMatchObject({ required: false });
		expect(notePermission.reason).toContain("Index feed");
		const listPermission = pkg.pebble.usesPermissions.find(entry => entry.name === "WriteIndexReminders");
		expect(listPermission).toMatchObject({ required: false });
		expect(listPermission.reason).toContain("Index feed");
		expect(listPermission.reason).toContain("reminders");
		const clockPermission = pkg.pebble.usesPermissions.find(entry => entry.name === "SetIndexAlarms");
		expect(clockPermission).toMatchObject({ required: false });
		expect(clockPermission.reason).toContain("phone");
	});

	it("declares the Find My Phone permission", () => {
		const permission = pkg.pebble.usesPermissions.find(entry => entry.name === "FindMyPhone");
		expect(permission).toMatchObject({ required: false });
		expect(permission.reason).toContain("phone");
	});

	it("declares the Beeper (Index) action permissions", () => {
		const send = pkg.pebble.usesPermissions.find(entry => entry.name === "SendMessagesBeeper");
		expect(send).toMatchObject({ required: false });
		expect(send.reason).toContain("Beeper");
		const invoke = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "InvokeAction" &&
			entry.plugin === "00000000-0000-0000-0002-000000000002");
		expect(invoke).toMatchObject({ required: false });
		expect(invoke.reason).toContain("Beeper");
	});

	it("declares the smart-home plugin permissions", () => {
		const hue = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "HomeControl" &&
			entry.plugin === "6f9c1a44-3d1e-4b8a-9c2f-0d5e7a1b3c40");
		expect(hue).toMatchObject({ required: false });
		expect(hue.reason).toContain("Hue");

		const google = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "InvokeAction" &&
			entry.plugin === "d93ea4f2-6bb2-4f51-a766-29dbe481c170");
		expect(google).toMatchObject({ required: false });
		expect(google.reason).toContain("Google Home");

		const read = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "HomeRead" &&
			entry.plugin === "a74370b6-929c-4ec0-b7ee-2fc6fca8db57");
		expect(read).toMatchObject({ required: false });
		expect(read.reason).toContain("Home Assistant");

		const control = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "HomeControl" &&
			entry.plugin === "a74370b6-929c-4ec0-b7ee-2fc6fca8db57");
		expect(control).toMatchObject({ required: false });
		expect(control.reason).toContain("Home Assistant");
	});

	it("declares the attribution message key", () => {
		expect(pkg.pebble.messageKeys).toContain("Attribution");
	});

	it("declares the watch dialog message keys", () => {
		expect(pkg.pebble.messageKeys).toContain("Action");
		expect(pkg.pebble.messageKeys).toContain("ActionResult");
	});

	it("declares the request cancellation key", () => {
		expect(pkg.pebble.messageKeys).toContain("Cancel");
	});

	it("discloses the alpha location-services use of location and internet", () => {
		const location = pkg.pebble.usesPermissions.find(entry => entry.name === "Location");
		expect(location.reason).toContain("location services");
		expect(location.reason).toContain("where you are");
		expect(location.reason).toContain("directions");
		const internet = pkg.pebble.usesPermissions.find(entry => entry.name === "Internet");
		expect(internet.reason).toContain("nearby");
		expect(internet.reason).toContain("directions");
	});
});
