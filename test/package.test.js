import fs from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("app manifest", () => {
	it("declares the Index feed note permission", () => {
		const permission = pkg.pebble.usesPermissions.find(entry => entry.name === "WriteIndexNotes");
		expect(permission).toMatchObject({ required: false });
		expect(permission.reason).toContain("Index feed");
	});
});
