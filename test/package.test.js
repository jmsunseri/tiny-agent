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

	it("declares the attribution message key", () => {
		expect(pkg.pebble.messageKeys).toContain("Attribution");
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
