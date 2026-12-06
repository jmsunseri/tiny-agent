/*
 * Clay tabs for the phone page.
 *
 * Clay has no built-in tabs. This component renders a sticky tab bar and a
 * custom function shows/hides grouped config items. The pattern follows the
 * MIT-licensed tabs component in stefanopace/AntiGrav, via slide-stats.
 */

/* The component and custom function are serialized into the config page, so
 * they must stay self-contained: no references to module-level values. */

const tabsComponent = {
	name: "tabs",
	template: '<div class="component component-tabs"><div class="tabs-bar"></div></div>',
	style: [
		".component.component-tabs {",
		"  position: sticky;",
		"  top: 0;",
		"  z-index: 20;",
		"  background: #333333;",
		"  width: 100%;",
		"  max-width: 100%;",
		"  box-sizing: border-box;",
		"  padding: 0.55rem 0.35rem 0.65rem;",
		"}",
		".component-tabs .tabs-bar {",
		"  display: flex;",
		"  width: 100%;",
		"}",
		".component-tabs .tabs-bar button {",
		"  flex: 1 1 25%;",
		"  min-width: 0;",
		"  margin: 0.15rem;",
		"  border: 0;",
		"  border-radius: 0.25rem;",
		"  background: #414141;",
		"  color: #ffffff;",
		"  font: inherit;",
		"  font-size: 0.68rem;",
		"  letter-spacing: 0.03em;",
		"  text-transform: uppercase;",
		"  padding: 0.5rem 0.1rem;",
		"  white-space: nowrap;",
		"  overflow: hidden;",
		"  text-overflow: ellipsis;",
		"}",
		".component-tabs .tabs-bar button.active {",
		"  background: #ff4700;",
		"}",
	].join("\n"),
	manipulator: {
		get: function() {
			return this.$element[0].getAttribute("data-tab") || "";
		},
		set: function(value) {
			var next = value == null || value === "" ? (this.config.defaultValue || "") : String(value);
			var root = this.$element[0];
			if (root.getAttribute("data-tab") === next)
				return this;
			root.setAttribute("data-tab", next);
			var buttons = root.querySelectorAll("button");
			for (var i = 0; i < buttons.length; i++) {
				if (buttons[i].getAttribute("data-tab") === next)
					buttons[i].classList.add("active");
				else
					buttons[i].classList.remove("active");
			}
			return this.trigger("change");
		},
	},
	defaults: {
		options: [],
		defaultValue: "",
	},
	initialize: function() {
		var root = this.$element[0].querySelector(".tabs-bar");
		var options = this.config.options || [];
		var self = this;
		for (var i = 0; i < options.length; i++) {
			(function(option) {
				var button = document.createElement("button");
				button.type = "button";
				button.textContent = option.label;
				button.setAttribute("data-tab", option.value);
				button.addEventListener("click", function() {
					self.set(option.value);
				});
				root.appendChild(button);
			})(options[i]);
		}
	},
};

function clayTabsCustomFn() {
	var clayConfig = this;

	function syncSections() {
		var sections = document.querySelectorAll(".section");
		for (var i = 0; i < sections.length; i++) {
			var section = sections[i];
			var visible = false;
			for (var j = 0; j < section.children.length; j++) {
				if (!section.children[j].classList.contains("hide")) {
					visible = true;
					break;
				}
			}
			section.classList[visible ? "remove" : "add"]("hide");
		}
	}

	function applyVisibility() {
		var tabs = clayConfig.getItemById("page-tabs");
		var tab = tabs ? tabs.get() : "setup";
		var items = clayConfig.getAllItems();
		for (var i = 0; i < items.length; i++) {
			var group = items[i].config.group;
			if (!group)
				continue;
			if (group === tab)
				items[i].show();
			else
				items[i].hide();
		}
		syncSections();
	}

	clayConfig.on(clayConfig.EVENTS.AFTER_BUILD, function() {
		var style = document.createElement("style");
		style.type = "text/css";
		style.appendChild(document.createTextNode([
			"html, body { max-width: 100%; overflow-x: hidden; }",
			".section, .component { max-width: 100%; box-sizing: border-box; }",
			".component-text { overflow-wrap: anywhere; word-break: break-word; }",
			".component-input, .component-select, .component-toggle, .component-text { max-width: 100%; box-sizing: border-box; }",
			".component.component-tabs { margin-left: 0 !important; margin-right: 0 !important; }",
			".component-tabs .tabs-bar button { flex: 1 1 25% !important; min-width: 0 !important; font-size: 0.68rem !important; padding: 0.5rem 0.1rem !important; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
			".component-input .label { color: #ffffff; font-weight: 600; }",
			".component-input input {",
			"  background: #1d1d1d;",
			"  border: 1px solid #7a7a7a;",
			"  border-radius: 0.3rem;",
			"  box-sizing: border-box;",
			"  color: #ffffff;",
			"  font-size: 0.95rem;",
			"  min-height: 2.5rem;",
			"  padding: 0.55rem 0.6rem;",
			"}",
			".component-input input:focus {",
			"  border: 1px solid #ff4700;",
			"  outline: none;",
			"}",
			".component-input input::placeholder { color: #a0a0a0; }",
			".component-input .description { color: #b8b8b8; }",
			".component-select .value {",
			"  background: #1d1d1d;",
			"  border: 1px solid #7a7a7a;",
			"  border-radius: 0.3rem;",
			"  padding: 0.55rem 1.75rem 0.55rem 0.6rem;",
			"}",
			".component-select .value:after {",
			"  right: 0.6rem;",
			"}",
			".component-submit button.secondary-submit {",
			"  background: #414141;",
			"  color: #d8d8d8;",
			"  font-size: 0.8rem;",
			"  min-width: 0;",
			"  padding: 0.5rem 0.8rem;",
			"  margin: 0 0 0.6rem;",
			"}",
			"#main-form > .component-submit:last-child {",
			"  position: fixed;",
			"  left: 0;",
			"  right: 0;",
			"  bottom: 0;",
			"  z-index: 30;",
			"  background: #333333;",
			"  box-shadow: 0 -0.2rem 0.6rem rgba(0, 0, 0, 0.35);",
			"  margin: 0;",
			"  padding: 0.55rem 0.75rem 0.7rem;",
			"}",
			"#main-form > .component-submit:last-child button {",
			"  display: block;",
			"  margin: 0 auto;",
			"  max-width: 24rem;",
			"  width: 100%;",
			"}",
			"#main-form { padding-bottom: 4.5rem; }",
		].join("\n")));
		document.head.appendChild(style);

		var tabs = clayConfig.getItemById("page-tabs");
		applyVisibility();
		if (tabs) {
			tabs.on("change", function() {
				applyVisibility();
				window.scrollTo(0, 0);
			});
		}

		var clear = clayConfig.getItemById("clear-history");
		var clearFlag = clayConfig.getItemById("clear-flag");
		if (clear) {
			clear.on("click", function(event) {
				if (!window.confirm("Delete the entire conversation history? This cannot be undone.")) {
					event.preventDefault();
					return;
				}
				if (clearFlag)
					clearFlag.set(true);
			});
		}

		// The watch holds its idle clock while this page is open, and the phone
		// never hears about a page closed with the back button: it is only told
		// about one that navigates back with data. So say "still here" on a timer
		// and let the app treat silence as gone.
		function sayAlive() {
			try {
				if (window.Pebble && typeof window.Pebble.sendMessage === "function")
					window.Pebble.sendMessage("pkjs", { page: "open" });
			} catch (error) {
			}
		}
		sayAlive();
		window.setInterval(sayAlive, 5000);
	});
}

module.exports = { tabsComponent, clayTabsCustomFn };
