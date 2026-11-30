import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pageextract = require("../src/pkjs/agent/tools/pageextract.js");
const http = require("../src/pkjs/agent/http.js");

const originalGetText = http.getText;

function pageHtml() {
	return `<!doctype html>
<html>
<head>
  <title>2026 Schedule | Example FC</title>
  <style>.hidden { display: none; }</style>
  <script>window.analytics = function() {};</script>
  <script type="application/ld+json">${JSON.stringify({
		"@context": "https://schema.org",
		"@type": "SportsEvent",
		name: "Example FC vs Rival United",
		startDate: "2026-12-06T18:00:00Z",
		homeTeam: { "@type": "SportsTeam", name: "Example FC" },
		awayTeam: { "@type": "SportsTeam", name: "Rival United" },
		location: { "@type": "Place", name: "Example Stadium" },
	})}</script>
</head>
<body>
  <nav>Home Tickets Shop</nav>
  <main>
    <h1>2026 Schedule</h1>
    <p>Kickoff is at 6:00 PM local time.</p>
    <p>Doors open one hour before.</p>
  </main>
  <footer>Privacy and terms</footer>
</body>
</html>`;
}

afterEach(() => {
	http.getText = originalGetText;
	vi.restoreAllMocks();
});

beforeEach(() => {
	localStorage.clear();
});

describe("page extraction", () => {
	it("puts structured facts before the visible text", () => {
		const value = pageextract.readable(pageHtml());
		expect(value).toContain("Type: SportsEvent");
		expect(value).toContain("Start: 2026-12-06T18:00:00Z");
		expect(value).toContain("Start (UTC): 2026-12-06 6:00 PM UTC");
		expect(value).toContain("Teams: Example FC vs Rival United");
		expect(value).toContain("Location: Example Stadium");
		expect(value).toContain("Kickoff is at 6:00 PM local time.");
		expect(value.indexOf("Type: SportsEvent")).toBeLessThan(value.indexOf("Kickoff is at"));
	});

	it("prefers main content and drops navigation and scripts", () => {
		const value = pageextract.visibleText(pageHtml());
		expect(value).toContain("2026 Schedule");
		expect(value).toContain("Doors open one hour before.");
		expect(value).not.toContain("Home Tickets Shop");
		expect(value).not.toContain("window.analytics");
		expect(value).not.toContain("display: none");
	});

	it("reads the page title", () => {
		expect(pageextract.titleOf(pageHtml())).toBe("2026 Schedule | Example FC");
	});

	it("fetches a public page once and serves the cached projection", async () => {
		let calls = 0;
		http.getText = vi.fn(function(url, headers, timeout, callback) {
			calls++;
			callback(null, 200, pageHtml(), null);
		});

		const first = await new Promise(resolve => pageextract.extract("https://example.com/schedule", (err, page) => resolve({ err, page })));
		const second = await new Promise(resolve => pageextract.extract("https://example.com/schedule", (err, page) => resolve({ err, page })));

		expect(first.err).toBe(null);
		expect(first.page.text).toContain("Example Stadium");
		expect(second.page.cached).toBe(true);
		expect(calls).toBe(1);
	});

	it("reports an HTTP failure instead of throwing", async () => {
		http.getText = vi.fn(function(url, headers, timeout, callback) {
			callback(null, 403, "", null);
		});
		const err = await new Promise(resolve => pageextract.extract("https://example.com/blocked", error => resolve(error)));
		expect(err.code).toBe("page-http");
		expect(err.status).toBe(403);
	});

	it("reports a page with no readable text", async () => {
		http.getText = vi.fn(function(url, headers, timeout, callback) {
			callback(null, 200, "<html><head><style>x</style></head><body><script>y</script></body></html>", null);
		});
		const err = await new Promise(resolve => pageextract.extract("https://example.com/empty", error => resolve(error)));
		expect(err.code).toBe("page-empty");
	});

	it("blocks private and non-http addresses", () => {
		expect(pageextract.isSafeUrl("https://example.com/schedule")).toBe(true);
		expect(pageextract.isSafeUrl("http://localhost:8080/")).toBe(false);
		expect(pageextract.isSafeUrl("http://127.0.0.1/")).toBe(false);
		expect(pageextract.isSafeUrl("http://10.0.0.4/")).toBe(false);
		expect(pageextract.isSafeUrl("http://192.168.1.2/")).toBe(false);
		expect(pageextract.isSafeUrl("http://172.20.0.1/")).toBe(false);
		expect(pageextract.isSafeUrl("http://[::1]/")).toBe(false);
		expect(pageextract.isSafeUrl("file:///etc/passwd")).toBe(false);
		expect(pageextract.isSafeUrl("https://user@example.com/")).toBe(false);
	});
});
