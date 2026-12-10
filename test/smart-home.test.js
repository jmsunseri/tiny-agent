import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const smartHome = require("../src/pkjs/agent/smart-home.js");
const tool = require("../src/pkjs/agent/tools/smart-home.js").smartHome;
const tools = require("../src/pkjs/agent/tools/index.js");

const HUE = smartHome.HUE_UUID;
const GOOGLE = smartHome.GOOGLE_HOME_UUID;
const HOME_ASSISTANT = smartHome.HOME_ASSISTANT_UUID;

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;

function huePlugin() {
	return {
		uuid: HUE,
		name: "Hue",
		actions: [{ name: "set_on" }, { name: "set_brightness" }],
		sources: [
			{ category: "home", items: ["room_lights", "light"] },
			{ category: "home", items: ["home_lights"] },
		],
	};
}

function googlePlugin() {
	return {
		uuid: GOOGLE,
		name: "Google Home",
		actions: [
			{ name: "turn_on" }, { name: "turn_off" }, { name: "set_brightness" },
			{ name: "set_color_temperature" }, { name: "set_volume" }, { name: "set_muted" },
			{ name: "lock" }, { name: "unlock" }, { name: "set_thermostat" },
			{ name: "media_control" }, { name: "activate_scene" }, { name: "run_automation" },
		],
		sources: [{ category: "home", items: ["home", "device", "automation"] }],
	};
}

function homeAssistantPlugin() {
	return {
		uuid: HOME_ASSISTANT,
		name: "Home Assistant Bridge",
		actions: [
			{ name: "control_entity" }, { name: "call_service" },
			{ name: "get_state" }, { name: "list_states" },
		],
		sources: [{ category: "agent", items: ["entity", "configured"] }],
	};
}

function hueLight(id, name, on, brightness) {
	return {
		instanceId: id,
		properties: {
			name: { shortText: { text: name } },
			on: { boolean: { value: on } },
			brightness: { numericValue: { value: brightness, unit: "%", min: 0, max: 100 } },
		},
	};
}

function googleDevice(id, name, room, type, on, brightness) {
	const properties = {
		name: { shortText: { text: name } },
		room: { shortText: { text: room } },
		type: { shortText: { text: type } },
	};
	if (on !== null) {
		properties.on = { boolean: { value: on } };
	}
	if (brightness !== null) {
		properties.brightness = { numericValue: { value: brightness, unit: "%", min: 0, max: 100 } };
	}
	return { instanceId: id, properties };
}

function googleThermostat(id, name, room, mode, setpoint) {
	return {
		instanceId: id,
		properties: {
			name: { shortText: { text: name } },
			room: { shortText: { text: room } },
			type: { shortText: { text: "thermostat" } },
			thermostat_mode: { shortText: { text: mode } },
			setpoint: { numericValue: { value: setpoint, unit: "°C" } },
		},
	};
}

function googleOnlineDevice(id, name, room, type, on, online) {
	const device = googleDevice(id, name, room, type, on, null);
	device.properties.online = { boolean: { value: online } };
	return device;
}

function haEntity(id, name, domain, state) {
	return {
		instanceId: id,
		properties: {
			name: { shortText: { text: name } },
			entity_id: { shortText: { text: id } },
			domain: { shortText: { text: domain } },
			state: { shortText: { text: state } },
		},
	};
}

function setPlugins(plugins) {
	globalThis.Pebble.enumeratePlugins = vi.fn(() => plugins);
	smartHome.reset();
}

function installSources(map) {
	globalThis.Pebble.subscribeToSource = vi.fn(source => {
		const entry = map[source.category + "/" + source.item];
		const subscription = { unsubscribe: vi.fn() };
		if (entry && entry.error) {
			source.onError(entry.error);
		} else if (entry) {
			source.onData({ instances: entry });
		} else {
			source.onError({ code: "PLUGIN_UNAVAILABLE", message: "missing source" });
		}
		return subscription;
	});
}

function installClef(decisions) {
	const calls = [];
	cloudflare.clef = vi.fn((state, questions, callback) => {
		calls.push({ state, questions });
		const answer = decisions[Math.min(calls.length - 1, decisions.length - 1)];
		callback(null, { answers: answer });
	});
	return calls;
}

function installClefError(error) {
	return vi.fn((state, questions, callback) => callback(error));
}

function installClairic(answers) {
	const calls = [];
	cloudflare.clairic = vi.fn((state, fields, referenceDate, callback) => {
		calls.push({ state, fields });
		callback(null, { answers: answers || {} });
	});
	return calls;
}

function installInvoke(handler) {
	const calls = [];
	globalThis.Pebble.invokeAction = vi.fn(request => {
		calls.push(request);
		const result = handler ? handler(request) : { ok: true, text: "ok" };
		return Promise.resolve(result);
	});
	return calls;
}

function run(ctx) {
	return new Promise(resolve => tool.run({}, ctx || {}, resolve));
}

beforeEach(() => {
	localStorage.clear();
	delete globalThis.Pebble.enumeratePlugins;
	delete globalThis.Pebble.subscribeToSource;
	delete globalThis.Pebble.invokeAction;
	cloudflare.clef = originalClef;
	cloudflare.clairic = originalClairic;
	smartHome.reset();
});

afterEach(() => {
	delete globalThis.Pebble.enumeratePlugins;
	delete globalThis.Pebble.subscribeToSource;
	delete globalThis.Pebble.invokeAction;
	cloudflare.clef = originalClef;
	cloudflare.clairic = originalClairic;
	vi.restoreAllMocks();
});

describe("smart home tool", () => {
	it("stays hidden until a supported plugin is installed", () => {
		expect(tool.available()).toBe(false);
		expect(tools.available().some(entry => entry.name === "smart_home")).toBe(false);

		setPlugins([huePlugin()]);
		expect(tool.available()).toBe(true);
		expect(tools.available().some(entry => entry.name === "smart_home")).toBe(true);
		expect(tools.criteria().smart_home).toBe(tool.criteria);
		const schema = tools.chatTools().find(entry => entry.name === "smart_home");
		expect(schema.parameters.properties).toEqual({});
	});

	it("describes itself as controlling devices inside or attached to the home", () => {
		expect(tool.description).toContain("inside or attached");
		expect(tool.criteria).toContain("inside or attached");
		expect(tool.criteria).toContain("TV");
		expect(tool.criteria).toContain("house");
	});

	it("reads the device catalog and asks Clef for the device and action", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		const clef = installClef([{ device: { choice: "d0" }, action: { choice: "off" } }]);
		installInvoke();

		await run({ prompt: "turn off the desk lamp" });

		expect(clef).toHaveLength(1);
		expect(clef[0].state).toContain("turn off the desk lamp");
		expect(clef[0].questions.device.criteria.catalog).toContain("No specific device");
		expect(clef[0].questions.device.criteria.d0).toContain("Hue light");
		expect(clef[0].questions.device.criteria.d0).toContain("Desk Lamp");
		expect(clef[0].questions.action.criteria.off).toBeTruthy();
		expect(clef[0].questions.action.criteria.none).toBeUndefined();
	});

	it("turns a named Hue light off", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "off" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn off the desk lamp" });

		expect(calls[0]).toEqual({
			plugin: HUE,
			action: "set_on",
			args: { item: "light", instanceId: "7", on: false },
		});
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Turned off Desk Lamp.");
	});

	it("routes a TV to Google Home from the device catalog", async () => {
		setPlugins([huePlugin(), googlePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
			"home/device": [googleDevice("tv-1", "Living Room TV", "Living Room", "tv", true, null)],
			"home/automation": [],
		});
		const clef = installClef([{ device: { choice: "d1" }, action: { choice: "off" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn off the TV" });

		expect(clef[0].questions.device.criteria.d0).toContain("Hue light");
		expect(clef[0].questions.device.criteria.d1).toContain("Google Home tv");
		expect(clef[0].questions.device.criteria.d1).toContain("Living Room TV");
		expect(calls[0]).toEqual({
			plugin: GOOGLE,
			action: "turn_off",
			args: { id: "tv-1" },
		});
		expect(result.text).toBe("Turned off Living Room TV.");
	});

	it("sets Google Home brightness with Clairic", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [googleDevice("light-1", "Kitchen Lights", "Kitchen", "light", true, 60)],
			"home/automation": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "brightness" } }]);
		const clairic = installClairic({ value: { value: 40 } });
		const calls = installInvoke();

		const result = await run({ prompt: "set the kitchen lights to 40%" });

		expect(clairic).toHaveLength(1);
		expect(clairic[0].fields.value.type).toBe("number");
		expect(calls[0]).toEqual({
			plugin: GOOGLE,
			action: "set_brightness",
			args: { id: "light-1", brightness_pct: 40 },
		});
		expect(result.text).toBe("Set Kitchen Lights to 40%.");
	});

	it("does not call Clairic for on or off", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [googleDevice("tv-1", "Living Room TV", "Living Room", "tv", true, null)],
			"home/automation": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "off" } }]);
		installClairic({});
		installInvoke();

		await run({ prompt: "turn off the TV" });
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});

	it("omits offline Google Home devices from the catalog", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [
				googleOnlineDevice("tv-offline", "Offline TV", "Living Room", "tv", false, false),
				googleOnlineDevice("tv-online", "Online TV", "Living Room", "tv", false, true),
			],
			"home/automation": [],
		});
		const clef = installClef([{ device: { choice: "d0" }, action: { choice: "on" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn on the TV" });

		expect(clef[0].questions.device.criteria.d0).toContain("Online TV");
		expect(JSON.stringify(clef[0].questions.device.criteria)).not.toContain("Offline TV");
		expect(calls[0].args).toEqual({ id: "tv-online" });
		expect(result.text).toBe("Turned on Online TV.");
	});

	it("omits unavailable Home Assistant entities from the catalog", async () => {
		setPlugins([homeAssistantPlugin()]);
		installSources({
			"agent/entity": [
				haEntity("light.offline", "Offline Light", "light", "unavailable"),
				haEntity("light.online", "Online Light", "light", "on"),
			],
		});
		const clef = installClef([{ device: { choice: "d0" }, action: { choice: "on" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn on the light" });

		expect(clef[0].questions.device.criteria.d0).toContain("Online Light");
		expect(JSON.stringify(clef[0].questions.device.criteria)).not.toContain("Offline Light");
		expect(calls[0].args).toEqual({
			domain: "light",
			service: "turn_on",
			target: { entity_id: ["light.online"] },
		});
		expect(result.text).toBe("Turned on Online Light.");
	});

	it("controls a Home Assistant entity by selected entity id", async () => {
		setPlugins([homeAssistantPlugin()]);
		installSources({
			"agent/entity": [haEntity("light.kitchen", "Kitchen Lights", "light", "off")],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "on" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn on the kitchen lights" });

		expect(calls[0]).toEqual({
			plugin: HOME_ASSISTANT,
			action: "call_service",
			args: {
				domain: "light",
				service: "turn_on",
				target: { entity_id: ["light.kitchen"] },
			},
		});
		expect(result.text).toBe("Turned on Kitchen Lights.");
	});

	it("sets a Home Assistant thermostat with extracted value, unit and mode", async () => {
		setPlugins([homeAssistantPlugin()]);
		installSources({
			"agent/entity": [haEntity("climate.hall", "Hallway Thermostat", "climate", "heat")],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "thermostat" } }]);
		installClairic({
			value: { value: 70 },
			unit: { value: "fahrenheit" },
			mode: { value: "heat" },
		});
		const calls = installInvoke();

		const result = await run({ prompt: "set the hallway thermostat to 70 fahrenheit in heat mode" });

		expect(calls.map(call => call.args)).toEqual([
			{
				domain: "climate",
				service: "set_temperature",
				data: { temperature: 70 },
				target: { entity_id: ["climate.hall"] },
			},
			{
				domain: "climate",
				service: "set_hvac_mode",
				data: { hvac_mode: "heat" },
				target: { entity_id: ["climate.hall"] },
			},
		]);
		expect(result.text).toBe("Set Hallway Thermostat to 70°F in heat mode.");
	});

	it("sets a Google Home thermostat in Fahrenheit", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [googleThermostat("thermo-1", "Hallway", "Hallway", "heat", 20)],
			"home/automation": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "thermostat" } }]);
		installClairic({
			value: { value: 70 },
			unit: { value: "fahrenheit" },
			mode: { value: "heat" },
		});
		const calls = installInvoke();

		const result = await run({ prompt: "set the hallway thermostat to 70 fahrenheit in heat mode" });

		expect(calls[0]).toEqual({
			plugin: GOOGLE,
			action: "set_thermostat",
			args: { id: "thermo-1", temperature_f: 70, mode: "heat" },
		});
		expect(result.text).toBe("Set Hallway to 70°F in heat mode.");
	});

	it("reads status from the catalog", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", true, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "status" } }]);
		installInvoke();

		const result = await run({ prompt: "is the desk lamp on?" });
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Desk Lamp is on at 50%.");
	});

	it("lists the device catalog when Clef chooses catalog", async () => {
		setPlugins([huePlugin(), googlePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
			"home/device": [googleDevice("tv-1", "Living Room TV", "Living Room", "tv", true, null)],
			"home/automation": [],
		});
		installClef([{ device: { choice: "catalog" } }]);
		installInvoke();

		const result = await run({ prompt: "what smart-home devices do I have?" });
		expect(result.ok).toBe(true);
		expect(result.text).toContain("Hue: Desk Lamp (off)");
		expect(result.text).toContain("Google Home: Living Room TV (Living Room, on)");
	});

	it("marks volume-only Google Home devices as power unknown", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [{
				instanceId: "spk-1",
				properties: {
					name: { shortText: { text: "Kitchen Speaker" } },
					room: { shortText: { text: "Kitchen" } },
					type: { shortText: { text: "speaker" } },
					volume: { numericValue: { value: 40, unit: "%", min: 0, max: 100 } },
				},
			}],
			"home/automation": [],
		});
		const clef = installClef([{ device: { choice: "catalog" } }]);
		installInvoke();

		const result = await run({ prompt: "what smart-home devices do I have?" });

		expect(clef[0].questions.device.criteria.d0).toContain("Power state: not reported by the plugin.");
		expect(result.text).toContain("Kitchen Speaker (Kitchen, power unknown)");
	});

	it("summarizes status when Clef chooses the catalog for a state question", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", true, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		installClef([{ device: { choice: "catalog" }, action: { choice: "status" } }]);
		installInvoke();

		const result = await run({ prompt: "what is on?" });
		expect(result.ok).toBe(true);
		expect(result.text).toContain("Desk Lamp is on at 50%.");
	});

	it("reports an unsupported action chosen for a device", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [googleDevice("tv-1", "Living Room TV", "Living Room", "tv", true, null)],
			"home/automation": [],
		});
		const clef = installClef([
			{ device: { choice: "d0" }, action: { choice: "brightness" } },
			{ action: { choice: "none" } },
		]);
		const calls = installInvoke();

		const result = await run({ prompt: "dim the TV" });

		expect(clef).toHaveLength(2);
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Living Room TV can't do that.");
		expect(calls).toHaveLength(0);
	});

	it("asks for a brightness value when Clairic returns none", async () => {
		setPlugins([googlePlugin()]);
		installSources({
			"home/device": [googleDevice("light-1", "Kitchen Lights", "Kitchen", "light", true, 60)],
			"home/automation": [],
		});
		installClef([{ device: { choice: "d0" }, action: { choice: "brightness" } }]);
		installClairic({});
		const calls = installInvoke();

		const result = await run({ prompt: "dim the kitchen lights" });

		expect(result.ok).toBe(false);
		expect(result.error).toBe("What brightness percentage?");
		expect(calls).toHaveLength(0);
	});

	it("reports when no devices are found", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		installClef([{ device: { choice: "catalog" } }]);
		installInvoke();

		const result = await run({ prompt: "turn off the lights" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("couldn't find any smart-home devices");
	});

	it("reports a Clef failure", async () => {
		setPlugins([huePlugin()]);
		installSources({
			"home/light": [hueLight("7", "Desk Lamp", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
		});
		cloudflare.clef = installClefError({ code: "bad-clef" });
		installInvoke();

		const result = await run({ prompt: "turn off the desk lamp" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("couldn't work out which smart-home device");
	});

	it("keeps duplicate names distinct by provider in the catalog", async () => {
		setPlugins([huePlugin(), homeAssistantPlugin()]);
		installSources({
			"home/light": [hueLight("7", "Kitchen Lights", false, 50)],
			"home/room_lights": [],
			"home/home_lights": [],
			"agent/entity": [haEntity("light.kitchen", "Kitchen Lights", "light", "off")],
		});
		const clef = installClef([{ device: { choice: "d1" }, action: { choice: "on" } }]);
		const calls = installInvoke();

		const result = await run({ prompt: "turn on the kitchen lights" });

		expect(clef[0].questions.device.criteria.d0).toContain("Hue light");
		expect(clef[0].questions.device.criteria.d1).toContain("Home Assistant light");
		expect(calls[0].plugin).toBe(HOME_ASSISTANT);
		expect(calls[0].action).toBe("call_service");
		expect(result.text).toBe("Turned on Kitchen Lights.");
	});
});
