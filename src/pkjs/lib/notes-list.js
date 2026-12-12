/*
 * Clay Notes list.
 *
 * A custom Clay component so the list can expand in place, mark notes or
 * individual list items for deletion, and stage manual edits from a
 * per-note edit mode (one note at a time; Done commits the values in the
 * page, Cancel reverts them) without a round trip. Everything is only
 * queued here: the phone applies deletions, item removals, and edits when
 * the user taps Save, because Clay has no other channel back from the
 * config page.
 *
 * The component and its helpers are serialized into the config page, so keep
 * everything self-contained.
 */

const notesListComponent = {
	name: "notes-list",
	template: '<div class="component component-notes">' +
		'<div class="notes-capacity"></div>' +
		'<div class="notes-rows"></div>' +
		'<div class="notes-footer"></div>' +
		'</div>',
	style: [
		".component.component-notes { padding-top: 0.7rem; }",
		".notes-capacity { color: #b8b8b8; font-size: 0.8rem; line-height: 1.3rem; padding: 0 0.75rem 0.35rem; }",
		".notes-capacity strong { color: #ffffff; font-weight: 600; }",
		".notes-rows { padding: 0 0.75rem; }",
		".notes-empty { color: #b8b8b8; font-size: 0.9rem; line-height: 1.35rem; padding: 0.35rem 0; }",
		".note { background: #414141; border-radius: 0.25rem; margin-bottom: 0.45rem; overflow: hidden; }",
		".note summary { cursor: pointer; display: flex; align-items: flex-start; list-style: none; padding: 0.5rem 0.6rem; }",
		".note summary::-webkit-details-marker { display: none; }",
		".note-heading { flex: 1 1 auto; min-width: 0; }",
		".note summary::after { content: ''; flex: 0 0 auto; width: 0.5rem; height: 0.5rem; margin: 0.35rem 0.1rem 0 0.6rem; border-right: 2px solid #ff4700; border-bottom: 2px solid #ff4700; transform: rotate(-45deg); transition: transform 150ms ease; }",
		".note[open] summary::after { transform: rotate(45deg); }",
		".note-time { color: #b8b8b8; display: block; font-size: 0.72rem; letter-spacing: 0.02em; margin-bottom: 0.2rem; text-transform: uppercase; }",
		".note-title { color: #ffffff; display: block; font-size: 0.95rem; font-weight: 600; line-height: 1.25rem; overflow-wrap: anywhere; }",
		".note-preview { color: #b8b8b8; display: block; font-size: 0.85rem; line-height: 1.25rem; overflow: hidden; }",
		".note[open] .note-preview { display: none; }",
		".note-body { border-top: 1px solid #5a5a5a; padding: 0.55rem 0.6rem 0.6rem; }",
		".note-text { color: #ffffff; font-size: 0.9rem; line-height: 1.35rem; white-space: pre-wrap; word-break: break-word; }",
		".note-text + .note-items { margin-top: 0.45rem; }",
		".note-items { color: #ffffff; font-size: 0.9rem; line-height: 1.35rem; list-style: none; margin: 0; padding-left: 0; }",
		".note-item { display: flex; align-items: flex-start; margin: 0; overflow-wrap: anywhere; }",
		".note-item::before { color: #ff4700; content: '\\2022'; flex: 0 0 auto; margin-right: 0.4rem; }",
		".note-item-text { flex: 1 1 auto; min-width: 0; }",
		".note-item + .note-item { margin-top: 0.15rem; }",
		".note-item.pending .note-item-text { color: #9a9a9a; text-decoration: line-through; }",
		".note-meta { color: #b8b8b8; font-size: 0.72rem; margin-top: 0.4rem; }",
		".note-actions { margin-top: 0.5rem; }",
		".note.pending { outline: 1px solid #ff4700; }",
		".note.pending .note-title { color: #9a9a9a; text-decoration: line-through; }",
		".note.pending .note-preview { color: #9a9a9a; text-decoration: line-through; }",
		".note.pending .note-text { color: #9a9a9a; }",
		".note.pending .note-items { color: #9a9a9a; }",
		".note.pending .note-item::before { color: #9a9a9a; }",
		".note-pending { color: #ff4700; display: none; font-size: 0.72rem; font-weight: 600; margin-top: 0.4rem; }",
		".note-pending-badge { background: #993d19; border-radius: 0.2rem; color: #ffffff; display: none; font-size: 0.65rem; letter-spacing: 0.03em; margin-top: 0.3rem; padding: 0.15rem 0.35rem; text-transform: uppercase; }",
		".note.pending .note-pending-badge { display: inline-block; }",
		".note-edited-badge { background: #ff4700; border-radius: 0.2rem; color: #ffffff; display: none; font-size: 0.65rem; font-weight: 600; letter-spacing: 0.03em; margin-top: 0.3rem; padding: 0.15rem 0.35rem; text-transform: uppercase; }",
		".note-edited-badge.show { display: inline-block; }",
		".note.pending .note-pending { display: block; }",
		".note-edited { color: #ff4700; display: none; font-size: 0.72rem; font-weight: 600; margin-top: 0.4rem; }",
		".note-edited.show { display: block; }",
		".note-text-empty, .note-items-empty, .note-meta-empty { display: none; }",
		".note-edit-button { background: #5a5a5a; border: 0; border-radius: 0.25rem; color: #ffffff; font-size: 0.72rem; letter-spacing: 0.03em; margin-right: 0.4rem; min-width: 0; padding: 0.35rem 0.6rem; text-transform: uppercase; }",
		".note-edit-button[disabled] { color: #9a9a9a; }",
		".note-edit { display: none; }",
		".note.editing .note-edit { display: block; }",
		".note.editing .note-text, .note.editing .note-items { display: none; }",
		".note-edit-title, .note-edit-content, .note-edit-item-input, .note-edit-new-item { background: #2b2b2b; border: 1px solid #7a7a7a; border-radius: 0.25rem; box-sizing: border-box; color: #ffffff; font-size: 0.9rem; padding: 0.35rem 0.45rem; width: 100%; }",
		".note-edit-content { line-height: 1.35rem; margin-top: 0.4rem; min-height: 4.5rem; resize: vertical; }",
		".note-edit-items { list-style: none; margin: 0.45rem 0 0; padding: 0; }",
		".note-edit-item { display: flex; align-items: center; margin: 0 0 0.3rem; }",
		".note-edit-item-input { flex: 1 1 auto; min-width: 0; }",
		".note-edit-drag { align-items: center; align-self: stretch; background: transparent; border: 1px solid #7a7a7a; border-radius: 0.25rem; cursor: grab; display: flex; flex: 0 0 auto; flex-direction: column; justify-content: center; margin-right: 0.4rem; padding: 0.3rem 0.45rem; touch-action: none; user-select: none; -webkit-user-select: none; }",
		".note-edit-drag span { background: #9a9a9a; display: block; height: 2px; margin: 1px 0; width: 14px; }",
		".note-edit-item.dragging { position: relative; z-index: 2; }",
		".note-edit-item.dragging .note-edit-item-input { background: #3a3a3a; }",
		".note-edit-item .note-edit-item-delete, .note-edit-add-btn { background: transparent; border: 1px solid #7a7a7a; border-radius: 0.2rem; color: #d8d8d8; flex: 0 0 auto; font-size: 0.72rem; line-height: 1.2; margin-left: 0.4rem; min-width: 0; padding: 0.2rem 0.45rem; }",
		".note.editing .note-actions { display: none; }",
		".note-edit-add-row { display: flex; margin-top: 0.45rem; }",
		".note-edit-add-row .note-edit-new-item { flex: 1 1 auto; min-width: 0; }",
		".note-edit-count { color: #b8b8b8; font-size: 0.72rem; margin-top: 0.4rem; }",
		".note-edit-count.over { color: #ff4700; font-weight: 600; }",
		".note-edit-error { color: #ff4700; display: none; font-size: 0.8rem; font-weight: 600; margin-top: 0.3rem; }",
		".note-edit-error.show { display: block; }",
		".note-edit-actions { align-items: center; display: flex; gap: 0.4rem; margin-top: 0.5rem; }",
		".note-edit-actions .note-edit-delete { background: transparent; border: 1px solid #993d19; border-radius: 0.25rem; color: #ff7a59; font-size: 0.72rem; letter-spacing: 0.03em; line-height: 1.3; margin-left: auto; margin-right: 0; min-width: 0; padding: 0.35rem 0.6rem; text-transform: uppercase; }",
		".note-edit-actions .note-edit-done { background: #993d19; border: 0; border-radius: 0.25rem; color: #ffffff; font-size: 0.72rem; letter-spacing: 0.03em; line-height: 1.3; margin: 0; min-width: 0; padding: 0.35rem 0.6rem; text-transform: uppercase; }",
		".note-edit-actions .note-edit-cancel { background: transparent; border: 1px solid #7a7a7a; border-radius: 0.25rem; color: #d8d8d8; font-size: 0.72rem; letter-spacing: 0.03em; line-height: 1.3; margin: 0; min-width: 0; padding: 0.35rem 0.6rem; text-transform: uppercase; }",
		".notes-footer { color: #b8b8b8; font-size: 0.78rem; line-height: 1.3rem; padding: 0.15rem 0.75rem 0.35rem; }",
	].join("\n"),
	manipulator: {
		get: function() {
			var root = this.$element[0];
			function pendingGroups() {
				var itemPending = root.__taItemPending || {};
				var items = [];
				for (var id in itemPending) {
					if (!Object.prototype.hasOwnProperty.call(itemPending, id))
						continue;
					if (itemPending[id] && itemPending[id].length)
						items.push({ id: id, items: itemPending[id].slice() });
				}
				return items;
			}
			function editEntry(id, edit) {
				return {
					id: id,
					title: String(edit.title || ""),
					content: String(edit.content || ""),
					items: edit.items ? edit.items.slice() : [],
				};
			}
			function editEntries() {
				var editMap = root.__taEdits || {};
				var edits = [];
				for (var id in editMap) {
					if (Object.prototype.hasOwnProperty.call(editMap, id) && editMap[id])
						edits.push(editEntry(id, editMap[id]));
				}
				return edits;
			}
			var pending = root.__taPending || {};
			return JSON.stringify({ notes: Object.keys(pending), items: pendingGroups(), edits: editEntries() });
		},
		set: function(value) {
			var root = this.$element[0];
			function cleanItems(list) {
				var source = Object.prototype.toString.call(list) === "[object Array]" ? list : [];
				var out = [];
				for (var i = 0; i < source.length; i++) {
					if (typeof source[i] === "string")
						out.push(source[i]);
				}
				return out;
			}
			function parseEdit(group) {
				if (!group || typeof group.id !== "string" || !group.id)
					return null;
				return {
					id: group.id,
					title: typeof group.title === "string" ? group.title : "",
					content: typeof group.content === "string" ? group.content : "",
					items: cleanItems(group.items),
				};
			}
			function parsedEdits(groups) {
				var source = Object.prototype.toString.call(groups) === "[object Array]" ? groups : [];
				var edits = {};
				for (var i = 0; i < source.length; i++) {
					var edit = parseEdit(source[i]);
					if (edit)
						edits[edit.id] = edit;
				}
				return edits;
			}
			var pending = {};
			var itemPending = {};
			var edits = {};
			var data = value;
			if (typeof value === "string" && value) {
				try {
					data = JSON.parse(value);
				}
				catch (error) {
					data = [];
				}
			}
			if (Object.prototype.toString.call(data) === "[object Array]") {
				for (var i = 0; i < data.length; i++) {
					if (typeof data[i] === "string" && data[i])
						pending[data[i]] = true;
				}
			}
			else if (data && typeof data === "object") {
				var ids = Object.prototype.toString.call(data.notes) === "[object Array]" ? data.notes : [];
				for (var n = 0; n < ids.length; n++) {
					if (typeof ids[n] === "string" && ids[n])
						pending[ids[n]] = true;
				}
				var groups = Object.prototype.toString.call(data.items) === "[object Array]" ? data.items : [];
				for (var g = 0; g < groups.length; g++) {
					var group = groups[g];
					if (!group || typeof group.id !== "string" || !group.id ||
						Object.prototype.toString.call(group.items) !== "[object Array]")
						continue;
					var items = [];
					for (var j = 0; j < group.items.length; j++) {
						if (typeof group.items[j] === "string" && group.items[j] &&
							items.indexOf(group.items[j]) === -1)
							items.push(group.items[j]);
					}
					if (items.length)
						itemPending[group.id] = items;
				}
				edits = parsedEdits(data.edits);
			}
			root.__taPending = pending;
			root.__taItemPending = itemPending;
			root.__taEdits = edits;
			if (root.__taSync)
				root.__taSync();
			return this;
		},
		// Clay's tab helper calls hide()/show() on every grouped item. These are
		// per-component manipulator methods, not automatic ClayItem methods, so a
		// custom component must provide them or the first tab switch throws.
		hide: function() {
			var element = this.$element[0];
			if (element.classList.contains("hide"))
				return this;
			element.classList.add("hide");
			return this.trigger("hide");
		},
		show: function() {
			var element = this.$element[0];
			if (!element.classList.contains("hide"))
				return this;
			element.classList.remove("hide");
			return this.trigger("show");
		},
	},
	defaults: {
		notes: [],
		stats: {},
		defaultValue: "",
	},
	initialize: function() {
		var root = this.$element[0];
		var notes = (this.config && this.config.notes) || [];
		var stats = (this.config && this.config.stats) || {};
		// Mirrors of the store caps in lib/notes.js; the phone re-validates
		// and clamps, these only keep the editor honest while typing.
		var MAX_TITLE_CHARS = 80;
		var MAX_ITEM_CHARS = 800;
		var MAX_NOTE_CHARS = 2000;
		root.__taPending = {};
		root.__taItemPending = {};
		root.__taEdits = {};
		root.__taRows = {};
		var editingId = null;
		var dragState = null;

		function preview(text, limit) {
			var flat = String(text == null ? "" : text).replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
			if (flat.length > limit)
				return flat.substring(0, limit - 3) + "...";
			return flat;
		}

		function when(value) {
			var date = new Date(value);
			if (isNaN(date.getTime()))
				return "";
			var options = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
			if (date.getFullYear() !== (new Date()).getFullYear())
				options.year = "numeric";
			try {
				return date.toLocaleString(undefined, options);
			}
			catch (error) {
				return date.toString();
			}
		}

		function itemsOf(note) {
			return Object.prototype.toString.call(note.items) === "[object Array]" ?
				note.items : [];
		}

		function titleOf(note) {
			return String(note.title || "").replace(/^\s+|\s+$/g, "");
		}

		function labelOf(note) {
			var title = titleOf(note);
			if (title)
				return title;
			var content = String(note.content || "").replace(/^\s+|\s+$/g, "");
			if (content)
				return preview(content, 140);
			var items = itemsOf(note);
			if (items.length)
				return preview(items.join(", "), 140);
			return preview(String(note.text || ""), 140);
		}

		function summaryOf(note) {
			if (!titleOf(note))
				return "";
			var content = String(note.content || "").replace(/^\s+|\s+$/g, "");
			if (content)
				return preview(content, 140);
			var items = itemsOf(note);
			if (items.length)
				return items.length + (items.length === 1 ? " item" : " items");
			return preview(String(note.text || ""), 140);
		}

		function trimText(value) {
			return String(value == null ? "" : value).trim();
		}

		function arraysEqual(a, b) {
			if (a.length !== b.length)
				return false;
			for (var i = 0; i < a.length; i++) {
				if (a[i] !== b[i])
					return false;
			}
			return true;
		}

		function copyEdit(value) {
			return { title: value.title, content: value.content, items: value.items.slice() };
		}

		function sameEditValue(a, b) {
			return a.title === b.title && a.content === b.content && arraysEqual(a.items, b.items);
		}

		function isEmptyEdit(value) {
			return !value.title && !value.content && !value.items.length;
		}

		function editLength(value) {
			var lines = value.items.length;
			if (value.title)
				lines += 1;
			if (value.content)
				lines += 1;
			var total = value.title.length + value.content.length;
			for (var i = 0; i < value.items.length; i++)
				total += value.items[i].length;
			return total + lines;
		}

		function hasEdit(id) {
			var edits = root.__taEdits || {};
			return !!edits[id];
		}

		function editValueOf(row) {
			var edits = root.__taEdits || {};
			return copyEdit(edits[row.id] || row.original);
		}

		function originalOf(note) {
			var items = [];
			var source = itemsOf(note);
			for (var i = 0; i < source.length; i++)
				items.push(String(source[i]));
			return { title: titleOf(note), content: trimText(note.content), items: items };
		}

		function countPending() {
			return Object.keys(root.__taPending || {}).length;
		}

		function countEdits() {
			var edits = root.__taEdits || {};
			var total = 0;
			for (var id in edits) {
				if (Object.prototype.hasOwnProperty.call(edits, id) && edits[id])
					total += 1;
			}
			return total;
		}

		function pendingItems(id) {
			return root.__taItemPending[id] || [];
		}

		function countPendingItems() {
			var total = 0;
			for (var id in root.__taItemPending) {
				if (Object.prototype.hasOwnProperty.call(root.__taItemPending, id))
					total += root.__taItemPending[id].length;
			}
			return total;
		}

		function deletionSuffix(pending) {
			return pending ? " &middot; " + pending + " pending deletion" : "";
		}

		function itemSuffix(items) {
			return items ? " &middot; " + items + (items === 1 ? " item" : " items") + " pending removal" : "";
		}

		function editSuffix(edited) {
			return edited ? " &middot; " + edited + (edited === 1 ? " note" : " notes") + " edited" : "";
		}

		function renderCapacity() {
			var target = root.querySelector(".notes-capacity");
			if (!target)
				return;
			var pending = countPending();
			var total = Math.max(0, (Number(stats.count) || 0) - pending);
			var text = "<strong>" + total + "</strong> of " + (stats.maxNotes || 200) + " notes";
			target.innerHTML = text + deletionSuffix(pending) + itemSuffix(countPendingItems()) + editSuffix(countEdits());
		}

		function clearElement(element) {
			while (element.children && element.children.length)
				element.removeChild(element.children[0]);
		}

		function makeButton(className, text, label, handler) {
			var button = document.createElement("button");
			button.type = "button";
			button.className = className;
			button.textContent = text;
			button.setAttribute("aria-label", label);
			button.addEventListener("click", handler);
			return button;
		}

		function makeInput(className, placeholder, maxLength, label) {
			var input = document.createElement("input");
			input.type = "text";
			input.className = className;
			input.setAttribute("placeholder", placeholder);
			input.setAttribute("maxlength", String(maxLength));
			input.setAttribute("aria-label", label);
			return input;
		}

		function buildReadItem(row, text) {
			var item = document.createElement("li");
			item.className = "note-item";
			var itemText = document.createElement("span");
			itemText.className = "note-item-text";
			itemText.textContent = text;
			item.appendChild(itemText);
			return { element: item, text: text };
		}

		function buildReadItems(row, items) {
			clearElement(row.itemsListEl);
			row.items = [];
			for (var i = 0; i < items.length; i++) {
				var entry = buildReadItem(row, String(items[i]));
				row.itemsListEl.appendChild(entry.element);
				row.items.push(entry);
			}
		}

		function itemTexts(row) {
			var out = [];
			for (var i = 0; i < row.items.length; i++)
				out.push(row.items[i].text);
			return out;
		}

		function syncReadItems(row, items) {
			if (arraysEqual(itemTexts(row), items))
				return;
			buildReadItems(row, items);
		}

		function syncText(row, value) {
			row.textEl.textContent = value.content;
			row.textEl.classList[value.content ? "remove" : "add"]("note-text-empty");
		}

		function showTaken(row) {
			return row.editedFlag || hasEdit(row.id);
		}

		function metaText(row, value) {
			var parts = [];
			if (showTaken(row))
				parts.push("Taken " + when(row.createdAt));
			if (value.items.length)
				parts.push(value.items.length + (value.items.length === 1 ? " item" : " items"));
			return parts.join(" · ");
		}

		function syncMeta(row, value) {
			row.metaEl.textContent = metaText(row, value);
			row.metaEl.classList[row.metaEl.textContent ? "remove" : "add"]("note-meta-empty");
		}

		function syncItemsEmpty(row, value) {
			row.itemsListEl.classList[value.items.length ? "remove" : "add"]("note-items-empty");
		}

		function syncReadView(row) {
			var value = editValueOf(row);
			row.titleEl.textContent = labelOf(value);
			row.subtitleEl.textContent = summaryOf(value);
			syncText(row, value);
			syncReadItems(row, value.items);
			syncItemsEmpty(row, value);
			syncMeta(row, value);
		}

		function syncEditBadge(row) {
			var toggle = hasEdit(row.id) ? "add" : "remove";
			row.editedEl.classList[toggle]("show");
			row.editedBadgeEl.classList[toggle]("show");
		}

		function syncEditButton(row) {
			row.editButton.textContent = "Edit";
			row.editButton.disabled = false;
		}

		function syncEditorDelete(row) {
			var pending = !!root.__taPending[row.id];
			row.editorDeleteButton.textContent = pending ? "Keep" : "Delete";
			row.editorDeleteButton.setAttribute("aria-label", pending ? "Keep note" : "Delete note");
		}

		function syncRow(id) {
			var row = root.__taRows[id];
			if (!row)
				return;
			var pending = !!root.__taPending[id];
			row.details.classList[pending ? "add" : "remove"]("pending");
			var removed = pendingItems(id);
			for (var i = 0; row.items && i < row.items.length; i++) {
				var entry = row.items[i];
				var itemPending = removed.indexOf(entry.text) !== -1;
				entry.element.classList[itemPending ? "add" : "remove"]("pending");
			}
			if (editingId !== id)
				syncReadView(row);
			syncEditBadge(row);
			syncEditButton(row);
			syncEditorDelete(row);
		}

		function readEditItemValues(row) {
			var out = [];
			for (var i = 0; i < row.editItemRows.length; i++)
				out.push(trimText(row.editItemRows[i].input.value));
			return out;
		}

		function nonEmpty(values) {
			var out = [];
			for (var i = 0; i < values.length; i++) {
				if (values[i])
					out.push(values[i]);
			}
			return out;
		}

		function readEditValues(row) {
			return {
				title: trimText(row.titleInput.value),
				content: trimText(row.contentInput.value),
				items: nonEmpty(readEditItemValues(row)),
			};
		}

		function hideEditError(row) {
			row.errorEl.textContent = "";
			row.errorEl.classList.remove("show");
		}

		function showEditError(row, message) {
			row.errorEl.textContent = message;
			row.errorEl.classList.add("show");
		}

		function refreshEditInfo(row) {
			var used = editLength(readEditValues(row));
			row.countEl.textContent = used + " of " + MAX_NOTE_CHARS + " characters";
			row.countEl.classList[used > MAX_NOTE_CHARS ? "add" : "remove"]("over");
			hideEditError(row);
		}

		function validateEdit(value) {
			if (isEmptyEdit(value))
				return "A note can't be empty. Add a title, some text, or at least one item.";
			if (editLength(value) > MAX_NOTE_CHARS)
				return "This note is too long. Shorten the title, text, or items and try again.";
			return "";
		}

		function renderEditItems(row, values) {
			clearElement(row.editItemsEl);
			row.editItemRows = [];
			for (var i = 0; i < values.length; i++)
				row.editItemRows.push(buildEditItemRow(row, values[i], i));
		}

		function buildEditItemRow(row, text, index) {
			var item = document.createElement("li");
			item.className = "note-edit-item";
			var input = makeInput("note-edit-item-input", "Item", MAX_ITEM_CHARS, "Item text");
			input.value = text;
			input.addEventListener("input", function() {
				refreshEditInfo(row);
			});
			var remove = makeButton("note-edit-item-delete", "Delete", "Remove item", function(event) {
				event.preventDefault();
				event.stopPropagation();
				removeEditItem(row, index);
			});
			item.appendChild(buildDragHandle(row, index, item));
			item.appendChild(input);
			item.appendChild(remove);
			row.editItemsEl.appendChild(item);
			return { element: item, input: input };
		}

		function removeEditItem(row, index) {
			var values = readEditItemValues(row);
			values.splice(index, 1);
			renderEditItems(row, values);
			refreshEditInfo(row);
		}

		function rowTop(entry) {
			if (!entry.element.getBoundingClientRect)
				return 0;
			return entry.element.getBoundingClientRect().top;
		}

		function dragStride(row) {
			if (row.editItemRows.length < 2)
				return 40;
			var gap = rowTop(row.editItemRows[1]) - rowTop(row.editItemRows[0]);
			return gap > 0 ? gap : 40;
		}

		function clampTarget(index, length) {
			if (index < 0)
				return 0;
			if (index > length - 1)
				return length - 1;
			return index;
		}

		function captureHandle(handle, event) {
			if (!handle.setPointerCapture)
				return;
			if (event.pointerId === undefined)
				return;
			try {
				handle.setPointerCapture(event.pointerId);
			}
			catch (error) {}
		}

		function startDrag(row, index, event, item, handle) {
			if (!event || typeof event.clientY !== "number")
				return;
			dragState = {
				row: row,
				index: index,
				item: item,
				startY: event.clientY,
				target: index,
				stride: dragStride(row),
			};
			item.classList.add("dragging");
			captureHandle(handle, event);
			if (event.preventDefault)
				event.preventDefault();
		}

		function moveDrag(row, event) {
			if (!dragState || dragState.row !== row)
				return;
			if (!event || typeof event.clientY !== "number")
				return;
			var delta = event.clientY - dragState.startY;
			dragState.item.style.transform = "translateY(" + delta + "px)";
			dragState.target = clampTarget(
				dragState.index + Math.round(delta / dragState.stride),
				row.editItemRows.length);
		}

		function commitDrag(row, state) {
			var values = readEditItemValues(row);
			values.splice(state.target, 0, values.splice(state.index, 1)[0]);
			renderEditItems(row, values);
			refreshEditInfo(row);
		}

		function endDrag(row) {
			if (!dragState || dragState.row !== row)
				return;
			var state = dragState;
			dragState = null;
			state.item.classList.remove("dragging");
			state.item.style.transform = "";
			if (state.target === state.index)
				return;
			commitDrag(row, state);
		}

		function buildDragHandle(row, index, item) {
			var handle = document.createElement("div");
			handle.className = "note-edit-drag";
			handle.setAttribute("aria-label", "Drag to reorder item");
			for (var i = 0; i < 3; i++)
				handle.appendChild(document.createElement("span"));
			handle.addEventListener("pointerdown", function(event) {
				startDrag(row, index, event, item, handle);
			});
			handle.addEventListener("pointermove", function(event) {
				moveDrag(row, event);
			});
			handle.addEventListener("pointerup", function() {
				endDrag(row);
			});
			handle.addEventListener("pointercancel", function() {
				endDrag(row);
			});
			return handle;
		}

		function focusLastEditItem(row) {
			var last = row.editItemRows[row.editItemRows.length - 1];
			if (!last)
				return;
			if (last.input.focus)
				last.input.focus();
		}

		function addEditItem(row) {
			var text = trimText(row.newItemInput.value);
			if (!text)
				return;
			var values = readEditItemValues(row);
			values.push(text);
			renderEditItems(row, values);
			row.newItemInput.value = "";
			refreshEditInfo(row);
			focusLastEditItem(row);
		}

		function withoutItems(items, removed) {
			var out = [];
			for (var i = 0; i < items.length; i++) {
				if (removed.indexOf(items[i]) === -1)
					out.push(items[i]);
			}
			return out;
		}

		function stashPendingItems(row) {
			row.pendingStash = pendingItems(row.id).slice();
			if (row.pendingStash.length)
				delete root.__taItemPending[row.id];
		}

		function restorePendingItems(row) {
			if (row.pendingStash && row.pendingStash.length)
				root.__taItemPending[row.id] = row.pendingStash.slice();
		}

		function populateEdit(row, value) {
			row.titleInput.value = value.title;
			row.contentInput.value = value.content;
			row.newItemInput.value = "";
			renderEditItems(row, value.items);
			hideEditError(row);
		}

		function exitEdit(row) {
			editingId = null;
			row.details.classList.remove("editing");
			syncRow(row.id);
			renderCapacity();
		}

		function commitEdit(row, value) {
			if (sameEditValue(value, row.original))
				delete root.__taEdits[row.id];
			else
				root.__taEdits[row.id] = copyEdit(value);
			row.pendingStash = null;
			exitEdit(row);
			row.timeEl.textContent = when(Date.now()) + " · edited";
		}

		function cancelEdit(row) {
			restorePendingItems(row);
			row.pendingStash = null;
			exitEdit(row);
			return true;
		}

		function deleteFromEdit(row) {
			restorePendingItems(row);
			row.pendingStash = null;
			if (root.__taPending[row.id])
				delete root.__taPending[row.id];
			else
				root.__taPending[row.id] = true;
			exitEdit(row);
		}

		function finishEdit(id, commit) {
			var row = root.__taRows[id];
			if (!row)
				return true;
			if (!commit)
				return cancelEdit(row);
			var value = readEditValues(row);
			var error = validateEdit(value);
			if (error) {
				showEditError(row, error);
				return false;
			}
			commitEdit(row, value);
			return true;
		}

		function otherEditingBlocked(id) {
			return !!(editingId && editingId !== id && !finishEdit(editingId, true));
		}

		function startEdit(id) {
			var row = root.__taRows[id];
			if (!row)
				return;
			if (editingId === id)
				return;
			if (otherEditingBlocked(id))
				return;
			stashPendingItems(row);
			var value = editValueOf(row);
			value.items = withoutItems(value.items, row.pendingStash);
			populateEdit(row, value);
			editingId = id;
			row.details.classList.add("editing");
			refreshEditInfo(row);
			syncRow(id);
			renderCapacity();
		}

		function onEditInput(row) {
			return function() {
				refreshEditInfo(row);
			};
		}

		function buildEditControls(row) {
			var box = document.createElement("div");
			box.className = "note-edit";
			row.titleInput = makeInput("note-edit-title", "Title (optional)", MAX_TITLE_CHARS, "Note title");
			row.titleInput.addEventListener("input", onEditInput(row));
			box.appendChild(row.titleInput);
			row.contentInput = document.createElement("textarea");
			row.contentInput.className = "note-edit-content";
			row.contentInput.setAttribute("placeholder", "Note text (optional)");
			row.contentInput.setAttribute("maxlength", String(MAX_NOTE_CHARS));
			row.contentInput.setAttribute("aria-label", "Note text");
			row.contentInput.addEventListener("input", onEditInput(row));
			box.appendChild(row.contentInput);
			row.editItemsEl = document.createElement("ul");
			row.editItemsEl.className = "note-edit-items";
			box.appendChild(row.editItemsEl);
			row.newItemInput = makeInput("note-edit-new-item", "New item", MAX_ITEM_CHARS, "New item");
			row.newItemInput.addEventListener("input", onEditInput(row));
			row.newItemInput.addEventListener("keydown", function(event) {
				if (event && event.key === "Enter") {
					event.preventDefault();
					addEditItem(row);
				}
			});
			var addRow = document.createElement("div");
			addRow.className = "note-edit-add-row";
			addRow.appendChild(row.newItemInput);
			addRow.appendChild(makeButton("note-edit-add-btn", "Add item", "Add item", function(event) {
				event.preventDefault();
				event.stopPropagation();
				addEditItem(row);
			}));
			box.appendChild(addRow);
			row.countEl = document.createElement("div");
			row.countEl.className = "note-edit-count";
			box.appendChild(row.countEl);
			row.errorEl = document.createElement("div");
			row.errorEl.className = "note-edit-error";
			box.appendChild(row.errorEl);
			var actions = document.createElement("div");
			actions.className = "note-edit-actions";
			actions.appendChild(makeButton("note-edit-done", "Done", "Done editing", function(event) {
				event.preventDefault();
				event.stopPropagation();
				finishEdit(row.id, true);
			}));
			actions.appendChild(makeButton("note-edit-cancel", "Cancel", "Cancel editing", function(event) {
				event.preventDefault();
				event.stopPropagation();
				finishEdit(row.id, false);
			}));
			row.editorDeleteButton = makeButton("note-edit-delete", "Delete", "Delete note", function(event) {
				event.preventDefault();
				event.stopPropagation();
				deleteFromEdit(row);
			});
			actions.appendChild(row.editorDeleteButton);
			box.appendChild(actions);
			return box;
		}

		function buildActions(row) {
			var actions = document.createElement("div");
			actions.className = "note-actions";
			row.editButton = makeButton("note-edit-button", "Edit", "Edit note", function(event) {
				event.preventDefault();
				event.stopPropagation();
				startEdit(row.id);
			});
			actions.appendChild(row.editButton);
			return actions;
		}

		var rows = root.querySelector(".notes-rows");
		if (!notes.length) {
			var empty = document.createElement("div");
			empty.className = "notes-empty";
			empty.textContent = "No notes yet. On the watch, press select and say \"make a note...\".";
			rows.appendChild(empty);
		}
		for (var i = 0; i < notes.length; i++) {
			(function(note) {
				var original = originalOf(note);
				var edited = !!(note.updatedAt && note.updatedAt - note.createdAt > 1000);
				var row = {
					id: note.id,
					original: original,
					editedFlag: edited,
					createdAt: note.createdAt || 0,
					items: [],
					editItemRows: [],
					pendingStash: [],
				};
				var details = document.createElement("details");
				row.details = details;
				details.className = "note";
				details.setAttribute("data-id", note.id);

				var summary = document.createElement("summary");
				var heading = document.createElement("span");
				heading.className = "note-heading";
				var time = document.createElement("span");
				row.timeEl = time;
				time.className = "note-time";
				time.textContent = when(note.updatedAt || note.createdAt) + (edited ? " · edited" : "");
				var title = document.createElement("span");
				row.titleEl = title;
				title.className = "note-title";
				title.textContent = labelOf(original);
				heading.appendChild(time);
				heading.appendChild(title);
				var subtitle = document.createElement("span");
				row.subtitleEl = subtitle;
				subtitle.className = "note-preview";
				subtitle.textContent = summaryOf(original);
				heading.appendChild(subtitle);
				var editedBadge = document.createElement("span");
				row.editedBadgeEl = editedBadge;
				editedBadge.className = "note-edited-badge";
				editedBadge.textContent = "Edited — tap Save to apply";
				heading.appendChild(editedBadge);
				var badge = document.createElement("span");
				badge.className = "note-pending-badge";
				badge.textContent = "Pending deletion";
				heading.appendChild(badge);
				summary.appendChild(heading);

				var body = document.createElement("div");
				body.className = "note-body";
				var full = document.createElement("div");
				row.textEl = full;
				full.className = "note-text";
				full.textContent = original.content;
				body.appendChild(full);
				var list = document.createElement("ul");
				row.itemsListEl = list;
				list.className = "note-items";
				body.appendChild(list);
				buildReadItems(row, original.items);
				body.appendChild(buildEditControls(row));
				var meta = document.createElement("div");
				row.metaEl = meta;
				meta.className = "note-meta";
				body.appendChild(meta);
				body.appendChild(buildActions(row));
				var editedNote = document.createElement("div");
				row.editedEl = editedNote;
				editedNote.className = "note-edited";
				editedNote.textContent = "Edited — tap Save to apply";
				body.appendChild(editedNote);
				var pending = document.createElement("div");
				pending.className = "note-pending";
				pending.textContent = "Pending deletion — tap Save to delete";
				body.appendChild(pending);
				syncReadView(row);
				details.appendChild(summary);
				details.appendChild(body);
				rows.appendChild(details);
				root.__taRows[note.id] = row;
			})(notes[i]);
		}

		var footer = root.querySelector(".notes-footer");
		var hidden = Number(stats.hidden) || 0;
		if (footer && hidden > 0) {
			footer.textContent = "Showing the most recent " + notes.length + " notes. " +
				"Older notes stay on this phone; ask Tiny to read them.";
		}

		root.__taSync = function() {
			for (var id in root.__taRows) {
				if (Object.prototype.hasOwnProperty.call(root.__taRows, id))
					syncRow(id);
			}
			renderCapacity();
		};

		renderCapacity();
	},
};

module.exports = { notesListComponent };
