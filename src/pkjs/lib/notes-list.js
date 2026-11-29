/*
 * Clay Notes list.
 *
 * A custom Clay component so the list can expand in place and mark rows for
 * deletion without a round trip. Deletions are only queued here: the phone
 * applies them when the user taps Save, because Clay has no other channel
 * back from the config page.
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
		".note[open] .note-preview { display: none; }",
		".note-time { color: #b8b8b8; display: block; font-size: 0.72rem; letter-spacing: 0.02em; margin-bottom: 0.2rem; text-transform: uppercase; }",
		".note-preview { color: #ffffff; display: block; font-size: 0.9rem; line-height: 1.3rem; overflow: hidden; }",
		".note-body { border-top: 1px solid #5a5a5a; padding: 0.55rem 0.6rem 0.6rem; }",
		".note-text { color: #ffffff; font-size: 0.9rem; line-height: 1.35rem; white-space: pre-wrap; word-break: break-word; }",
		".note-meta { color: #b8b8b8; font-size: 0.72rem; margin-top: 0.4rem; }",
		".note-actions { margin-top: 0.5rem; }",
		".note-delete { background: #5a5a5a; border: 0; border-radius: 0.25rem; color: #ffffff; font-size: 0.72rem; letter-spacing: 0.03em; min-width: 0; padding: 0.35rem 0.6rem; text-transform: uppercase; }",
		".note.pending { outline: 1px solid #ff4700; }",
		".note.pending .note-preview { color: #9a9a9a; text-decoration: line-through; }",
		".note.pending .note-text { color: #9a9a9a; }",
		".note.pending .note-delete { background: #993d19; }",
		".note-pending { color: #ff4700; display: none; font-size: 0.72rem; font-weight: 600; margin-top: 0.4rem; }",
		".note-pending-badge { background: #993d19; border-radius: 0.2rem; color: #ffffff; display: none; font-size: 0.65rem; letter-spacing: 0.03em; margin-top: 0.3rem; padding: 0.15rem 0.35rem; text-transform: uppercase; }",
		".note.pending .note-pending-badge { display: inline-block; }",
		".note.pending .note-pending { display: block; }",
		".notes-footer { color: #b8b8b8; font-size: 0.78rem; line-height: 1.3rem; padding: 0.15rem 0.75rem 0.35rem; }",
	].join("\n"),
	manipulator: {
		get: function() {
			var root = this.$element[0];
			var pending = root.__taPending || {};
			return JSON.stringify(Object.keys(pending));
		},
		set: function(value) {
			var root = this.$element[0];
			var pending = {};
			var ids = [];
			if (Object.prototype.toString.call(value) === "[object Array]") {
				ids = value;
			}
			else if (typeof value === "string" && value) {
				try {
					var parsed = JSON.parse(value);
					if (Object.prototype.toString.call(parsed) === "[object Array]")
						ids = parsed;
				}
				catch (error) {
					ids = [];
				}
			}
			for (var i = 0; i < ids.length; i++) {
				if (typeof ids[i] === "string")
					pending[ids[i]] = true;
			}
			root.__taPending = pending;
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
		root.__taPending = {};
		root.__taRows = {};

		function preview(text) {
			var flat = String(text == null ? "" : text).replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "");
			if (flat.length > 140)
				return flat.substring(0, 137) + "...";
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

		function countPending() {
			return Object.keys(root.__taPending || {}).length;
		}

		function renderCapacity() {
			var target = root.querySelector(".notes-capacity");
			if (!target)
				return;
			var pending = countPending();
			var total = Math.max(0, (Number(stats.count) || 0) - pending);
			var text = "<strong>" + total + "</strong> of " + (stats.maxNotes || 200) + " notes";
			if (pending)
				text += " &middot; " + pending + " pending deletion";
			target.innerHTML = text;
		}

		function syncRow(id) {
			var row = root.__taRows[id];
			if (!row)
				return;
			var pending = !!root.__taPending[id];
			row.details.classList[pending ? "add" : "remove"]("pending");
			row.button.textContent = pending ? "Keep" : "Delete";
			row.button.setAttribute("aria-label", pending ? "Keep note" : "Delete note");
		}

		function toggle(id) {
			if (root.__taPending[id])
				delete root.__taPending[id];
			else
				root.__taPending[id] = true;
			syncRow(id);
			renderCapacity();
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
				var details = document.createElement("details");
				details.className = "note";
				details.setAttribute("data-id", note.id);

				var summary = document.createElement("summary");
				var heading = document.createElement("span");
				heading.className = "note-heading";
				var edited = !!(note.updatedAt && note.updatedAt - note.createdAt > 1000);
				var time = document.createElement("span");
				time.className = "note-time";
				time.textContent = when(note.updatedAt || note.createdAt) + (edited ? " · edited" : "");
				var text = document.createElement("span");
				text.className = "note-preview";
				text.textContent = preview(note.text);
				heading.appendChild(time);
				heading.appendChild(text);
				var badge = document.createElement("span");
				badge.className = "note-pending-badge";
				badge.textContent = "Pending deletion";
				heading.appendChild(badge);
				summary.appendChild(heading);

				var body = document.createElement("div");
				body.className = "note-body";
				var full = document.createElement("div");
				full.className = "note-text";
				full.textContent = String(note.text || "");
				var actions = document.createElement("div");
				actions.className = "note-actions";
				var button = document.createElement("button");
				button.type = "button";
				button.className = "note-delete";
				button.textContent = "Delete";
				button.setAttribute("aria-label", "Delete note");
				button.addEventListener("click", function(event) {
					event.preventDefault();
					event.stopPropagation();
					toggle(note.id);
				});
				actions.appendChild(button);
				var pending = document.createElement("div");
				pending.className = "note-pending";
				pending.textContent = "Pending deletion — tap Save to delete";
				body.appendChild(full);
				if (edited) {
					var meta = document.createElement("div");
					meta.className = "note-meta";
					meta.textContent = "Taken " + when(note.createdAt);
					body.appendChild(meta);
				}
				body.appendChild(actions);
				body.appendChild(pending);
				details.appendChild(summary);
				details.appendChild(body);
				rows.appendChild(details);
				root.__taRows[note.id] = {
					details: details,
					button: button,
				};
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
