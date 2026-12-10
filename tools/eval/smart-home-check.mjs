#!/usr/bin/env node
/**
 * Smart-home evaluation.
 *
 * Builds one large device catalog from stubbed Hue, Google Home, and Home
 * Assistant Bridge source payloads, then runs the production smart_home tool
 * with live Clef and Clairic. Clef chooses the device and action; Clairic
 * extracts brightness, colour temperature, volume, and thermostat values. The
 * plugin bridge is stubbed so the test can assert the exact provider, action
 * and arguments that would be sent to each installed plugin.
 *
 * Usage:
 *   npm run eval:smart-home
 *   npm run eval:smart-home -- --only=sh-hue-desk-off,sh-google-tv-off
 *   npm run eval:smart-home -- --dry
 *   npm run eval:smart-home -- --strict
 *   npm run eval:smart-home -- --config=<path>
 *
 * Exit codes:
 *   0  all cases matched (or --strict was not set)
 *   1  --strict and a case failed
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { SMART_HOME } from './cases.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const rawLog = console.log;
console.log = function() {
    const first = String(arguments[0] || '');
    if (first.indexOf('[agent] ') === 0)
        return;
    rawLog.apply(console, arguments);
};

function argValue(name, fallback) {
    const prefix = '--' + name + '=';
    const found = argv.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
}

const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const { creds, source } = loadCredentials(argValue('config', null));

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
};

const store = new Map([['clay-settings', JSON.stringify(clay)]]);
globalThis.localStorage = {
    getItem(key) {
        return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
        store.set(key, String(value));
    },
    removeItem(key) {
        store.delete(key);
    },
    clear() {
        store.clear();
        store.set('clay-settings', JSON.stringify(clay));
    },
};

globalThis.XMLHttpRequest = class {
    constructor() {
        this.headers = {};
        this.status = 0;
        this.responseText = '';
        this.timeout = 0;
    }
    open(method, url) {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name, value) {
        this.headers[name] = value;
    }
    send(body) {
        const controller = new AbortController();
        this.controller = controller;
        if (this.timeout) {
            this.timer = setTimeout(() => {
                controller.abort();
                if (this.ontimeout) this.ontimeout();
            }, this.timeout);
        }
        fetch(this.url, { method: this.method, headers: this.headers, body, signal: controller.signal })
            .then(async response => {
                this.status = response.status;
                this.responseText = await response.text();
                if (this.timer) clearTimeout(this.timer);
                if (this.onload) this.onload();
            })
            .catch(error => {
                if (this.timer) clearTimeout(this.timer);
                if (error.name === 'AbortError') {
                    if (this.ontimeout) this.ontimeout();
                } else if (this.onerror) {
                    this.onerror();
                }
            });
    }
    abort() {
        if (this.controller) this.controller.abort();
    }
};

const smartHome = require('../../src/pkjs/agent/smart-home.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');

const HUE = smartHome.HUE_UUID;
const GOOGLE = smartHome.GOOGLE_HOME_UUID;
const HOME_ASSISTANT = smartHome.HOME_ASSISTANT_UUID;

function hueSource(id, name, on, brightness) {
    return {
        instanceId: id,
        properties: {
            name: { shortText: { text: name } },
            on: { boolean: { value: on } },
            brightness: { numericValue: { value: brightness, unit: '%', min: 0, max: 100 } },
        },
    };
}

function googleSource(id, name, room, type, options) {
    const opts = options || {};
    const properties = {
        name: { shortText: { text: name } },
        room: { shortText: { text: room } },
        type: { shortText: { text: type } },
    };
    if (opts.on !== undefined) properties.on = { boolean: { value: opts.on } };
    if (opts.online !== undefined) properties.online = { boolean: { value: opts.online } };
    if (opts.brightness !== undefined) {
        properties.brightness = { numericValue: { value: opts.brightness, unit: '%', min: 0, max: 100 } };
    }
    if (opts.color_temperature !== undefined) {
        properties.color_temperature = { numericValue: { value: opts.color_temperature, unit: 'K' } };
    }
    if (opts.volume !== undefined) {
        properties.volume = { numericValue: { value: opts.volume, unit: '%', min: 0, max: 100 } };
    }
    if (opts.muted !== undefined) properties.muted = { boolean: { value: opts.muted } };
    if (opts.locked !== undefined) properties.locked = { boolean: { value: opts.locked } };
    if (opts.thermostat_mode !== undefined) {
        properties.thermostat_mode = { shortText: { text: opts.thermostat_mode } };
    }
    if (opts.setpoint !== undefined) {
        properties.setpoint = { numericValue: { value: opts.setpoint, unit: '°C' } };
    }
    if (opts.manually_runnable !== undefined) {
        properties.manually_runnable = { boolean: { value: opts.manually_runnable } };
    }
    return { instanceId: id, properties };
}

const HA_STATE = {};
function haSource(id, name, domain, state, unit, attributes) {
    const properties = {
        name: { shortText: { text: name } },
        entity_id: { shortText: { text: id } },
        domain: { shortText: { text: domain } },
        state: { shortText: { text: state } },
    };
    if (unit) properties.unit = { shortText: { text: unit } };
    if (state === 'on' || state === 'off') {
        properties.on = { boolean: { value: state === 'on' } };
    }
    const attrs = attributes || {};
    attrs.friendly_name = attrs.friendly_name || name;
    if (unit && attrs.unit_of_measurement === undefined) {
        attrs.unit_of_measurement = unit;
    }
    HA_STATE[id] = { state, attributes: attrs };
    return { instanceId: id, properties };
}

const HUE_LIGHTS = [
    hueSource('hue-desk', 'Desk Lamp', false, 40),
    hueSource('hue-porch', 'Porch Light', true, 80),
    hueSource('hue-kitchen-ceiling', 'Kitchen Ceiling', true, 100),
    hueSource('hue-kitchen-counter', 'Kitchen Counter', false, 60),
    hueSource('hue-bedroom', 'Bedroom Lamp', false, 30),
    hueSource('hue-living-floor', 'Living Room Floor Lamp', true, 70),
    hueSource('hue-hall', 'Hallway Light', false, 50),
    hueSource('hue-office', 'Office Lamp', true, 90),
    hueSource('hue-garage', 'Garage Light', false, 100),
    hueSource('hue-tv-backlight', 'TV Backlight', true, 60),
];
const HUE_ROOMS = [
    hueSource('hue-room-kitchen', 'Kitchen', true, 80),
    hueSource('hue-room-living', 'Living Room', true, 60),
    hueSource('hue-room-bedroom', 'Bedroom', false, 0),
];
const HUE_HOME = [
    hueSource('hue-home', 'All Hue lights', false, 0),
];

const GOOGLE_DEVICES = [
    googleSource('google-tv-living', 'Living Room TV', 'Living Room', 'tv', {
        on: true, online: false,
    }),
    googleSource('google-tv-living-2', 'Living Room TV 2', 'Living Room', 'tv', {
        on: false, online: true,
    }),
    googleSource('google-clock-bedroom', 'Bedroom Clock', 'Bedroom', 'display', {
        volume: 55,
    }),
    googleSource('google-tv-kitchen', 'Kitchen TV', 'Kitchen', 'tv', {
        on: false, online: true,
    }),
    googleSource('google-speaker-kitchen', 'Kitchen Speaker', 'Kitchen', 'speaker', {
        on: true, volume: 40, muted: false,
    }),
    googleSource('google-speaker-living', 'Living Room Speaker', 'Living Room', 'speaker', {
        on: true, volume: 30, muted: false,
    }),
    googleSource('google-light-kitchen', 'Kitchen Lights', 'Kitchen', 'light', {
        on: true, brightness: 80, color_temperature: 3000,
    }),
    googleSource('google-light-bedroom', 'Bedroom Lamp', 'Bedroom', 'light', {
        on: true, brightness: 50, color_temperature: 2700,
    }),
    googleSource('google-light-reading', 'Reading Lamp', 'Living Room', 'light', {
        on: true, brightness: 40, color_temperature: 2900,
    }),
    googleSource('google-lock-front', 'Front Door', 'Entry', 'lock', { locked: true }),
    googleSource('google-lock-side', 'Side Door', 'Entry', 'lock', { locked: true }),
    googleSource('google-thermostat-hall', 'Hallway Thermostat', 'Hallway', 'thermostat', {
        thermostat_mode: 'heat', setpoint: 20,
    }),
    googleSource('google-scene-movie', 'Movie Night', 'Living Room', 'scene', {}),
    googleSource('google-outlet-coffee', 'Coffee Maker', 'Kitchen', 'outlet', { on: false }),
];
const GOOGLE_AUTOMATIONS = [
    googleSource('google-auto-goodnight', 'Goodnight', '', 'automation', { manually_runnable: true }),
];

const HA_ENTITIES = [
    haSource('light.kitchen', 'Kitchen Lights', 'light', 'on', '', { brightness: 180 }),
    haSource('light.garage', 'Garage Light', 'light', 'off'),
    haSource('light.bedroom', 'Bedroom Lamp', 'light', 'on', '', { brightness: 100 }),
    haSource('light.basement', 'Basement Light', 'light', 'off'),
    haSource('light.porch', 'Porch Light', 'light', 'on', '', { brightness: 200 }),
    haSource('switch.ceiling_fan', 'Ceiling Fan', 'switch', 'off'),
    haSource('fan.bedroom_fan', 'Bedroom Fan', 'fan', 'off'),
    haSource('switch.space_heater', 'Space Heater', 'switch', 'off'),
    haSource('switch.sprinklers', 'Sprinklers', 'switch', 'off'),
    haSource('lock.front_door', 'Front Door', 'lock', 'locked'),
    haSource('lock.back_door', 'Back Door', 'lock', 'unlocked'),
    haSource('cover.living_blinds', 'Living Room Blinds', 'cover', 'closed'),
    haSource('cover.garage_door', 'Garage Door', 'cover', 'closed'),
    haSource('climate.office', 'Office Thermostat', 'climate', 'heat'),
    haSource('climate.landing', 'Landing Thermostat', 'climate', 'heat'),
    haSource('media_player.bedroom_tv', 'Bedroom TV', 'media_player', 'on'),
    haSource('scene.movie_night', 'Movie Night', 'scene', 'scening'),
    haSource('scene.cinema_time', 'Cinema Time', 'scene', 'scening'),
    haSource('automation.goodnight', 'Goodnight', 'automation', 'on'),
    haSource('automation.sleep_mode', 'Sleep Mode', 'automation', 'on'),
    haSource('script.bedtime', 'Bedtime', 'script', 'off'),
    haSource('sensor.outdoor_temperature', 'Outdoor Temperature', 'sensor', '18', '°C'),
    haSource('sensor.living_temperature', 'Living Room Temperature', 'sensor', '21', '°C'),
    haSource('sensor.bedroom_humidity', 'Bedroom Humidity', 'sensor', '45', '%'),
    haSource('sensor.office_co2', 'Office CO2', 'sensor', '600', 'ppm'),
    haSource('sensor.kitchen_temperature', 'Kitchen Temperature', 'sensor', '22', '°C'),
    haSource('sensor.hallway_motion', 'Hallway Motion', 'binary_sensor', 'off'),
    haSource('sensor.front_door_contact', 'Front Door Contact', 'binary_sensor', 'off'),
    haSource('sensor.washer_state', 'Washer', 'sensor', 'idle'),
    haSource('sensor.dryer_state', 'Dryer', 'sensor', 'idle'),
    haSource('sensor.energy_today', 'Energy Today', 'sensor', '12.4', 'kWh'),
];

const FIXTURE = {
    hue: { light: HUE_LIGHTS, room_lights: HUE_ROOMS, home_lights: HUE_HOME },
    google: { device: GOOGLE_DEVICES, automation: GOOGLE_AUTOMATIONS },
    home_assistant: { entity: HA_ENTITIES },
};

const PLUGINS = [
    {
        uuid: HUE,
        name: 'Hue',
        actions: [{ name: 'set_on' }, { name: 'set_brightness' }],
        sources: [{ category: 'home', items: ['light', 'room_lights', 'home_lights'] }],
    },
    {
        uuid: GOOGLE,
        name: 'Google Home',
        actions: [
            { name: 'turn_on' }, { name: 'turn_off' }, { name: 'set_brightness' },
            { name: 'set_color_temperature' }, { name: 'set_volume' }, { name: 'set_muted' },
            { name: 'lock' }, { name: 'unlock' }, { name: 'set_thermostat' },
            { name: 'media_control' }, { name: 'activate_scene' }, { name: 'run_automation' },
        ],
        sources: [{ category: 'home', items: ['device', 'automation'] }],
    },
    {
        uuid: HOME_ASSISTANT,
        name: 'Home Assistant Bridge',
        actions: [
            { name: 'control_entity' }, { name: 'call_service' },
            { name: 'get_state' }, { name: 'list_states' },
        ],
        sources: [{ category: 'agent', items: ['entity', 'configured'] }],
    },
];

let currentCalls = [];

function sourceFor(options) {
    if (options.plugin === HUE) {
        if (options.item === 'light') return FIXTURE.hue.light;
        if (options.item === 'room_lights') return FIXTURE.hue.room_lights;
        if (options.item === 'home_lights') return FIXTURE.hue.home_lights;
    }
    if (options.plugin === GOOGLE) {
        if (options.item === 'device') return FIXTURE.google.device;
        if (options.item === 'automation') return FIXTURE.google.automation;
    }
    if (options.plugin === HOME_ASSISTANT) {
        if (options.item === 'entity') return FIXTURE.home_assistant.entity;
    }
    return null;
}

globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    getActiveWatchInfo() {
        return { platform: 'emery', model: 'emery', language: 'en-US' };
    },
    enumeratePlugins() {
        return PLUGINS;
    },
    subscribeToSource(options) {
        const instances = sourceFor(options);
        if (instances) {
            if (options.onData) options.onData({ instances });
        } else if (options.onError) {
            options.onError({ code: 'PLUGIN_UNAVAILABLE', message: 'missing fixture source' });
        }
        return { unsubscribe() {} };
    },
    invokeAction(request) {
        currentCalls.push({
            plugin: request.plugin,
            action: request.action,
            args: request.args || {},
        });
        if (request.action === 'get_state') {
            const id = request.args && request.args.entity_id;
            const state = HA_STATE[id] || { state: 'unknown', attributes: {} };
            return Promise.resolve({ ok: true, text: JSON.stringify(state) });
        }
        return Promise.resolve({ ok: true, text: 'ok' });
    },
};

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

let stats = null;

function resetStats() {
    stats = {
        clef: 0,
        clairic: 0,
        ms: 0,
        traces: [],
        catalogSize: 0,
        catalogText: '',
        catalogSample: '',
    };
}

function compactAnswer(answer) {
    if (!answer) return null;
    const out = {};
    for (const key of ['value', 'choice', 'noul', 'probabilities', 'confidence', 'p_null', 'span', 'grounding_method']) {
        if (Object.prototype.hasOwnProperty.call(answer, key)) {
            out[key] = answer[key];
        }
    }
    return out;
}

function compactAnswers(answers) {
    const out = {};
    for (const key of Object.keys(answers || {})) {
        out[key] = compactAnswer(answers[key]);
    }
    return out;
}

function clefStage(questions) {
    if (questions && questions.device) return 'smart-home-device';
    if (questions && questions.action) return 'smart-home-action';
    return 'clef';
}

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const stage = clefStage(questions);
    stats.clef++;
    if (questions && questions.device && questions.device.criteria) {
        const keys = Object.keys(questions.device.criteria).filter(key => key !== 'catalog');
        stats.catalogSize = keys.length;
        stats.catalogText = keys.map(key => questions.device.criteria[key]).join('\n');
        stats.catalogSample = keys.slice(0, 12).map(key => questions.device.criteria[key]).join('\n');
    }
    baseClef(state, questions, function(err, result) {
        const ms = performance.now() - started;
        stats.ms += ms;
        stats.traces.push({
            kind: 'clef',
            stage: stage,
            ms: Math.round(ms),
            state: state,
            questions: questions ? Object.keys(questions) : [],
            answers: compactAnswers(result && result.answers),
            error: err ? (err.message || String(err)) : null,
        });
        callback(err, result);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    stats.clairic++;
    baseClairic(state, fields, referenceDate, function(err, result) {
        const ms = performance.now() - started;
        stats.ms += ms;
        stats.traces.push({
            kind: 'clairic',
            stage: 'smart-home-args',
            ms: Math.round(ms),
            state: state,
            fields: fields ? Object.keys(fields) : [],
            answers: compactAnswers(result && result.answers),
            error: err ? (err.message || String(err)) : null,
        });
        callback(err, result);
    });
};

function providerForPlugin(uuid) {
    if (uuid === HUE) return 'hue';
    if (uuid === GOOGLE) return 'google_home';
    if (uuid === HOME_ASSISTANT) return 'home_assistant';
    return uuid;
}

function deepMatch(actual, expected) {
    if (Array.isArray(expected)) {
        if (!Array.isArray(actual) || actual.length !== expected.length) return false;
        for (let i = 0; i < expected.length; i++) {
            if (!deepMatch(actual[i], expected[i])) return false;
        }
        return true;
    }
    if (expected && typeof expected === 'object') {
        if (!actual || typeof actual !== 'object') return false;
        for (const key of Object.keys(expected)) {
            if (!deepMatch(actual[key], expected[key])) return false;
        }
        return true;
    }
    return actual === expected;
}

function textHas(value, needles) {
    const list = Array.isArray(needles) ? needles : [needles];
    const text = String(value || '');
    return list.every(needle => text.indexOf(needle) !== -1);
}

function check(item, row, caseStats) {
    const failures = [];
    if (item.expectClefCalls != null && row.clef !== item.expectClefCalls) {
        failures.push('clef calls=' + row.clef);
    }
    if (item.expectClairicCalls != null && row.clairicCalls !== item.expectClairicCalls) {
        failures.push('clairic calls=' + row.clairicCalls);
    }
    if (item.expectDeviceCountAtLeast != null && row.catalogSize < item.expectDeviceCountAtLeast) {
        failures.push('catalog=' + row.catalogSize);
    }
    if (item.expectCatalogContains && !textHas(caseStats.catalogText, item.expectCatalogContains)) {
        failures.push('catalog lacks "' + item.expectCatalogContains + '"');
    }
    if (item.expectNoCalls && row.calls.length) {
        failures.push('unexpected calls=' + row.calls.length);
    }
    if (item.expectErrorContains && !textHas(row.error, item.expectErrorContains)) {
        failures.push('error=' + (row.error || '-'));
    }
    if (item.expectReplyContains && !textHas(row.reply || row.error, item.expectReplyContains)) {
        failures.push('reply lacks "' + item.expectReplyContains + '"');
    }
    if (item.expectCalls) {
        if (row.calls.length !== item.expectCalls.length) {
            failures.push('calls=' + row.calls.length);
        } else {
            for (let i = 0; i < item.expectCalls.length; i++) {
                const expected = item.expectCalls[i];
                const actual = row.calls[i];
                if (expected.provider && actual.provider !== expected.provider) {
                    failures.push('call ' + (i + 1) + ' provider=' + actual.provider);
                }
                if (expected.action && actual.action !== expected.action) {
                    failures.push('call ' + (i + 1) + ' action=' + actual.action);
                }
                if (expected.args && !deepMatch(actual.args, expected.args)) {
                    failures.push('call ' + (i + 1) + ' args=' + JSON.stringify(actual.args));
                }
            }
        }
    } else if (!item.expectNoCalls) {
        if (item.expectProvider && row.provider !== item.expectProvider) {
            failures.push('provider=' + (row.provider || '-'));
        }
        if (item.expectAction && row.action !== item.expectAction) {
            failures.push('action=' + (row.action || '-'));
        }
        if (item.expectArgs) {
            const args = row.calls[0] && row.calls[0].args;
            if (!deepMatch(args, item.expectArgs)) {
                failures.push('args=' + JSON.stringify(args));
            }
        }
    }
    return failures;
}

function selected(list) {
    if (!ONLY) return list;
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

async function runCase(item) {
    resetStats();
    currentCalls = [];
    smartHome.reset();
    const started = performance.now();
    const ctx = {
        prompt: item.prompt,
        resolvedPrompt: item.prompt,
        units: item.units || '',
    };
    const result = await new Promise(resolve => smartHome.run({}, ctx, resolve));
    const ms = Math.round(performance.now() - started);
    const calls = currentCalls.map(call => ({
        provider: providerForPlugin(call.plugin),
        action: call.action,
        args: call.args,
    }));
    const row = {
        id: item.id,
        prompt: item.prompt,
        expect: item.expect || '',
        ok: false,
        provider: calls.length ? calls[0].provider : null,
        action: calls.length ? calls[0].action : null,
        calls: calls,
        reply: (result && result.text) || '',
        error: result && result.ok === false ? (result.error || 'smart-home tool failed') : null,
        clef: stats.clef,
        clairicCalls: stats.clairic,
        ms: ms,
        catalogSize: stats.catalogSize,
        catalogSample: stats.catalogSample,
        traces: stats.traces,
        failures: [],
    };
    row.failures = check(item, row, stats);
    row.ok = row.failures.length === 0;
    return row;
}

const probes = selected(SMART_HOME);
if (!probes.length) {
    die('no matching smart-home cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('clef: production smart-home device and action decisions');
console.log('clairic: production smart-home argument extraction');
console.log('catalog: ' + (HUE_LIGHTS.length + HUE_ROOMS.length + HUE_HOME.length +
    GOOGLE_DEVICES.length + GOOGLE_AUTOMATIONS.length + HA_ENTITIES.length) + ' fixture entries');
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('');

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

const rows = [];
let failures = 0;

for (const item of probes) {
    const row = await runCase(item);
    if (row.failures.length) failures++;
    rows.push(row);

    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     provider=' + (row.provider || '-') +
        ' action=' + (row.action || '-') +
        ' calls=' + row.clef + 'c/' + row.clairicCalls + 'r' +
        ' catalog=' + row.catalogSize +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + (row.reply || row.error || '').replace(/\s+/g, ' ').slice(0, 100));
    if (row.calls.length) {
        console.log('     plugin: ' + row.calls.map(call =>
            call.provider + ':' + call.action + ' ' + JSON.stringify(call.args)).join(' | '));
    }
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');
ensureOutDir();
const reportPath = path.join(OUT_DIR, 'smart-home-report.json');
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    family: 'smart-home',
    credentials: source,
    chatModel: creds.model,
    extractor: 'Clairic (production smart-home arguments)',
    catalog: {
        devices: rows.length ? rows[0].catalogSize : 0,
        providers: PLUGINS.length,
    },
    cases: rows,
    failures: failures,
});
console.log('report: ' + reportPath);

if (STRICT && failures) {
    process.exit(1);
}
