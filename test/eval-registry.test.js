import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as cases from "../tools/eval/cases.mjs";
import * as notesCases from "../tools/eval/notes-cases.mjs";
import { loadRegistry, REGISTRY_PATH } from "../tools/eval/evals.mjs";

const registry = loadRegistry();
const LISTS = Object.assign({}, cases, notesCases);
const HERE = path.dirname(REGISTRY_PATH);
const REPO_ROOT = path.resolve(HERE, "..", "..");

describe("eval registry", () => {
	it("names every eval once", () => {
		const ids = registry.evals.map(entry => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("puts every eval on a line that exists", () => {
		const lines = new Set(registry.lines.map(line => line.id));
		for (const entry of registry.evals) {
			expect(lines.has(entry.line), entry.id + " → " + entry.line).toBe(true);
		}
	});

	it("names a line once and gives it a description", () => {
		const ids = registry.lines.map(line => line.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const line of registry.lines) {
			expect(line.title.length).toBeGreaterThan(0);
			expect(line.description.length).toBeGreaterThan(0);
		}
	});

	it("points every eval at a runner that exists", () => {
		for (const entry of registry.evals) {
			const runner = path.join(REPO_ROOT, "tools", "eval", entry.runner);
			expect(fs.existsSync(runner), entry.id + " → " + entry.runner).toBe(true);
			expect(Array.isArray(entry.args)).toBe(true);
		}
	});

	it("claims every case list in the tree", () => {
		const claimed = new Set(registry.evals.map(entry => entry.list).filter(Boolean));
		const exported = Object.keys(LISTS).filter(name => Array.isArray(LISTS[name]));
		expect(exported.length).toBeGreaterThan(0);
		for (const name of exported) {
			expect(claimed.has(name), name + " is not claimed by any eval").toBe(true);
		}
	});

	it("resolves every claimed list to unique case ids", () => {
		for (const entry of registry.evals) {
			if (!entry.list) continue;
			const list = LISTS[entry.list];
			expect(Array.isArray(list), entry.id + " → " + entry.list).toBe(true);
			const ids = list.map(item => item.id);
			expect(new Set(ids).size, entry.id + " has duplicate ids").toBe(ids.length);
		}
	});

	it("marks exactly the chat-model evals for the bench", () => {
		const bench = registry.evals.filter(entry => entry.bench).map(entry => entry.id).sort();
		expect(bench).toEqual([
			"calc", "context", "events", "multi", "notes-cleanup", "notes-conversations",
			"notes-edit", "web-chains", "web-followups", "web-questions",
		]);
	});
});
