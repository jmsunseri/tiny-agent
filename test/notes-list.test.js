import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const { notesListComponent } = require("../src/pkjs/lib/notes-list.js");

function element(tag) {
	const node = {
		tagName: tag,
		children: [],
		className: "",
		textContent: "",
		innerHTML: "",
		value: "",
		disabled: false,
		style: {},
		attributes: {},
		listeners: {},
		appendChild(child) {
			this.children.push(child);
			return child;
		},
		removeChild(child) {
			const index = this.children.indexOf(child);
			if (index !== -1)
				this.children.splice(index, 1);
			return child;
		},
		focus() {},
		setAttribute(name, value) {
			this.attributes[name] = value;
		},
		addEventListener(name, handler) {
			this.listeners[name] = handler;
		},
		dispatch(name) {
			if (this.listeners[name])
				this.listeners[name]({ preventDefault() {}, stopPropagation() {} });
		},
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

function findAll(node, className, out = []) {
	if (node.className && node.className.split(" ").includes(className))
		out.push(node);
	for (const child of node.children)
		findAll(child, className, out);
	return out;
}

function savedValue(root) {
	return JSON.parse(notesListComponent.manipulator.get.call({ $element: [root] }));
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
		expect(list.children.map(item => item.children[0].textContent)).toEqual(["milk", "eggs"]);
	});

	it("renders items without delete controls in read view", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		const list = root.querySelector(".note-items");
		expect(list.children[0].children).toHaveLength(1);
		expect(list.children[0].children[0].textContent).toBe("milk");
		expect(findAll(root, "note-item-delete")).toEqual([]);
		expect(findAll(root, "note-delete")).toEqual([]);
		expect(savedValue(root)).toEqual({ notes: [], items: [], edits: [] });
	});

	it("marks a note for deletion from the editor and can unmark it", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk"], createdAt: 1, updatedAt: 1 },
			{ id: "b", title: "Car service", content: "Friday", items: [], createdAt: 1, updatedAt: 1 },
		]);
		const first = root.querySelector(".note");
		root.querySelector(".note-edit-button").dispatch("click");
		root.querySelector(".note-edit-delete").dispatch("click");

		expect(first.classList.contains("pending")).toBe(true);
		expect(first.classList.contains("editing")).toBe(false);
		expect(savedValue(root)).toEqual({ notes: ["a"], items: [], edits: [] });

		root.querySelector(".note-edit-button").dispatch("click");
		const keep = root.querySelector(".note-edit-delete");
		expect(keep.textContent).toBe("Keep");
		keep.dispatch("click");

		expect(first.classList.contains("pending")).toBe(false);
		expect(savedValue(root)).toEqual({ notes: [], items: [], edits: [] });
	});

	it("restores pending removals from a saved value", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		notesListComponent.manipulator.set.call({ $element: [root] }, JSON.stringify({
			notes: [],
			items: [{ id: "a", items: ["eggs"] }],
		}));
		expect(root.querySelector(".note").classList.contains("pending")).toBe(false);
		const items = root.querySelector(".note-items");
		expect(items.children[0].classList.contains("pending")).toBe(false);
		expect(items.children[1].classList.contains("pending")).toBe(true);
		expect(savedValue(root)).toEqual({
			notes: [],
			items: [{ id: "a", items: ["eggs"] }],
			edits: [],
		});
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

	it("seeds edit mode from the note and stages changes on Done", () => {
		const { root, capacity } = mount([
			{ id: "a", title: "Groceries", content: "For dinner", items: ["milk", "eggs"], createdAt: 1, updatedAt: 2 },
		]);
		const details = root.querySelector(".note");
		expect(findAll(root, "note-edited-badge")[0].textContent).toBe("Edited — tap Save to apply");
		expect(findAll(root, "note-edited-badge")[0].classList.contains("show")).toBe(false);
		root.querySelector(".note-edit-button").dispatch("click");
		expect(details.classList.contains("editing")).toBe(true);
		const titleInput = root.querySelector(".note-edit-title");
		const contentInput = root.querySelector(".note-edit-content");
		expect(titleInput.value).toBe("Groceries");
		expect(contentInput.value).toBe("For dinner");
		titleInput.value = "Shopping";
		contentInput.value = "For Friday";
		findAll(root, "note-edit-item-input")[0].value = "oat milk";

		root.querySelector(".note-edit-done").dispatch("click");
		expect(details.classList.contains("editing")).toBe(false);
		expect(findAll(root, "note-edited-badge")[0].classList.contains("show")).toBe(true);
		expect(savedValue(root)).toEqual({
			notes: [],
			items: [],
			edits: [{ id: "a", title: "Shopping", content: "For Friday", items: ["oat milk", "eggs"] }],
		});
		expect(root.querySelector(".note-title").textContent).toBe("Shopping");
		expect(root.querySelector(".note-text").textContent).toBe("For Friday");
		expect(capacity.innerHTML).toContain("1 note edited");
	});

	it("reorders items by dragging the handle and adds an item with Enter", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		root.querySelector(".note-edit-button").dispatch("click");
		const handle = findAll(root, "note-edit-drag")[0];
		const dragEvent = y => ({ clientY: y, pointerId: 1, preventDefault() {}, stopPropagation() {} });
		handle.listeners.pointerdown(dragEvent(0));
		handle.listeners.pointermove(dragEvent(90));
		handle.listeners.pointerup(dragEvent(90));
		const newItem = root.querySelector(".note-edit-new-item");
		newItem.value = " bread ";
		newItem.listeners.keydown({ key: "Enter", preventDefault() {}, stopPropagation() {} });

		root.querySelector(".note-edit-done").dispatch("click");
		expect(savedValue(root).edits).toEqual([
			{ id: "a", title: "Groceries", content: "", items: ["eggs", "milk", "bread"] },
		]);
	});

	it("removes an item row in edit mode", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		root.querySelector(".note-edit-button").dispatch("click");
		findAll(root, "note-edit-item")[0].children[2].dispatch("click");

		root.querySelector(".note-edit-done").dispatch("click");
		expect(savedValue(root).edits).toEqual([
			{ id: "a", title: "Groceries", content: "", items: ["eggs"] },
		]);
	});

	it("Cancel discards edits and restores pending item removals", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		notesListComponent.manipulator.set.call({ $element: [root] }, JSON.stringify({
			notes: [],
			items: [{ id: "a", items: ["milk"] }],
			edits: [],
		}));
		expect(savedValue(root).items).toEqual([{ id: "a", items: ["milk"] }]);

		root.querySelector(".note-edit-button").dispatch("click");
		root.querySelector(".note-edit-title").value = "Changed";
		root.querySelector(".note-edit-cancel").dispatch("click");

		expect(root.querySelector(".note").classList.contains("editing")).toBe(false);
		expect(savedValue(root)).toEqual({
			notes: [],
			items: [{ id: "a", items: ["milk"] }],
			edits: [],
		});
	});

	it("blocks Done when the edited note would be empty", () => {
		const { root } = mount([
			{ id: "a", title: "Groceries", content: "For dinner", items: ["milk"], createdAt: 1, updatedAt: 1 },
		]);
		root.querySelector(".note-edit-button").dispatch("click");
		root.querySelector(".note-edit-title").value = "";
		root.querySelector(".note-edit-content").value = "";
		findAll(root, "note-edit-item-input")[0].value = "  ";

		root.querySelector(".note-edit-done").dispatch("click");
		expect(root.querySelector(".note").classList.contains("editing")).toBe(true);
		expect(root.querySelector(".note-edit-error").textContent).toContain("can't be empty");
		expect(savedValue(root).edits).toEqual([]);
	});

	it("edits one note at a time, committing the first when switching", () => {
		const { root, rows } = mount([
			{ id: "a", title: "First", content: "", items: [], createdAt: 1, updatedAt: 1 },
			{ id: "b", title: "Second", content: "", items: [], createdAt: 1, updatedAt: 1 },
		]);
		const buttons = findAll(root, "note-edit-button");
		buttons[0].dispatch("click");
		root.querySelector(".note-edit-title").value = "First edited";
		buttons[1].dispatch("click");

		expect(rows.children[0].classList.contains("editing")).toBe(false);
		expect(rows.children[1].classList.contains("editing")).toBe(true);
		expect(savedValue(root).edits).toEqual([
			{ id: "a", title: "First edited", content: "", items: [] },
		]);
	});

	it("restores staged edits from a saved value", () => {
		const { root, capacity } = mount([
			{ id: "a", title: "Groceries", content: "", items: ["milk"], createdAt: 1, updatedAt: 1 },
		]);
		notesListComponent.manipulator.set.call({ $element: [root] }, JSON.stringify({
			notes: [],
			items: [],
			edits: [{ id: "a", title: "Shopping", content: "Friday", items: ["bread"] }],
		}));
		expect(root.querySelector(".note-title").textContent).toBe("Shopping");
		expect(savedValue(root).edits).toEqual([
			{ id: "a", title: "Shopping", content: "Friday", items: ["bread"] },
		]);
		expect(capacity.innerHTML).toContain("1 note edited");
	});
});
