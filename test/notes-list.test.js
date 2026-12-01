import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { notesListComponent } = require("../src/pkjs/lib/notes-list.js");

function element(tag) {
	const node = {
		tagName: tag,
		children: [],
		className: "",
		textContent: "",
		innerHTML: "",
		attributes: {},
		appendChild(child) {
			this.children.push(child);
			return child;
		},
		setAttribute(name, value) {
			this.attributes[name] = value;
		},
		addEventListener() {},
		querySelector(selector) {
			const wanted = selector.replace(/^\./, "");
			if (this.className === wanted)
				return this;
			for (const child of this.children) {
				const found = child.querySelector(selector);
				if (found)
					return found;
			}
			return null;
		},
	};
	node.classList = {
		values: new Set(),
		add(value) { this.values.add(value); },
		remove(value) { this.values.delete(value); },
		contains(value) { return this.values.has(value); },
	};
	return node;
}

function mount(notes, stats) {
	const root = element("div");
	const capacity = element("div");
	capacity.className = "notes-capacity";
	const rows = element("div");
	rows.className = "notes-rows";
	const footer = element("div");
	footer.className = "notes-footer";
	root.appendChild(capacity);
	root.appendChild(rows);
	root.appendChild(footer);
	notesListComponent.initialize.call({
		$element: [root],
		config: { notes, stats: stats || { count: notes.length, maxNotes: 200 } },
	});
	return { root, capacity, rows, footer };
}

beforeEach(() => {
	globalThis.document = { createElement: element };
});

afterEach(() => {
	delete globalThis.document;
});

describe("Clay notes list", () => {
	it("renders a title, prose and list items", () => {
		const { rows } = mount([
			{
				id: "a",
				title: "Groceries",
				content: "For dinner",
				items: ["milk", "eggs"],
				createdAt: 1,
				updatedAt: 2,
			},
		]);
		const details = rows.children[0];
		const heading = details.children[0].children[0];
		const body = details.children[1];
		expect(heading.children.map(child => child.textContent)).toContain("Groceries");
		expect(heading.children.map(child => child.textContent)).toContain("For dinner");
		expect(body.children.map(child => child.className)).toContain("note-text");
		const list = body.children.find(child => child.className === "note-items");
		expect(list.children.map(item => item.textContent)).toEqual(["milk", "eggs"]);
	});

	it("falls back to the item preview when a note has no title", () => {
		const { rows } = mount([
			{ id: "b", title: "", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		const heading = rows.children[0].children[0].children[0];
		expect(heading.children.map(child => child.textContent)).toContain("milk, eggs");
	});

	it("shows the note count and an empty state", () => {
		const { capacity, rows } = mount([], { count: 0, maxNotes: 200 });
		expect(capacity.innerHTML).toContain("0</strong> of 200 notes");
		expect(rows.children[0].className).toBe("notes-empty");
	});
});
