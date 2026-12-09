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

	it("removes a cancelled prompt without touching earlier turns", () => {
		history.begin();
		history.append("user", "earlier question");
		history.append("assistant", "earlier answer");
		history.append("user", "cancelled question");
		expect(history.removeUser("cancelled question")).toBe(true);
		expect(history.load().turns.map(turn => turn.text)).toEqual([
			"earlier question",
			"earlier answer",
		]);
		expect(history.removeUser("missing question")).toBe(false);
	});

	it("removes a cancelled prompt even after a background error", () => {
		history.begin();
		history.append("user", "cancelled question");
		history.append("assistant", "A background note copy failed.");
		expect(history.removeUser("cancelled question")).toBe(true);
		expect(history.load().turns.map(turn => turn.text)).toEqual([
			"A background note copy failed.",
		]);
	});

	it("restores the fact snapshot from before a cancelled turn", () => {
		history.begin();
		history.setTimeFact({ time: "1:00 PM", zone: "ET", local: "10:00 AM PT" });
		history.setEventFact({ reference: "Pelicans", description: "Kings" });
		history.setPlaceFact({ name: "Coffee", address: "123 Main St" });
		history.setFactPlan({
			needs: [{ subject: "prior", property: "value", role: "subject" }],
			relation: "value",
		});
		const snapshot = history.snapshotFacts();

		history.setTimeFact({ time: "2:00 PM", zone: "ET", local: "11:00 AM PT" });
		history.setEventFact({ reference: "Lakers", description: "Warriors" });
		history.setPlaceFact({ name: "Tea", address: "456 Side St" });
		history.setFactPlan({
			needs: [{ subject: "cancelled", property: "value", role: "subject" }],
			relation: "value",
		});

		history.restoreFacts(snapshot);

		expect(history.getTimeFact().time).toBe("1:00 PM");
		expect(history.getEventFact().reference).toBe("Pelicans");
		expect(history.getPlaceFact().name).toBe("Coffee");
		expect(history.getFactPlan().needs[0].subject).toBe("prior");
	});

	it("restores an empty snapshot to empty facts", () => {
		history.begin();
		const snapshot = history.snapshotFacts();
		history.setTimeFact({ time: "1:00 PM", zone: "ET", local: "10:00 AM PT" });
		history.setEventFact({ reference: "Pelicans", description: "Kings" });
		history.setPlaceFact({ name: "Coffee", address: "123 Main St" });
		history.setFactPlan({
			needs: [{ subject: "cancelled", property: "value", role: "subject" }],
			relation: "value",
		});

		history.restoreFacts(snapshot);

		expect(history.getTimeFact()).toBe(null);
		expect(history.getEventFact()).toBe(null);
		expect(history.getPlaceFact()).toBe(null);
		expect(history.getFactPlan()).toBe(null);
	});

	it("clears and starts a new thread", () => {
		history.begin();
		history.append("user", "hello");
		const before = history.load().threadId;
		const after = history.clear();
		expect(after).not.toBe(before);
		expect(history.load().turns).toEqual([]);
	});

	it("remembers the last fact plan and clears it with the thread", () => {
		history.begin();
		history.setFactPlan({
			needs: [{ subject: "Tokyo", property: "population", role: "subject" }],
			relation: "value",
		});
		expect(history.getFactPlan().needs[0].subject).toBe("Tokyo");
		history.setFactPlan({ needs: [] });
		expect(history.getFactPlan().needs[0].subject).toBe("Tokyo");
		history.clear();
		expect(history.getFactPlan()).toBe(null);
	});

	it("remembers the event a reply was read from", () => {
		history.begin();
		history.setEventFact({
			reference: "New Orleans Pelicans",
			title: "Pelicans vs Kings",
			description: "Pelicans vs Sacramento Kings, 9:00 PM CST.",
		});
		expect(history.getEventFact().description).toContain("Sacramento Kings");
		history.clear();
		expect(history.getEventFact()).toBe(null);
	});

	it("drops the remembered event when the thread changes", () => {
		history.begin("thread-a");
		history.setEventFact({ reference: "New Orleans Pelicans", description: "Kings" });
		history.begin("thread-b");
		expect(history.getEventFact()).toBe(null);
	});

	it("keeps an assistant attribution separate from the reply", () => {
		history.begin();
		history.append("assistant", "Twin Brothers Coffee 4.6 stars, 240 m.", "courtesy Google Maps");
		const turn = history.load().turns[history.load().turns.length - 1];
		expect(turn.text).toBe("Twin Brothers Coffee 4.6 stars, 240 m.");
		expect(turn.attribution).toBe("courtesy Google Maps");
	});

	it("remembers the last place for a directions follow-up", () => {
		history.begin("thread-a");
		history.setPlaceFact({ name: "Starbucks", address: "123 Main St", lat: 25.03, lng: 121.56 });
		expect(history.getPlaceFact()).toMatchObject({
			name: "Starbucks",
			address: "123 Main St",
			lat: 25.03,
			lng: 121.56,
		});
		history.begin("thread-b");
		expect(history.getPlaceFact()).toBe(null);
	});
});
