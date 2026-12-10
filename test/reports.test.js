import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonReport, writeTextReport } from "../tools/eval/reports.mjs";

const dirs = [];

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-reports-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("eval report archives", () => {
	it("keeps a stable report name and moves the previous run into archive", () => {
		const dir = tempDir();
		const file = path.join(dir, "context-report.json");
		writeJsonReport(file, { run: 1 });
		writeJsonReport(file, { run: 2 });

		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ run: 2 });
		const archive = path.join(dir, "archive");
		const files = fs.readdirSync(archive);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/^context-report-.*Z\.json$/);
		expect(JSON.parse(fs.readFileSync(path.join(archive, files[0]), "utf8"))).toEqual({ run: 1 });
	});

	it("prunes archives to the newest five per family", () => {
		const dir = tempDir();
		const file = path.join(dir, "weather-report.json");
		for (let run = 1; run <= 8; run++) {
			writeJsonReport(file, { run });
		}
		const archive = path.join(dir, "archive");
		const files = fs.readdirSync(archive);
		expect(files).toHaveLength(5);
		const runs = files.map(name => JSON.parse(fs.readFileSync(path.join(archive, name), "utf8")).run);
		expect(runs.sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ run: 8 });
	});

	it("archives text reports too", () => {
		const dir = tempDir();
		const file = path.join(dir, "notes-report-model-low.md");
		writeTextReport(file, "first");
		writeTextReport(file, "second");

		expect(fs.readFileSync(file, "utf8")).toBe("second");
		const files = fs.readdirSync(path.join(dir, "archive"));
		expect(files).toHaveLength(1);
		expect(fs.readFileSync(path.join(dir, "archive", files[0]), "utf8")).toBe("first");
	});
});
