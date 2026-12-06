export default class Message {
	constructor(options) { this.options = options; globalThis.__message = this; }
	write(payload) {
		globalThis.__sent.push(payload);
		const options = this.options;
		setTimeout(function() { if (options.onWritable) options.onWritable(); }, 0);
	}
}
