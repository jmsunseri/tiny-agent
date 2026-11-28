import { beforeEach, describe, expect, it } from "vitest";
import history from "../src/pkjs/agent/history.js";

beforeEach(() => {
	localStorage.clear();
});

describe("history", () => {
	it("starts empty", () => {
		expect(history.load().turns).toEqual([]);
	});

	it("keeps the full transcript but exposes a small context", () => {
		history.begin();
		for (let i = 0; i < 12; i++)
			history.append(i % 2 ? "assistant" : "user", "message " + i);
		expect(history.load().turns).toHaveLength(12);
		const recent = history.recentMessages(4);
		expect(recent).toHaveLength(4);
		expect(recent[0].content).toBe("message 8");
		expect(recent[3].content).toBe("message 11");
		const context = history.recentContext();
		expect(context).toContain("User: message 8");
		expect(context).toContain("Assistant: message 11");
		expect(context).not.toContain("message 7");
	});

	it("clears and starts a new thread", () => {
		history.begin();
		history.append("user", "hello");
		const before = history.load().threadId;
		const after = history.clear();
		expect(after).not.toBe(before);
		expect(history.load().turns).toEqual([]);
	});
});
