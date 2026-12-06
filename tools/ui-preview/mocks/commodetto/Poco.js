import fs from "node:fs";

const advances = JSON.parse(fs.readFileSync(new URL("./advances.json", import.meta.url), "utf8"));

export default class Poco {
	constructor(screen) {
		this.width = screen.width;
		this.height = screen.height;
		this.calls = [];
		globalThis.__drawCalls = this.calls;
	}
	makeColor(r, g, b) {
		return (r << 16) | (g << 8) | b;
	}
	begin() { this.calls.push(["begin"]); }
	end() { this.calls.push(["end"]); }
	clip() { this.calls.push(["clip", ...arguments]); }
	fillRectangle(color, x, y, w, h) { this.calls.push(["fillRectangle", color, x, y, w, h]); }
	drawLine(x1, y1, x2, y2, color, width) { this.calls.push(["drawLine", color, x1, y1, x2, y2, width]); }
	drawCircle(color, x, y, r, a, b) { this.calls.push(["drawCircle", color, x, y, r]); }
	drawBitmap(bitmap, x, y, sx, sy, w, h) {
		this.calls.push(["drawBitmap", bitmap && bitmap.id, x, y, w, h]);
	}
	drawText(text, font, color, x, y) {
		this.calls.push(["drawText", text, font.size, font.bold ? 1 : 0, color, x, y]);
	}
	getTextWidth(text, font) {
		const table = (font.bold ? advances.bold : advances.regular)[String(font.size)] || {};
		let width = 0;
		for (const ch of String(text))
			width += table[ch] != null ? table[ch] : font.size * 0.5;
		return width;
	}
}
Poco.PebbleBitmap = class {
	constructor(id) { this.id = id; }
};
Poco.prototype.Font = class {
	constructor(name, size) {
		this.name = name;
		this.size = size;
		this.bold = /bold/i.test(name);
		this.height = Math.round(size * 1.25);
	}
};
