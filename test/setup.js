class MemoryStorage {
	constructor() {
		this.values = {};
	}
	getItem(key) {
		return Object.prototype.hasOwnProperty.call(this.values, key) ? this.values[key] : null;
	}
	setItem(key, value) {
		this.values[key] = String(value);
	}
	removeItem(key) {
		delete this.values[key];
	}
	clear() {
		this.values = {};
	}
}

globalThis.localStorage = new MemoryStorage();
globalThis.Pebble = {
	listeners: {},
	sent: [],
	addEventListener(name, handler) {
		if (!this.listeners[name])
			this.listeners[name] = [];
		this.listeners[name].push(handler);
	},
	sendAppMessage(payload, success, failure) {
		this.sent.push(payload);
		if (globalThis.__pebbleSend)
			globalThis.__pebbleSend(payload, success, failure);
		else if (success)
			success();
	},
	showSimpleNotificationOnPebble() {},
};

// The pre-tool resolver normally calls Clef, Clairic, and the chat model.
// Unit tests stub it so a turn does not make an unplanned network call. Tests
// that exercise the resolver call resolve()/facts()/preflight() directly.
const resolver = require("../src/pkjs/agent/resolver.js");
resolver.resolve = function(prompt, recent, callback) {
	callback(null, { needed: false });
};
