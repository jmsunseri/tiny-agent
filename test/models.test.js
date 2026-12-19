import { describe, expect, it } from "vitest";
import models from "../src/pkjs/agent/models.js";
import cloudflare from "../src/pkjs/agent/cloudflare.js";

const GEMMA = "@cf/google/gemma-4-26b-a4b-it";
const GLM = "@cf/zai-org/glm-5.3";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const DEEPSEEK_1214 = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";

function body(modelId, effort) {
	return cloudflare.buildBody(models.find(modelId), [], [], effort);
}

describe("model registry", () => {
	it("keeps ids unique", () => {
		const ids = models.MODELS.map(model => model.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("includes the free default among the free models", () => {
		const free = models.MODELS.filter(model => !model.paid);
		expect(free.length).toBeGreaterThanOrEqual(2);
		expect(free.map(model => model.id)).toContain(models.FREE_DEFAULT);
	});

	it("marks four models as paid and three as free", () => {
		const paid = models.MODELS.filter(model => model.paid);
		const free = models.MODELS.filter(model => !model.paid);
		expect(paid).toHaveLength(4);
		expect(free).toHaveLength(3);
		expect(models.find(models.PAID_DEFAULT).paid).toBe(true);
		expect(models.find(DEEPSEEK_1214).paid).toBe(true);
	});
});

describe("reasoning strategies", () => {
	it("turns Gemma's thinking switch off for none and low", () => {
		expect(models.find(GEMMA).reasoning("none"))
			.toEqual({ chat_template_kwargs: { enable_thinking: false } });
		expect(models.find(GEMMA).reasoning("low"))
			.toEqual({ chat_template_kwargs: { enable_thinking: false } });
		expect(models.find(GEMMA).reasoning("high"))
			.toEqual({ chat_template_kwargs: { enable_thinking: true } });
	});

	it("never sends Gemma a reasoning_effort field it does not support", () => {
		expect(body(GEMMA, "low").reasoning_effort).toBeUndefined();
	});

	it("clamps GLM's unsupported 'none' up to the lowest level it has", () => {
		expect(models.find(GLM).reasoning("none").reasoning_effort).toBe("low");
		expect(models.find(GLM).reasoning("low").reasoning_effort).toBe("low");
		expect(models.find(GLM).reasoning("high").reasoning_effort).toBe("high");
	});

	it("passes 'none' through for models that support disabling reasoning", () => {
		expect(models.find(DEEPSEEK).reasoning("none").reasoning_effort).toBe("none");
		expect(models.find(DEEPSEEK_1214).reasoning("none").reasoning_effort).toBe("none");
	});

	it("treats an unknown effort as the default", () => {
		expect(models.find(GEMMA).reasoning("banana"))
			.toEqual({ chat_template_kwargs: { enable_thinking: false } });
	});

	it("sends no reasoning fields to a model without a reasoning mode", () => {
		const granite = "@cf/ibm-granite/granite-4.0-h-micro";
		expect(models.find(granite).reasoning("high")).toEqual({});
		const built = body(granite, "high");
		expect(built.reasoning_effort).toBeUndefined();
		expect(built.chat_template_kwargs).toBeUndefined();
	});

	it("turns GLM-4.7 Flash thinking off for none and low", () => {
		const glm = "@cf/zai-org/glm-4.7-flash";
		expect(models.find(glm).reasoning("none"))
			.toEqual({ chat_template_kwargs: { enable_thinking: false } });
		expect(models.find(glm).reasoning("high"))
			.toEqual({ chat_template_kwargs: { enable_thinking: true } });
	});
});

describe("completion budgets", () => {
	it("leaves reasoning models room to finish when thinking is on", () => {
		expect(models.find(GEMMA).maxCompletionTokens("low")).toBe(700);
		expect(models.find(GEMMA).maxCompletionTokens("high")).toBeGreaterThan(700);
		expect(models.find(GLM).maxCompletionTokens("low")).toBeGreaterThanOrEqual(2048);
	});
});

describe("request body", () => {
	it("uses max_completion_tokens instead of the deprecated max_tokens", () => {
		const built = body(GEMMA, "low");
		expect(built.max_tokens).toBeUndefined();
		expect(built.max_completion_tokens).toBe(700);
	});

	it("only sends tools when there are some", () => {
		expect(body(GEMMA, "low").tools).toBeUndefined();
		const withTools = cloudflare.buildBody(models.find(GEMMA), [], [{ name: "weather" }], "low");
		expect(withTools.tools).toEqual([{ name: "weather" }]);
	});

	it("carries the reasoning fields produced by the model's own strategy", () => {
		expect(body(GEMMA, "low").chat_template_kwargs).toEqual({ enable_thinking: false });
		expect(body(GLM, "none").reasoning_effort).toBe("low");
	});
});

describe("adding a model", () => {
	it("takes one descriptor with a custom quirk, without touching other models", () => {
		const custom = models.defineModel({
			id: "@cf/example/model-with-a-new-quirk",
			label: "Example",
			paid: true,
			reasoning: () => ({ vendor_reasoning: { mode: "off" } }),
			budget: 512,
		});
		const built = cloudflare.buildBody(custom, [], [], "high");
		expect(built.vendor_reasoning).toEqual({ mode: "off" });
		expect(built.max_completion_tokens).toBe(512);
		expect(body(GEMMA, "high").vendor_reasoning).toBeUndefined();
	});

	it("rejects a descriptor whose effort map has no default level", () => {
		expect(() => models.defineModel({
			id: "@cf/example/broken",
			label: "Broken",
			reasoning: models.effortParam({ high: "high" }),
			budget: 512,
		})).toThrow(/default effort/);
	});

	it("rejects a descriptor with no budget", () => {
		expect(() => models.defineModel({
			id: "@cf/example/broke-budget",
			label: "Broke budget",
			reasoning: models.effortParam({ none: "none", low: "low", high: "high" }),
		})).toThrow(/budget/);
	});
});

describe("model resolution", () => {
	it("keeps a known paid model", () => {
		expect(models.resolve(DEEPSEEK).id).toBe(DEEPSEEK);
		expect(models.resolve(GLM).id).toBe(GLM);
	});

	it("keeps the free model", () => {
		expect(models.resolve(GEMMA).id).toBe(GEMMA);
	});

	it("falls back to Gemma for an unknown id", () => {
		expect(models.resolve("@cf/retired/model").id).toBe(GEMMA);
		expect(models.resolve("").id).toBe(GEMMA);
	});
});

describe("Cloudflare errors", () => {
	it("does not blame the token when the plan is the problem", () => {
		const failure = cloudflare.errorFromResponse(403, {
			errors: [{
				code: 5035,
				message: "Model @cf/zai-org/glm-5.3 is not available on the Workers Free plan: " +
					"Upgrade to access this model",
			}],
		}, "fallback");
		expect(failure.message).toContain("Workers Paid plan");
		expect(failure.message).not.toContain("API token");
	});

	it("still blames the token for a real 401", () => {
		expect(cloudflare.errorFromResponse(401, {}, "fallback").message).toContain("API token");
	});

	it("keeps a generic 403 pointed at permissions", () => {
		expect(cloudflare.errorFromResponse(403, {}, "fallback").message).toContain("permission");
	});
});
