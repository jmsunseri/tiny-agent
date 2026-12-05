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

	it("declares the Chat plugin action permission", () => {
		const permission = pkg.pebble.usesPermissions.find(entry =>
			entry.name === "InvokeAction" &&
			entry.plugin === "8197c57a-59c8-493e-9db1-eaab2988d010");
		expect(permission).toMatchObject({ required: false });
		expect(permission.reason).toContain("messages");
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
