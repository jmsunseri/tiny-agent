import fs from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("app manifest", () => {
	it("declares the Index feed note and list permissions", () => {
		const notePermission = pkg.pebble.usesPermissions.find(entry => entry.name === "WriteIndexNotes");
		expect(notePermission).toMatchObject({ required: false });
		expect(notePermission.reason).toContain("Index feed");
		const listPermission = pkg.pebble.usesPermissions.find(entry => entry.name === "WriteIndexReminders");
		expect(listPermission).toMatchObject({ required: false });
		expect(listPermission.reason).toContain("Index feed");
	});
});
