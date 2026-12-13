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
 * Writes docs/eval/results/smart-home.json.
 *
 * Usage:
 *   npm run eval -- smart-home
 *   npm run eval -- smart-home --only=sh-hue-desk-off,sh-google-tv-off   # check only
 *   npm run eval -- smart-home --dry
 *   npm run eval -- smart-home --config=<path>
 *
 * Exit codes:
 *   0  every case passed
 *   1  a case failed or errored
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { SMART_HOME } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'smart-home');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
    quiet: true,
    pebbleExtra: {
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
            const started = performance.now();
            let result;
            if (request.action === 'get_state') {
                const id = request.args && request.args.entity_id;
                const state = HA_STATE[id] || { state: 'unknown', attributes: {} };
                result = { ok: true, text: JSON.stringify(state) };
            } else {
                result = { ok: true, text: 'ok' };
            }
            // The stub's recorded call is the decision the app made: it is what
            // would have gone to the installed plugin.
            currentCalls.push({
                plugin: request.plugin,
                action: request.action,
                args: request.args || {},
                result: result,
                ms: Math.round(performance.now() - started),
            });
            return Promise.resolve(result);
        },
    },
});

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

// What the runner seeds, in brief: every case sees the same stubbed catalog,
// with no location and no preferred units.
const FIXTURE_SOURCES = {
    hue: { light: HUE_LIGHTS.length, room_lights: HUE_ROOMS.length, home_lights: HUE_HOME.length },
    google_home: { device: GOOGLE_DEVICES.length, automation: GOOGLE_AUTOMATIONS.length },
    home_assistant: { entity: HA_ENTITIES.length },
};
const FIXTURE_ENTRIES = Object.keys(FIXTURE_SOURCES).reduce((total, provider) =>
    total + Object.keys(FIXTURE_SOURCES[provider]).reduce((sum, item) =>
        sum + FIXTURE_SOURCES[provider][item], 0), 0);

function fixtureFor(item) {
    return {
        catalog: {
            entries: FIXTURE_ENTRIES,
            sources: FIXTURE_SOURCES,
            plugins: PLUGINS.map(plugin => plugin.name),
        },
        bridge: 'stubbed plugin bridge: enumeratePlugins, subscribeToSource, invokeAction',
        location: null,
        units: item.units || '',
        now: new Date().toISOString(),
    };
}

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

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

// The case being recorded right now. The model wrappers run inside the awaited
// flow, so exactly one case is active at a time.
let active = null;
let stats = null;
// The first model call that failed after its retries: the case could not be
// completed, which is an error rather than a failed expectation.
let modelError = null;

function resetStats() {
    stats = {
        clef: 0,
        clairic: 0,
        catalogSize: 0,
        catalogText: '',
    };
    modelError = null;
}

// Clef gets the whole device catalog as one criterion per device. That is far
// too big to record, so the chain keeps the entry Clef chose, the few it
// weighed most (by the probabilities it returned) and the catalog option that
// is always offered, plus how many entries the catalog had.
const CANDIDATE_LIMIT = 4;

function deviceKeys(question) {
    const criteria = (question && question.criteria) || {};
    return Object.keys(criteria).filter(key => key !== 'catalog');
}

function probabilityOf(probabilities, key) {
    const value = Number(probabilities[key]);
    return Number.isFinite(value) ? value : 0;
}

function deviceQuestion(question, answer) {
    const criteria = question.criteria || {};
    const probabilities = (answer && answer.probabilities) || {};
    const chosen = (answer && answer.choice) || null;
    const ranked = Object.keys(probabilities)
        .filter(key => key !== chosen && Object.prototype.hasOwnProperty.call(criteria, key))
        .sort((a, b) => probabilityOf(probabilities, b) - probabilityOf(probabilities, a) ||
            (a < b ? -1 : (a > b ? 1 : 0)));
    const kept = [];
    if (Object.prototype.hasOwnProperty.call(criteria, 'catalog')) kept.push('catalog');
    if (chosen && kept.indexOf(chosen) === -1) kept.push(chosen);
    for (const key of ranked) {
        if (kept.length >= CANDIDATE_LIMIT + 2) break;
        if (kept.indexOf(key) !== -1) continue;
        kept.push(key);
    }
    const subset = {};
    for (const key of kept) subset[key] = criteria[key];
    return {
        type: question.type,
        instructions: question.instructions,
        catalogSize: deviceKeys(question).length,
        criteria: subset,
    };
}

function questionsFor(questions, answers) {
    const out = {};
    for (const key of Object.keys(questions || {})) {
        const question = questions[key] || {};
        out[key] = key === 'device' && question.criteria ?
            deviceQuestion(question, answers && answers[key]) :
            question;
    }
    return out;
}

function clefLabel(questions) {
    if (questions && questions.device && questions.action) return 'device+action';
    if (questions && questions.action) return 'action-repair';
    return 'clef';
}

function decisionFor(questions, answers) {
    if (!answers) return null;
    const out = {};
    if (questions && questions.device) {
        const criteria = (questions.device && questions.device.criteria) || {};
        const answer = answers.device || {};
        const key = answer.choice || null;
        out.device = {
            key: key,
            entry: key && Object.prototype.hasOwnProperty.call(criteria, key) ? criteria[key] : null,
        };
    }
    if (questions && questions.action) {
        const answer = answers.action || {};
        out.action = answer.choice || null;
    }
    return out;
}

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const label = clefLabel(questions);
    stats.clef++;
    if (questions && questions.device && questions.device.criteria) {
        const keys = deviceKeys(questions.device);
        stats.catalogSize = keys.length;
        stats.catalogText = keys.map(key => questions.device.criteria[key]).join('\n');
    }
    callWithRetry(() => run(cb => baseClef(state, questions, cb))).then(outcome => {
        const ms = Math.round(performance.now() - started);
        if (outcome.err && !modelError) modelError = outcome.err;
        if (active) {
            const answers = outcome.value ? outcome.value.answers : null;
            active.step('clef', {
                label,
                in: { state, questions: questionsFor(questions, answers) },
                out: outcome.value ? { answers } : null,
                ms,
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
            const decision = decisionFor(questions, answers);
            if (decision) active.step('decision', { label, out: decision });
        }
        callback(outcome.err, outcome.value);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    stats.clairic++;
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        const ms = Math.round(performance.now() - started);
        if (outcome.err && !modelError) modelError = outcome.err;
        if (active) {
            active.step('clairic', {
                label: 'smart-home-args',
                in: { state, fields, referenceDate: referenceDate === undefined ? null : referenceDate },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms,
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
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

function callMatches(expected, actual) {
    if (expected.provider && actual.provider !== expected.provider) return false;
    if (expected.action && actual.action !== expected.action) return false;
    if (expected.args && !deepMatch(actual.args, expected.args)) return false;
    return true;
}

function runChecks(rec, item, row) {
    if (item.expectClefCalls != null) {
        rec.check('expectClefCalls', item.expectClefCalls, row.clef, row.clef === item.expectClefCalls);
    }
    if (item.expectClairicCalls != null) {
        rec.check('expectClairicCalls', item.expectClairicCalls, row.clairicCalls,
            row.clairicCalls === item.expectClairicCalls);
    }
    if (item.expectDeviceCountAtLeast != null) {
        rec.check('expectDeviceCountAtLeast', item.expectDeviceCountAtLeast, row.catalogSize,
            row.catalogSize >= item.expectDeviceCountAtLeast);
    }
    if (item.expectCatalogContains) {
        const found = textHas(stats.catalogText, item.expectCatalogContains);
        rec.check('expectCatalogContains', item.expectCatalogContains,
            { entries: row.catalogSize, contains: found }, found);
    }
    if (item.expectNoCalls) {
        rec.check('expectNoCalls', [], row.calls, row.calls.length === 0);
    }
    if (item.expectErrorContains) {
        rec.check('expectErrorContains', item.expectErrorContains, row.error,
            textHas(row.error, item.expectErrorContains));
    }
    if (item.expectReplyContains) {
        const shown = row.reply || row.error;
        rec.check('expectReplyContains', item.expectReplyContains, shown,
            textHas(shown, item.expectReplyContains));
    }
    if (item.expectCalls) {
        if (row.calls.length !== item.expectCalls.length) {
            rec.check('expectCalls', item.expectCalls.length, row.calls.length, false);
        } else {
            for (let i = 0; i < item.expectCalls.length; i++) {
                rec.check('expectCalls', item.expectCalls[i], row.calls[i],
                    callMatches(item.expectCalls[i], row.calls[i]));
            }
        }
    } else if (!item.expectNoCalls) {
        if (item.expectProvider) {
            rec.check('expectProvider', item.expectProvider, row.provider, row.provider === item.expectProvider);
        }
        if (item.expectAction) {
            // Clef picks the action in the same decision call that picks the
            // device, so a wrong action is a routing failure here, not an
            // extraction one.
            rec.check('expectAction', item.expectAction, row.action, row.action === item.expectAction, 'routing');
        }
        if (item.expectArgs) {
            const args = row.calls[0] && row.calls[0].args;
            rec.check('expectArgs', item.expectArgs, args, deepMatch(args, item.expectArgs));
        }
    }
}

const selected = makeSelected(ONLY);

async function runCase(item) {
    resetStats();
    currentCalls = [];
    smartHome.reset();
    const rec = beginCase(item, { prompt: item.prompt, fixture: fixtureFor(item) });
    active = rec;
    const started = performance.now();
    const ctx = {
        prompt: item.prompt,
        resolvedPrompt: item.prompt,
        units: item.units || '',
    };
    let result = null;
    let thrown = null;
    try {
        result = await new Promise(resolve => smartHome.run({}, ctx, resolve));
    } catch (error) {
        thrown = error;
    }
    const ms = Math.round(performance.now() - started);
    const calls = currentCalls.map(call => ({
        provider: providerForPlugin(call.plugin),
        action: call.action,
        args: call.args,
    }));
    const row = {
        provider: calls.length ? calls[0].provider : null,
        action: calls.length ? calls[0].action : null,
        calls: calls,
        reply: (result && result.text) || '',
        error: result && result.ok === false ? (result.error || 'smart-home tool failed') : null,
        clef: stats.clef,
        clairicCalls: stats.clairic,
        catalogSize: stats.catalogSize,
    };
    for (const call of currentCalls) {
        rec.step('tool', {
            label: providerForPlugin(call.plugin),
            in: { plugin: call.plugin, action: call.action, args: call.args },
            out: { ok: call.result.ok, text: call.result.text },
            ms: call.ms,
        });
    }
    rec.step('reply', {
        out: { ok: !!(result && result.ok), text: row.reply, error: row.error },
    });
    runChecks(rec, item, row);
    if (modelError) {
        rec.error(errorInfo(modelError).message, errorCause(modelError));
    } else if (thrown) {
        rec.error(errorInfo(thrown).message, 'app');
    }
    rec.end({ ms, reply: row.reply || row.error || '' });
    active = null;
    return rec;
}

const probes = selected(SMART_HOME);
if (!probes.length) {
    die('no matching smart-home cases: ' + ONLY);
}

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

console.error(EVAL_ID + ': ' + probes.length + ' case(s), ' + FIXTURE_ENTRIES +
    ' stubbed catalog entries; clef ' + CLEF_MODEL + ', clairic ' + CLAIRIC_MODEL);

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    console.error('running ' + item.id);
    cases.push(await runCase(item));
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
