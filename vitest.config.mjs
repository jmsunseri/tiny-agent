import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		setupFiles: ["./test/setup.js"],
		// Several tests assert +08:00 conversions through code that reads
		// the host offset (Date#getTimezoneOffset). Pin the zone so the
		// suite is deterministic on any machine (CI runners are UTC).
		env: {
			TZ: "Asia/Taipei",
		},
	},
});
