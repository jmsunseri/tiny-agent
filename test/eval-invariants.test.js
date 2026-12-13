import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { loadRegistry } from "../tools/eval/evals.mjs";
import { buildIndex, modelSlug } from "../tools/eval/bench-index.mjs";
import { EVAL_DIR, VERDICTS } from "../tools/eval/result.mjs";

const registry = loadRegistry();
const evalIds = new Set(registry.evals.map(entry => entry.id));
const benchIds = new Set(registry.evals.filter(entry => entry.bench).map(entry => entry.id));

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function walk(dir) {
	if (!fs.existsSync(dir)) return [];
	const out = [];
	for (const name of fs.readdirSync(dir).sort()) {
		const full = path.join(dir, name);
		if (fs.statSync(full).isDirectory()) out.push(...walk(full));
		else out.push(full);
	}
	return out;
}

describe("committed eval data", () => {
	it("has a result file for no eval outside the registry", () => {
		for (const file of walk(path.join(EVAL_DIR, "results"))) {
			expect(file.endsWith(".json"), file).toBe(true);
			const id = path.basename(file, ".json");
			expect(evalIds.has(id), id + " is not in the registry").toBe(true);
		}
	});

	it("gives every result case a verdict and a unique id", () => {
		for (const entry of registry.evals) {
			const file = path.join(EVAL_DIR, "results", entry.id + ".json");
			if (!fs.existsSync(file)) continue;
			const result = readJson(file);
			expect(result.eval, file).toBe(entry.id);
			const ids = result.cases.map(item => item.id);
			expect(new Set(ids).size, entry.id + " has duplicate case ids").toBe(ids.length);
			for (const item of result.cases) {
				expect(VERDICTS, entry.id + "/" + item.id).toContain(item.verdict);
				expect(item.hash, entry.id + "/" + item.id).toBeTruthy();
			}
		}
	});

	it("has a fixture for no eval outside the registry", () => {
		for (const file of walk(path.join(EVAL_DIR, "fixtures"))) {
			expect(file.endsWith(".json"), file).toBe(true);
			expect(evalIds.has(path.basename(file, ".json")), file).toBe(true);
		}
	});

	it("keeps every bench cell in its model directory for a bench eval", () => {
		for (const file of walk(path.join(EVAL_DIR, "bench"))) {
			const relative = path.relative(path.join(EVAL_DIR, "bench"), file);
			if (relative === "index.json") continue;
			const parts = relative.split(path.sep);
			expect(parts, file).toHaveLength(2);
			const [slug, filename] = parts;
			const evalId = filename.endsWith(".json") ? filename.slice(0, -".json".length) : filename;
			expect(benchIds.has(evalId), file).toBe(true);
			const cell = readJson(file);
			expect(modelSlug(cell.model), file).toBe(slug);
			expect(cell.eval, file).toBe(evalId);
		}
	});
});

describe("bench index", () => {
	it("matches a fresh rebuild", () => {
		const committed = readJson(path.join(EVAL_DIR, "bench", "index.json"));
		expect(buildIndex()).toEqual(committed);
	});

	it("lists every cell file exactly once", () => {
		const index = readJson(path.join(EVAL_DIR, "bench", "index.json"));
		const files = walk(path.join(EVAL_DIR, "bench"))
			.filter(file => path.basename(file) !== "index.json")
			.map(file => path.relative(EVAL_DIR, file))
			.sort();
		const listed = index.cells.map(cell => cell.path).sort();
		expect(listed).toEqual(files);
	});
});
