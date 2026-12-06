export default class Dictation {
	constructor(options) { this.options = options; globalThis.__dictation = this; }
	configure() {}
	start() {}
	read() { return "Set a timer for ten minutes"; }
}
