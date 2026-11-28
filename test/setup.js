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
