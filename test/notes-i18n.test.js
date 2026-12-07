import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const notes = require("../src/pkjs/lib/notes.js");
const noteTools = require("../src/pkjs/agent/tools/notes.js");

// Notes have to be reachable in every script the phone keyboard produces. The
// matcher is deterministic and dictionary-free, so these tests pin the
// behaviour that makes that possible: wide-script tokenising, full-width
// punctuation, and diacritic folding.
beforeEach(() => {
	notes.clear();
});

function run(tool, args, ctx) {
	return new Promise(resolve => tool.run(args, ctx || {}, resolve));
}

describe("notes in other scripts", () => {
	it("parses a Chinese heading and its enumerated list", () => {
		const note = notes.add("杂货：牛奶、鸡蛋、面包", true);
		expect(note.title).toBe("杂货");
		expect(note.items).toEqual(["牛奶", "鸡蛋", "面包"]);
	});

	it("parses full-width punctuation in a heading line", () => {
		const note = notes.add("杂货：\n・牛奶\n・鸡蛋", true);
		expect(note.title).toBe("杂货");
		expect(note.items).toEqual(["牛奶", "鸡蛋"]);
	});

	it("finds a Chinese note by its title", () => {
		const grocery = notes.add("杂货：牛奶、鸡蛋", true);
		notes.add("牙医：星期二下午三点", true);
		expect(notes.find("杂货").id).toBe(grocery.id);
		expect(notes.find("牙医").title).toBe("牙医");
	});

	it("matches a Chinese reference that carries filler words", () => {
		const grocery = notes.add({ title: "购物清单", items: ["牛奶"] }, true);
		expect(notes.find("我的购物清单").id).toBe(grocery.id);
		expect(notes.find("那个购物清单").id).toBe(grocery.id);
	});

	it("does not reach a Chinese title through its items", () => {
		notes.add("杂货：牛奶、鸡蛋", true);
		expect(notes.find("牛奶")).toBe(null);
	});

	it("matches an untitled Chinese note by its body", () => {
		const note = notes.add({ content: "买牛奶和鸡蛋" }, true);
		expect(notes.find("牛奶").id).toBe(note.id);
	});

	it("treats a Chinese reference to the note itself as generic", () => {
		const newest = notes.add("牙医：星期二", true);
		expect(notes.isGeneric("那个笔记")).toBe(true);
		expect(notes.isGeneric("笔记")).toBe(true);
		expect(notes.resolve("那个笔记").id).toBe(newest.id);
	});

	it("finds a Japanese and a Korean note by title", () => {
		const shopping = notes.add({ title: "買い物リスト", items: ["牛乳"] }, true);
		const korean = notes.add({ title: "장보기", items: ["우유"] }, true);
		expect(notes.find("買い物").id).toBe(shopping.id);
		expect(notes.find("장보기").id).toBe(korean.id);
	});

	it("splits a Japanese list on its middle dot", () => {
		const note = notes.add("買い物：牛乳・卵・パン", true);
		expect(note.title).toBe("買い物");
		expect(note.items).toEqual(["牛乳", "卵", "パン"]);
	});

	it("folds Latin diacritics onto their base letters", () => {
		const cafe = notes.add({ title: "Café", items: ["cortado"] }, true);
		expect(notes.find("cafe").id).toBe(cafe.id);
		expect(notes.find("Café").id).toBe(cafe.id);
		const munich = notes.add({ title: "München trip", items: [] }, true);
		expect(notes.find("munchen").id).toBe(munich.id);
	});

	it("keeps a Cyrillic title in one piece", () => {
		const note = notes.add({ title: "Молоко", items: [] }, true);
		expect(notes.find("молоко").id).toBe(note.id);
		expect(notes.find("grocery")).toBe(null);
	});

	it("dedupes and trims items written with full-width punctuation", () => {
		expect(notes.normalizeItems(["牛奶。", "牛奶"])).toEqual(["牛奶。"]);
		expect(notes.normalizeItems("牛奶，鸡蛋")).toEqual(["牛奶", "鸡蛋"]);
	});

	it("reads a Chinese note through the tool, not the newest note", () => {
		const grocery = notes.add("杂货：牛奶、鸡蛋", true);
		notes.add("车保养：周五换机油", true);
		return run(noteTools.getNotes, { find: "杂货" }).then(result => {
			expect(result.ok).toBe(true);
			expect(result.data.id).toBe(grocery.id);
			expect(result.text).toContain("牛奶");
		});
	});
});
