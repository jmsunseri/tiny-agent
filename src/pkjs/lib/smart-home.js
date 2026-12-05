/**
 * Smart-home bridge for installed Pebble plugins.
 *
 * Tiny does not hold smart-home credentials. The Hue, Google Home, and Home
 * Assistant Bridge plugins each own their sign-in and settings. This module
 * reads their device sources to build one catalog, then uses Clef to choose the
 * device and action and Clairic to extract the arguments. No provider or device
 * is chosen by matching words in the request.
 */

var cloudflare = require('../agent/cloudflare');
var log = require('../agent/log');

var HUE_UUID = '6f9c1a44-3d1e-4b8a-9c2f-0d5e7a1b3c40';
var GOOGLE_HOME_UUID = 'd93ea4f2-6bb2-4f51-a766-29dbe481c170';
var HOME_ASSISTANT_UUID = 'a74370b6-929c-4ec0-b7ee-2fc6fca8db57';

var LABELS = {
    hue: 'Hue',
    google_home: 'Google Home',
    home_assistant: 'Home Assistant'
};

// The catalog is passed to Clef as choice criteria. Keep the choice list
// bounded; a large Home Assistant install can expose hundreds of entities.
var MAX_DEVICES = 200;
var DISCOVERY_TTL_MS = 5000;

var ACTION_CRITERIA = {
    on: 'Turn the device on, power it on, resume it, or open it.',
    off: 'Turn the device off, power it off, stop it, or close it.',
    toggle: 'Toggle the device between on and off.',
    brightness: 'Set the light brightness to a percentage.',
    color_temp: 'Set the light colour temperature in Kelvin.',
    volume: 'Set the speaker volume to a percentage.',
    mute: 'Mute the speaker.',
    unmute: 'Unmute the speaker.',
    lock: 'Lock the lock.',
    unlock: 'Unlock the lock.',
    thermostat: 'Set a thermostat temperature or mode.',
    play: 'Start or resume media playback.',
    pause: 'Pause media playback.',
    stop: 'Stop media playback.',
    scene: 'Activate a scene.',
    script: 'Run a script.',
    automation: 'Run an automation or routine.',
    status: 'Read the current state of the device.',
    list: 'List the available smart-home devices.'
};

var ACTION_LABELS = {
    on: 'turn that on',
    off: 'turn that off',
    toggle: 'toggle that',
    brightness: 'change the brightness',
    color_temp: 'change the colour temperature',
    volume: 'change the volume',
    mute: 'mute that',
    unmute: 'unmute that',
    lock: 'lock that',
    unlock: 'unlock that',
    thermostat: 'set the thermostat',
    play: 'play that',
    pause: 'pause that',
    stop: 'stop that',
    scene: 'activate that scene',
    script: 'run that script',
    automation: 'run that automation',
    status: 'read that',
    list: 'list devices'
};

function text(value) {
    return String(value == null ? '' : value).trim();
}

function isArray(value) {
    return Object.prototype.toString.call(value) === '[object Array]';
}

function hasItem(list, item) {
    for (var i = 0; i < list.length; i++) {
        if (list[i] === item) {
            return true;
        }
    }
    return false;
}

function addItem(list, item) {
    if (!hasItem(list, item)) {
        list.push(item);
    }
}

function shortText(instance, key) {
    var prop = instance && instance.properties && instance.properties[key];
    return prop && prop.shortText && prop.shortText.text != null ?
        String(prop.shortText.text) : '';
}

function longText(instance, key) {
    var prop = instance && instance.properties && instance.properties[key];
    return prop && prop.longText && prop.longText.text != null ?
        String(prop.longText.text) : shortText(instance, key);
}

function booleanProperty(instance, key) {
    var prop = instance && instance.properties && instance.properties[key];
    return prop && prop.boolean && typeof prop.boolean.value === 'boolean' ?
        prop.boolean.value : null;
}

function numberProperty(instance, key) {
    var prop = instance && instance.properties && instance.properties[key];
    return prop && prop.numericValue && typeof prop.numericValue.value === 'number' ?
        prop.numericValue.value : null;
}

function hasAction(plugin, name) {
    var actions = (plugin && plugin.actions) || [];
    for (var i = 0; i < actions.length; i++) {
        if (actions[i] && actions[i].name === name) {
            return true;
        }
    }
    return false;
}

function hasSource(plugin, category, item) {
    var sources = (plugin && plugin.sources) || [];
    for (var i = 0; i < sources.length; i++) {
        var source = sources[i] || {};
        var items = source.items || [];
        if (source.category !== category) {
            continue;
        }
        for (var j = 0; j < items.length; j++) {
            if (items[j] === item) {
                return true;
            }
        }
    }
    return false;
}

function enumerate() {
    if (typeof Pebble === 'undefined' || typeof Pebble.enumeratePlugins !== 'function') {
        return [];
    }
    try {
        var list = Pebble.enumeratePlugins();
        return isArray(list) ? list : [];
    } catch (error) {
        return [];
    }
}

var DEFINITIONS = [
    {
        id: 'hue',
        name: LABELS.hue,
        uuid: HUE_UUID,
        matches: function(plugin) {
            return hasAction(plugin, 'set_on') && hasAction(plugin, 'set_brightness') &&
                hasSource(plugin, 'home', 'light');
        }
    },
    {
        id: 'google_home',
        name: LABELS.google_home,
        uuid: GOOGLE_HOME_UUID,
        matches: function(plugin) {
            return hasAction(plugin, 'turn_on') && hasAction(plugin, 'turn_off') &&
                hasSource(plugin, 'home', 'device');
        }
    },
    {
        id: 'home_assistant',
        name: LABELS.home_assistant,
        uuid: HOME_ASSISTANT_UUID,
        matches: function(plugin) {
            return hasAction(plugin, 'control_entity') && hasAction(plugin, 'call_service') &&
                hasSource(plugin, 'agent', 'entity');
        }
    }
];

function findPlugin(plugins, definition) {
    var i;
    for (i = 0; i < plugins.length; i++) {
        if (plugins[i] && plugins[i].uuid === definition.uuid) {
            return plugins[i];
        }
    }
    for (i = 0; i < plugins.length; i++) {
        if (plugins[i] && definition.matches(plugins[i])) {
            return plugins[i];
        }
    }
    return null;
}

var discovered = null;
var discoveredAt = 0;

function discover() {
    var now = Date.now();
    if (discovered && now - discoveredAt < DISCOVERY_TTL_MS) {
        return discovered;
    }
    var plugins = enumerate();
    var out = [];
    for (var i = 0; i < DEFINITIONS.length; i++) {
        var definition = DEFINITIONS[i];
        var plugin = findPlugin(plugins, definition);
        if (plugin) {
            out.push({
                id: definition.id,
                name: definition.name,
                uuid: plugin.uuid || definition.uuid,
                plugin: plugin
            });
        }
    }
    discovered = out;
    discoveredAt = now;
    return out;
}

function available() {
    return discover().length > 0;
}

function pluginError(result, provider) {
    result = result || {};
    var code = result.code || '';
    var detail = result.message || result.error || '';
    var name = provider ? provider.name : 'The smart-home plugin';
    if (code === 'AUTH_REQUIRED') {
        return {
            ok: false,
            code: code,
            error: 'Open the ' + name + ' plugin settings in the Pebble app and sign in.'
        };
    }
    if (code === 'PERMISSION_DENIED') {
        return {
            ok: false,
            code: code,
            error: 'Allow ' + name + ' access for Tiny Agent in the Pebble app, then try again.'
        };
    }
    if (code === 'RATE_LIMITED') {
        return { ok: false, code: code, error: name + ' is rate limited. Try again in a moment.' };
    }
    if (code === 'TIMEOUT') {
        return { ok: false, code: code, error: name + ' took too long to respond.' };
    }
    if (code === 'PLUGIN_UNAVAILABLE') {
        return {
            ok: false,
            code: code,
            error: name + ' is not available right now.' + (detail ? ' ' + detail : '')
        };
    }
    if (detail) {
        return { ok: false, code: code, error: detail };
    }
    return { ok: false, code: code, error: name + ' could not do that.' };
}

function invoke(provider, action, args, callback) {
    if (typeof Pebble === 'undefined' || typeof Pebble.invokeAction !== 'function') {
        callback({ ok: false, code: 'unavailable', error: provider.name + ' is not available right now.' });
        return;
    }
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: provider.uuid,
            action: action,
            args: args || {}
        });
    } catch (error) {
        callback({ ok: false, error: provider.name + ' failed: ' + (error && error.message) });
        return;
    }
    if (request && typeof request.then === 'function') {
        request.then(function(result) {
            if (result && result.ok === false) {
                callback(pluginError(result, provider));
                return;
            }
            callback({ ok: true, text: result && result.text, raw: result });
        }, function(error) {
            callback(pluginError(error, provider));
        });
        return;
    }
    if (request && typeof request === 'object' && request.ok === false) {
        callback(pluginError(request, provider));
        return;
    }
    if (request && typeof request === 'object' && request.ok === true) {
        callback({ ok: true, text: request.text, raw: request });
        return;
    }
    callback({ ok: true });
}

function readSource(provider, category, item, callback) {
    var done = false;
    var timer = null;
    var subscription = null;

    function finish(error, envelope) {
        if (done) {
            return;
        }
        done = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (subscription && typeof subscription.unsubscribe === 'function') {
            try {
                subscription.unsubscribe();
            } catch (e) {
                // The subscription is already over.
            }
        }
        if (error) {
            callback(pluginError(error, provider));
            return;
        }
        callback(null, envelope && isArray(envelope.instances) ? envelope.instances : []);
    }

    if (typeof Pebble === 'undefined' || typeof Pebble.subscribeToSource !== 'function') {
        callback({ ok: false, code: 'unavailable', error: provider.name + ' is not available right now.' });
        return;
    }

    timer = setTimeout(function() {
        finish({ code: 'TIMEOUT' });
    }, 8000);

    try {
        subscription = Pebble.subscribeToSource({
            plugin: provider.uuid,
            category: category,
            item: item,
            onData: function(envelope) {
                finish(null, envelope);
            },
            onError: function(error) {
                finish(error || { code: 'failed' });
            }
        });
        if (done && subscription && typeof subscription.unsubscribe === 'function') {
            try {
                subscription.unsubscribe();
            } catch (e) {
                // The subscription is already over.
            }
        }
    } catch (error) {
        finish(error || { code: 'failed' });
    }
}

function readAll(specs, callback) {
    var results = [];
    var done = 0;
    var firstError = null;
    var errors = 0;
    if (!specs.length) {
        callback(null, results);
        return;
    }
    for (var i = 0; i < specs.length; i++) {
        (function(index) {
            var spec = specs[index];
            readSource(spec.provider, spec.category, spec.item, function(error, instances) {
                results[index] = instances || [];
                if (error) {
                    errors++;
                    log.warn('smart-home.source.failed', {
                        provider: spec.provider.id,
                        category: spec.category,
                        item: spec.item,
                        error: error.error || error.message || 'failed'
                    });
                    if (!firstError) {
                        firstError = error;
                    }
                }
                done++;
                if (done === specs.length) {
                    if (errors === specs.length) {
                        callback(firstError || { ok: false, error: 'The smart-home plugins did not answer.' });
                        return;
                    }
                    callback(null, results);
                }
            });
        })(i);
    }
}

/* ---------------------------------------------------------- device catalog */

function hueCapabilities() {
    return ['on', 'off', 'toggle', 'brightness', 'status'];
}

function googleCapabilities(instance, type) {
    var caps = ['status'];
    if (booleanProperty(instance, 'on') !== null) {
        addItem(caps, 'on');
        addItem(caps, 'off');
        addItem(caps, 'toggle');
    }
    if (numberProperty(instance, 'brightness') !== null) {
        addItem(caps, 'brightness');
    }
    if (numberProperty(instance, 'color_temperature') !== null) {
        addItem(caps, 'color_temp');
    }
    if (numberProperty(instance, 'volume') !== null) {
        addItem(caps, 'volume');
    }
    if (booleanProperty(instance, 'muted') !== null) {
        addItem(caps, 'mute');
        addItem(caps, 'unmute');
    }
    if (booleanProperty(instance, 'locked') !== null) {
        addItem(caps, 'lock');
        addItem(caps, 'unlock');
    }
    if (shortText(instance, 'thermostat_mode') || numberProperty(instance, 'setpoint') !== null) {
        addItem(caps, 'thermostat');
    }
    if (type === 'scene') {
        addItem(caps, 'scene');
    }
    if (type === 'speaker' || type === 'player' || type === 'tv' || type === 'display') {
        addItem(caps, 'play');
        addItem(caps, 'pause');
        addItem(caps, 'stop');
    }
    return caps;
}

function homeAssistantCapabilities(domain) {
    if (domain === 'light') {
        return ['on', 'off', 'toggle', 'brightness', 'color_temp', 'status'];
    }
    if (domain === 'switch' || domain === 'fan' || domain === 'input_boolean') {
        return ['on', 'off', 'toggle', 'status'];
    }
    if (domain === 'lock') {
        return ['lock', 'unlock', 'status'];
    }
    if (domain === 'cover') {
        return ['on', 'off', 'status'];
    }
    if (domain === 'climate') {
        return ['on', 'off', 'thermostat', 'status'];
    }
    if (domain === 'media_player') {
        return ['on', 'off', 'volume', 'mute', 'unmute', 'play', 'pause', 'stop', 'status'];
    }
    if (domain === 'scene') {
        return ['scene', 'status'];
    }
    if (domain === 'script') {
        return ['script', 'status'];
    }
    if (domain === 'automation') {
        return ['automation', 'status'];
    }
    return ['status'];
}

function hueState(instance) {
    return {
        on: booleanProperty(instance, 'on') === true,
        brightness: numberProperty(instance, 'brightness')
    };
}

function googleState(instance) {
    return {
        on: booleanProperty(instance, 'on'),
        brightness: numberProperty(instance, 'brightness'),
        color_temperature: numberProperty(instance, 'color_temperature'),
        volume: numberProperty(instance, 'volume'),
        muted: booleanProperty(instance, 'muted'),
        locked: booleanProperty(instance, 'locked'),
        online: booleanProperty(instance, 'online'),
        thermostat_mode: shortText(instance, 'thermostat_mode'),
        setpoint: numberProperty(instance, 'setpoint'),
        manually_runnable: booleanProperty(instance, 'manually_runnable')
    };
}

function homeAssistantState(instance) {
    return {
        state: shortText(instance, 'state'),
        unit: shortText(instance, 'unit'),
        on: booleanProperty(instance, 'on')
    };
}

function addHueDevices(devices, provider, item, instances) {
    for (var i = 0; i < instances.length; i++) {
        var instance = instances[i];
        var name = shortText(instance, 'name') || 'Hue light';
        var type = 'light';
        if (item === 'room_lights') {
            type = 'room';
        } else if (item === 'home_lights') {
            type = 'home';
            if (!shortText(instance, 'name')) {
                name = 'All Hue lights';
            }
        }
        devices.push({
            provider: 'hue',
            providerName: provider.name,
            providerRef: provider,
            id: instance.instanceId,
            item: item,
            name: name,
            room: '',
            type: type,
            capabilities: hueCapabilities(),
            state: hueState(instance),
            raw: instance
        });
    }
}

function addGoogleDevices(devices, provider, item, instances) {
    for (var i = 0; i < instances.length; i++) {
        var instance = instances[i];
        // An offline device cannot be controlled. Omit it from the catalog so
        // Clef does not choose a dead target when another device can answer.
        if (item !== 'automation' && booleanProperty(instance, 'online') === false) {
            continue;
        }
        var type = item === 'automation' ? 'automation' : (shortText(instance, 'type') || 'device');
        var capabilities = item === 'automation' ?
            ['automation', 'status'] : googleCapabilities(instance, type);
        devices.push({
            provider: 'google_home',
            providerName: provider.name,
            providerRef: provider,
            id: instance.instanceId,
            item: item,
            name: shortText(instance, 'name') || 'Google Home device',
            room: shortText(instance, 'room'),
            type: type,
            capabilities: capabilities,
            state: googleState(instance),
            raw: instance
        });
    }
}

function addHomeAssistantDevices(devices, provider, instances) {
    var control = [];
    var status = [];
    for (var i = 0; i < instances.length; i++) {
        var instance = instances[i];
        // Home Assistant marks an unreachable entity unavailable. It cannot be
        // controlled, so keep it out of the catalog.
        if (shortText(instance, 'state') === 'unavailable') {
            continue;
        }
        var domain = shortText(instance, 'domain') || 'entity';
        var capabilities = homeAssistantCapabilities(domain);
        var device = {
            provider: 'home_assistant',
            providerName: provider.name,
            providerRef: provider,
            id: shortText(instance, 'entity_id') || instance.instanceId,
            item: 'entity',
            name: shortText(instance, 'name') || shortText(instance, 'entity_id') || 'Home Assistant entity',
            room: '',
            type: domain,
            capabilities: capabilities,
            state: homeAssistantState(instance),
            raw: instance
        };
        if (capabilities.length > 1) {
            control.push(device);
        } else {
            status.push(device);
        }
    }
    for (var j = 0; j < control.length; j++) {
        devices.push(control[j]);
    }
    for (var k = 0; k < status.length; k++) {
        devices.push(status[k]);
    }
}

function readCatalog(callback) {
    var providers = discover();
    if (!providers.length) {
        callback({
            ok: false,
            error: 'No smart-home plugin is installed. Add Hue, Google Home, or Home Assistant Bridge in the Pebble app.'
        });
        return;
    }

    var specs = [];
    for (var i = 0; i < providers.length; i++) {
        var provider = providers[i];
        if (provider.id === 'hue') {
            specs.push({ provider: provider, category: 'home', item: 'light' });
            specs.push({ provider: provider, category: 'home', item: 'room_lights' });
            specs.push({ provider: provider, category: 'home', item: 'home_lights' });
        } else if (provider.id === 'google_home') {
            specs.push({ provider: provider, category: 'home', item: 'device' });
            specs.push({ provider: provider, category: 'home', item: 'automation' });
        } else if (provider.id === 'home_assistant') {
            specs.push({ provider: provider, category: 'agent', item: 'entity' });
        }
    }

    readAll(specs, function(error, results) {
        if (error) {
            callback(error);
            return;
        }
        var devices = [];
        for (var j = 0; j < specs.length; j++) {
            var spec = specs[j];
            var instances = results[j] || [];
            if (spec.provider.id === 'hue') {
                addHueDevices(devices, spec.provider, spec.item, instances);
            } else if (spec.provider.id === 'google_home') {
                addGoogleDevices(devices, spec.provider, spec.item, instances);
            } else if (spec.provider.id === 'home_assistant') {
                addHomeAssistantDevices(devices, spec.provider, instances);
            }
        }
        if (devices.length > MAX_DEVICES) {
            log.warn('smart-home.catalog.truncated', {
                found: devices.length,
                kept: MAX_DEVICES
            });
            devices = devices.slice(0, MAX_DEVICES);
        }
        for (var k = 0; k < devices.length; k++) {
            devices[k].key = 'd' + k;
        }
        log.info('smart-home.catalog', {
            devices: devices.length,
            providers: providers.length
        });
        callback(null, devices);
    });
}

/* --------------------------------------------------------------- description */

function hueStateText(device) {
    var value = device.name + ' is ' + (device.state.on ? 'on' : 'off');
    if (device.state.on && device.state.brightness != null) {
        value += ' at ' + Math.round(device.state.brightness) + '%';
    }
    return value + '.';
}

function googleStateText(device) {
    var parts = [];
    var state = device.state;
    if (state.online === false) {
        return device.name + ' is offline.';
    }
    if (device.type === 'automation') {
        return device.name + (state.manually_runnable === false ?
            ' cannot be run manually.' : ' can be run manually.');
    }
    if (state.on === true || state.on === false) {
        parts.push(state.on ? 'on' : 'off');
        if (state.on && state.brightness != null) {
            parts.push(Math.round(state.brightness) + '%');
        }
    } else if (state.brightness != null) {
        parts.push(Math.round(state.brightness) + '%');
    }
    if (state.locked === true || state.locked === false) {
        parts.push(state.locked ? 'locked' : 'unlocked');
    }
    if (state.volume != null) {
        parts.push('volume ' + Math.round(state.volume) + '%');
    }
    if (state.muted === true) {
        parts.push('muted');
    }
    if (state.thermostat_mode) {
        parts.push(state.thermostat_mode);
    }
    if (state.setpoint != null) {
        parts.push(Math.round(state.setpoint) + '°');
    }
    if (!parts.length) {
        return device.name + ' is available.';
    }
    return device.name + ' is ' + parts.join(', ') + '.';
}

function homeAssistantStateText(device, state) {
    var value = state && state.state != null ? String(state.state) :
        (device.state.state || 'unknown');
    var attributes = (state && state.attributes) || {};
    if (value === 'unavailable') {
        return device.name + ' is unavailable.';
    }
    if (value === 'on' || value === 'off' || value === 'locked' ||
        value === 'unlocked' || value === 'open' || value === 'closed') {
        return device.name + ' is ' + value + '.';
    }
    var unit = attributes.unit_of_measurement || device.state.unit || '';
    var current = attributes.current_temperature;
    if (typeof current === 'number') {
        return device.name + ' is ' + value + ', at ' + current + '°.';
    }
    return device.name + ' is ' + value + (unit ? ' ' + unit : '') + '.';
}

function deviceStateText(device) {
    if (device.provider === 'hue') {
        return device.name + ' is ' + (device.state.on ? 'on' : 'off') +
            (device.state.on && device.state.brightness != null ?
                ' at ' + Math.round(device.state.brightness) + '%' : '') + '.';
    }
    if (device.provider === 'google_home') {
        return googleStateText(device);
    }
    return homeAssistantStateText(device, null);
}

function deviceDescription(device) {
    var parts = [];
    if (device.provider === 'hue') {
        var hueKind = device.type === 'home' ? 'home group' :
            (device.type === 'room' ? 'room group' : 'light');
        parts.push('Hue ' + hueKind + ' "' + device.name + '"');
    } else if (device.provider === 'google_home') {
        parts.push('Google Home ' + device.type + ' "' + device.name + '"');
        if (device.room) {
            parts.push('in ' + device.room);
        }
    } else {
        parts.push('Home Assistant ' + device.type + ' "' + device.name + '"');
    }
    parts.push('Supports: ' + device.capabilities.join(', ') + '.');
    parts.push('Current state: ' + deviceStateText(device));
    if (device.provider === 'google_home' && device.state.on == null &&
        device.state.locked == null && !device.state.thermostat_mode) {
        parts.push('Power state: not reported by the plugin.');
    }
    return parts.join(' ');
}

function devicePowerLabel(device) {
    if (device.type === 'automation' || device.type === 'scene' || device.type === 'script') {
        return '';
    }
    if (device.provider === 'hue') {
        return device.state.on ? 'on' : 'off';
    }
    if (device.provider === 'google_home') {
        if (device.state.on === true) {
            return 'on';
        }
        if (device.state.on === false) {
            return 'off';
        }
        if (device.state.locked === true) {
            return 'locked';
        }
        if (device.state.locked === false) {
            return 'unlocked';
        }
        if (device.state.thermostat_mode) {
            return device.state.thermostat_mode;
        }
        if (device.state.volume != null) {
            return 'power unknown';
        }
        return 'state unknown';
    }
    if (device.provider === 'home_assistant') {
        if (device.state.on === true) {
            return 'on';
        }
        if (device.state.on === false) {
            return 'off';
        }
        if (device.state.state) {
            return device.state.state;
        }
        return 'state unknown';
    }
    return '';
}

function deviceListLabel(device) {
    var tags = [];
    if (device.provider === 'hue') {
        if (device.type === 'room') {
            tags.push('room');
        } else if (device.type === 'home') {
            tags.push('all lights');
        }
    } else if (device.provider === 'google_home' && device.room) {
        tags.push(device.room);
    }
    var power = devicePowerLabel(device);
    if (power) {
        tags.push(power);
    }
    return device.name + (tags.length ? ' (' + tags.join(', ') + ')' : '');
}

function catalogQuestion(devices) {
    var criteria = {
        catalog: 'No specific device. The user wants a list of available smart-home devices or asks what can be controlled.'
    };
    for (var i = 0; i < devices.length; i++) {
        criteria[devices[i].key] = deviceDescription(devices[i]);
    }
    return {
        type: 'choice',
        instructions: 'Which smart-home device is the user referring to? Match the device name, room, type, provider and capabilities in the request. Choose catalog when no specific device is named or the user wants a list.',
        criteria: criteria
    };
}

function actionQuestion(device) {
    var criteria = {};
    for (var i = 0; i < device.capabilities.length; i++) {
        var action = device.capabilities[i];
        if (ACTION_CRITERIA[action]) {
            criteria[action] = ACTION_CRITERIA[action];
        }
    }
    criteria.none = 'The user asked for something this device cannot do. Tell the user it is not supported.';
    return {
        type: 'choice',
        instructions: 'What should Tiny do with this ' + device.type + ' "' + device.name + '"? Choose one supported action, or none when the request is not something this device can do.',
        criteria: criteria
    };
}

function buildState(ctx) {
    var prompt = text(ctx && (ctx.resolvedPrompt || ctx.prompt));
    var parts = [];
    parts.push('Current local time: ' + new Date().toString());
    parts.push('Preferred units: ' + ((ctx && ctx.units) || 'not specified'));
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

function listText(devices) {
    if (!devices.length) {
        return 'No smart-home devices were found.';
    }
    var groups = {};
    var totals = {};
    var order = [];
    for (var i = 0; i < devices.length; i++) {
        var device = devices[i];
        if (!groups[device.providerName]) {
            groups[device.providerName] = [];
            totals[device.providerName] = 0;
            order.push(device.providerName);
        }
        totals[device.providerName]++;
        if (groups[device.providerName].length < 6) {
            groups[device.providerName].push(deviceListLabel(device));
        }
    }
    var parts = [];
    for (var j = 0; j < order.length; j++) {
        var names = groups[order[j]];
        parts.push(order[j] + ': ' + names.join(', ') +
            (totals[order[j]] > names.length ? ', and more' : ''));
    }
    return parts.join('. ') + '.';
}

function statusListText(devices) {
    if (!devices.length) {
        return 'No smart-home devices were found.';
    }
    var parts = [];
    for (var i = 0; i < devices.length && i < 6; i++) {
        parts.push(deviceStateText(devices[i]));
    }
    if (devices.length > 6) {
        parts.push('More devices are available.');
    }
    return parts.join(' ');
}

function catalogText(action, devices) {
    return action === 'status' ? statusListText(devices) : listText(devices);
}

/* ------------------------------------------------------------- action calls */

function numeric(value) {
    if (value === '' || value == null) {
        return null;
    }
    var number = Number(value);
    return isFinite(number) ? number : null;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function unitFor(params, ctx) {
    if (params && params.unit === 'fahrenheit') {
        return 'fahrenheit';
    }
    if (params && params.unit === 'celsius') {
        return 'celsius';
    }
    return ctx && ctx.units === 'imperial' ? 'fahrenheit' : 'celsius';
}

function unitSymbol(unit, allowUnknown) {
    if (unit === 'fahrenheit') {
        return '°F';
    }
    if (unit === 'celsius') {
        return '°C';
    }
    return allowUnknown ? '°' : '°C';
}

function successText(action, device, params, ctx, allowUnknownUnit) {
    var value = params && params.value;
    var unit = unitFor(params, ctx);
    var knownUnit = !!(params && (params.unit === 'fahrenheit' || params.unit === 'celsius')) ||
        !!(ctx && (ctx.units === 'imperial' || ctx.units === 'metric'));
    switch (action) {
        case 'on':
            if (device.type === 'cover') {
                return 'Opened ' + device.name + '.';
            }
            if (device.type === 'lock') {
                return 'Locked ' + device.name + '.';
            }
            return 'Turned on ' + device.name + '.';
        case 'off':
            if (device.type === 'cover') {
                return 'Closed ' + device.name + '.';
            }
            if (device.type === 'lock') {
                return 'Unlocked ' + device.name + '.';
            }
            return 'Turned off ' + device.name + '.';
        case 'toggle':
            return 'Toggled ' + device.name + '.';
        case 'brightness':
            return 'Set ' + device.name + ' to ' + Math.round(value) + '%.';
        case 'color_temp':
            return 'Set ' + device.name + ' to ' + Math.round(value) + 'K.';
        case 'volume':
            return 'Set ' + device.name + ' volume to ' + Math.round(value) + '%.';
        case 'mute':
            return 'Muted ' + device.name + '.';
        case 'unmute':
            return 'Unmuted ' + device.name + '.';
        case 'lock':
            return 'Locked ' + device.name + '.';
        case 'unlock':
            return 'Unlocked ' + device.name + '.';
        case 'thermostat':
            if (value != null) {
                return 'Set ' + device.name + ' to ' + value +
                    unitSymbol(unit, !!allowUnknownUnit && !knownUnit) +
                    (params.mode ? ' in ' + params.mode + ' mode' : '') + '.';
            }
            return 'Set ' + device.name + ' to ' + params.mode + ' mode.';
        case 'play':
            return 'Playing on ' + device.name + '.';
        case 'pause':
            return 'Paused ' + device.name + '.';
        case 'stop':
            return 'Stopped ' + device.name + '.';
        case 'scene':
            return 'Activated ' + device.name + '.';
        case 'script':
            return 'Ran ' + device.name + '.';
        case 'automation':
            return 'Started ' + device.name + '.';
        default:
            return 'Done.';
    }
}

function runHue(device, action, params, ctx, callback) {
    if (action === 'status') {
        callback({ ok: true, text: hueStateText(device), data: { device: device } });
        return;
    }
    if (action === 'on' || action === 'off') {
        invoke(device.providerRef, 'set_on', {
            item: device.item,
            instanceId: device.id,
            on: action === 'on'
        }, function(result) {
            if (!result.ok) {
                callback(result);
                return;
            }
            callback({ ok: true, text: successText(action, device, params, ctx), data: { device: device } });
        });
        return;
    }
    if (action === 'toggle') {
        invoke(device.providerRef, 'set_on', {
            item: device.item,
            instanceId: device.id,
            on: !device.state.on
        }, function(result) {
            if (!result.ok) {
                callback(result);
                return;
            }
            callback({ ok: true, text: successText(action, device, params, ctx), data: { device: device } });
        });
        return;
    }
    if (action === 'brightness') {
        var value = numeric(params && params.value);
        if (value === null) {
            callback({ ok: false, error: 'What brightness percentage?' });
            return;
        }
        value = Math.round(clamp(value, 0, 100));
        invoke(device.providerRef, 'set_brightness', {
            item: device.item,
            instanceId: device.id,
            percent: value
        }, function(result) {
            if (!result.ok) {
                callback(result);
                return;
            }
            callback({
                ok: true,
                text: successText(action, device, { value: value }, ctx),
                data: { device: device }
            });
        });
        return;
    }
    callback({ ok: false, error: 'Hue can\'t ' + (ACTION_LABELS[action] || action) + ' that.' });
}

function runGoogle(device, action, params, ctx, callback) {
    if (action === 'status') {
        callback({ ok: true, text: googleStateText(device), data: { device: device } });
        return;
    }

    var args = { id: device.id };
    var mapped = null;
    var value = numeric(params && params.value);
    if (action === 'on') {
        mapped = { action: 'turn_on', args: args };
    } else if (action === 'off') {
        mapped = { action: 'turn_off', args: args };
    } else if (action === 'toggle') {
        mapped = { action: device.state.on ? 'turn_off' : 'turn_on', args: args };
    } else if (action === 'brightness') {
        if (value === null) {
            callback({ ok: false, error: 'What brightness percentage?' });
            return;
        }
        args.brightness_pct = Math.round(clamp(value, 0, 100));
        mapped = { action: 'set_brightness', args: args, value: args.brightness_pct };
    } else if (action === 'color_temp') {
        if (value === null) {
            callback({ ok: false, error: 'What colour temperature in Kelvin?' });
            return;
        }
        args.kelvin = Math.round(value);
        mapped = { action: 'set_color_temperature', args: args, value: args.kelvin };
    } else if (action === 'volume') {
        if (value === null) {
            callback({ ok: false, error: 'What volume percentage?' });
            return;
        }
        args.volume_pct = Math.round(clamp(value, 0, 100));
        mapped = { action: 'set_volume', args: args, value: args.volume_pct };
    } else if (action === 'mute' || action === 'unmute') {
        args.muted = action === 'mute';
        mapped = { action: 'set_muted', args: args };
    } else if (action === 'lock' || action === 'unlock') {
        mapped = { action: action, args: args };
    } else if (action === 'thermostat') {
        var unit = unitFor(params, ctx);
        if (value !== null) {
            if (unit === 'fahrenheit') {
                args.temperature_f = value;
            } else {
                args.temperature_c = value;
            }
        }
        if (params && params.mode) {
            args.mode = params.mode;
        }
        if (value === null && !(params && params.mode)) {
            callback({ ok: false, error: 'What temperature or mode should the thermostat use?' });
            return;
        }
        mapped = { action: 'set_thermostat', args: args, value: value };
    } else if (action === 'play' || action === 'pause' || action === 'stop') {
        args.command = action;
        mapped = { action: 'media_control', args: args };
    } else if (action === 'scene') {
        mapped = { action: 'activate_scene', args: args };
    } else if (action === 'automation') {
        mapped = { action: 'run_automation', args: { name: device.name } };
    }

    if (!mapped) {
        callback({ ok: false, error: 'Google Home can\'t ' + (ACTION_LABELS[action] || action) + ' that.' });
        return;
    }
    invoke(device.providerRef, mapped.action, mapped.args, function(result) {
        if (!result.ok) {
            callback(result);
            return;
        }
        callback({
            ok: true,
            text: successText(action, device, {
                value: mapped.value,
                unit: params && params.unit,
                mode: params && params.mode
            }, ctx),
            data: { device: device }
        });
    });
}

function homeAssistantServices(device, action, params, ctx) {
    var domain = device.type;
    var value = numeric(params && params.value);
    if (action === 'on') {
        if (domain === 'cover') {
            return [{ domain: 'cover', service: 'open_cover' }];
        }
        if (domain === 'lock') {
            return [{ domain: 'lock', service: 'lock' }];
        }
        return [{ domain: domain, service: 'turn_on' }];
    }
    if (action === 'off') {
        if (domain === 'cover') {
            return [{ domain: 'cover', service: 'close_cover' }];
        }
        if (domain === 'lock') {
            return [{ domain: 'lock', service: 'unlock' }];
        }
        return [{ domain: domain, service: 'turn_off' }];
    }
    if (action === 'toggle') {
        if (domain === 'light' || domain === 'switch' || domain === 'fan' || domain === 'input_boolean') {
            return [{ domain: domain, service: 'toggle' }];
        }
        return [];
    }
    if (action === 'brightness') {
        if (domain !== 'light' || value === null) {
            return [];
        }
        return [{
            domain: 'light',
            service: 'turn_on',
            data: { brightness_pct: Math.round(clamp(value, 0, 100)) }
        }];
    }
    if (action === 'color_temp') {
        if (domain !== 'light' || value === null) {
            return [];
        }
        return [{ domain: 'light', service: 'turn_on', data: { kelvin: Math.round(value) } }];
    }
    if (action === 'volume') {
        if (domain !== 'media_player' || value === null) {
            return [];
        }
        return [{
            domain: 'media_player',
            service: 'volume_set',
            data: { volume_level: clamp(value, 0, 100) / 100 }
        }];
    }
    if (action === 'mute' || action === 'unmute') {
        if (domain !== 'media_player') {
            return [];
        }
        return [{
            domain: 'media_player',
            service: 'volume_mute',
            data: { is_volume_muted: action === 'mute' }
        }];
    }
    if (action === 'lock') {
        return domain === 'lock' ? [{ domain: 'lock', service: 'lock' }] : [];
    }
    if (action === 'unlock') {
        return domain === 'lock' ? [{ domain: 'lock', service: 'unlock' }] : [];
    }
    if (action === 'thermostat') {
        if (domain !== 'climate') {
            return [];
        }
        var services = [];
        if (value !== null) {
            services.push({ domain: 'climate', service: 'set_temperature', data: { temperature: value } });
        }
        if (params && params.mode) {
            services.push({ domain: 'climate', service: 'set_hvac_mode', data: { hvac_mode: params.mode } });
        }
        return services;
    }
    if (action === 'play' || action === 'pause' || action === 'stop') {
        if (domain !== 'media_player') {
            return [];
        }
        return [{ domain: 'media_player', service: 'media_' + action }];
    }
    if (action === 'scene') {
        return domain === 'scene' ? [{ domain: 'scene', service: 'turn_on' }] : [];
    }
    if (action === 'script') {
        return domain === 'script' ? [{ domain: 'script', service: 'turn_on' }] : [];
    }
    if (action === 'automation') {
        return domain === 'automation' ? [{ domain: 'automation', service: 'trigger' }] : [];
    }
    return [];
}

function runHomeAssistantStatus(device, callback) {
    invoke(device.providerRef, 'get_state', { entity_id: device.id }, function(result) {
        if (!result.ok) {
            callback({ ok: true, text: homeAssistantStateText(device, null), data: { device: device } });
            return;
        }
        var state = null;
        try {
            state = JSON.parse(result.text);
        } catch (error) {
            state = null;
        }
        callback({ ok: true, text: homeAssistantStateText(device, state), data: { device: device } });
    });
}

function runHomeAssistant(device, action, params, ctx, callback) {
    if (action === 'status') {
        runHomeAssistantStatus(device, callback);
        return;
    }
    var services = homeAssistantServices(device, action, params, ctx);
    if (!services.length) {
        callback({ ok: false, error: 'Home Assistant can\'t ' + (ACTION_LABELS[action] || action) + ' ' + device.name + '.' });
        return;
    }
    var index = 0;
    var error = null;
    function next() {
        if (index >= services.length) {
            if (error) {
                callback(error);
                return;
            }
            callback({
                ok: true,
                text: successText(action, device, params, ctx, true),
                data: { device: device }
            });
            return;
        }
        var service = services[index++];
        var call = {
            domain: service.domain,
            service: service.service,
            target: { entity_id: [device.id] }
        };
        if (service.data) {
            call.data = service.data;
        }
        invoke(device.providerRef, 'call_service', call, function(result) {
            if (!result.ok && !error) {
                error = result;
            }
            next();
        });
    }
    next();
}

var ADAPTERS = {
    hue: runHue,
    google_home: runGoogle,
    home_assistant: runHomeAssistant
};

/* --------------------------------------------------------------- extraction */

function fieldsFor(action) {
    if (action === 'brightness') {
        return {
            value: {
                type: 'number',
                instructions: 'The brightness percentage from 0 to 100.'
            }
        };
    }
    if (action === 'color_temp') {
        return {
            value: {
                type: 'number',
                instructions: 'The colour temperature in Kelvin, for example 2700 for warm white or 6500 for cool white.'
            }
        };
    }
    if (action === 'volume') {
        return {
            value: {
                type: 'number',
                instructions: 'The volume percentage from 0 to 100.'
            }
        };
    }
    if (action === 'thermostat') {
        return {
            value: {
                type: 'number',
                instructions: 'The thermostat setpoint when the user gives one. Leave this null when the user only gives a mode.'
            },
            unit: {
                type: 'enum',
                enum: ['celsius', 'fahrenheit'],
                instructions: 'The unit for the thermostat setpoint when the user names one. Leave this null otherwise.'
            },
            mode: {
                type: 'enum',
                enum: ['heat', 'cool', 'heatcool', 'eco', 'off'],
                instructions: 'The thermostat mode when the user names one, such as heat, cool, eco, or off.'
            }
        };
    }
    return null;
}

function extractArgs(action, state, callback) {
    var fields = fieldsFor(action);
    if (!fields) {
        callback(null, {});
        return;
    }
    cloudflare.clairic(state, fields, null, function(error, result) {
        if (error) {
            callback(error);
            return;
        }
        var answers = (result && result.answers) || {};
        var params = {};
        if (answers.value && answers.value.value != null) {
            params.value = answers.value.value;
        }
        if (answers.unit && answers.unit.value != null) {
            params.unit = answers.unit.value;
        }
        if (answers.mode && answers.mode.value != null) {
            params.mode = answers.mode.value;
        }
        callback(null, params);
    });
}

/* ----------------------------------------------------------------- decision */

function allActionsQuestion() {
    return {
        type: 'choice',
        instructions: 'What should Tiny do? Choose the action that matches the request. Choose status for a question about the current state. Choose list for a request to list devices.',
        criteria: ACTION_CRITERIA
    };
}

function executeDecision(device, action, state, ctx, devices, callback) {
    if (!action) {
        callback({ ok: false, error: 'What should I do with ' + device.name + '?' });
        return;
    }
    if (action === 'none') {
        callback({ ok: false, error: device.name + ' can\'t do that.' });
        return;
    }
    if (action === 'list') {
        callback({ ok: true, text: listText(devices), data: { devices: devices } });
        return;
    }
    if (!hasItem(device.capabilities, action)) {
        callback({ ok: false, error: device.name + ' can\'t ' + (ACTION_LABELS[action] || action) + '.' });
        return;
    }
    extractArgs(action, state, function(extractError, params) {
        if (extractError) {
            log.warn('smart-home.clairic.failed', extractError);
            callback({ ok: false, error: 'I couldn\'t read the value for that command.' });
            return;
        }
        log.info('smart-home.decision', {
            device: device.key,
            name: device.name,
            provider: device.provider,
            action: action,
            params: params
        });
        var runAction = ADAPTERS[device.provider];
        runAction(device, action, params, ctx, callback);
    });
}

function run(args, ctx, callback) {
    var state = buildState(ctx);
    if (!text(ctx && (ctx.resolvedPrompt || ctx.prompt))) {
        callback({ ok: false, error: 'What should I do with the smart-home device?' });
        return;
    }

    readCatalog(function(catalogError, devices) {
        if (catalogError) {
            callback(catalogError);
            return;
        }
        if (!devices.length) {
            callback({
                ok: false,
                error: 'I couldn\'t find any smart-home devices. Check that the Hue, Google Home, or Home Assistant plugin is connected in the Pebble app.'
            });
            return;
        }

        var byKey = {};
        for (var i = 0; i < devices.length; i++) {
            byKey[devices[i].key] = devices[i];
        }

        cloudflare.clef(state, {
            device: catalogQuestion(devices),
            action: allActionsQuestion()
        }, function(decisionError, decisionResult) {
            if (decisionError) {
                log.warn('smart-home.clef.decision.failed', decisionError);
                callback({ ok: false, error: 'I couldn\'t work out which smart-home device to use.' });
                return;
            }
            var answers = (decisionResult && decisionResult.answers) || {};
            var deviceAnswer = answers.device || {};
            var actionAnswer = answers.action || {};
            var deviceKey = deviceAnswer.choice;
            var action = actionAnswer.choice;
            if (!deviceKey) {
                callback({ ok: false, error: 'Which smart-home device should I use?' });
                return;
            }
            if (deviceKey === 'catalog' || action === 'list') {
                callback({ ok: true, text: catalogText(action, devices), data: { devices: devices } });
                return;
            }
            var device = byKey[deviceKey];
            if (!device) {
                callback({ ok: false, error: 'I couldn\'t find that smart-home device.' });
                return;
            }
            if (action && action !== 'none' && hasItem(device.capabilities, action)) {
                executeDecision(device, action, state, ctx, devices, callback);
                return;
            }

            // The first action may not fit the chosen device. Ask again with
            // only the actions this device supports, plus "none".
            cloudflare.clef(state, {
                action: actionQuestion(device)
            }, function(actionError, actionResult) {
                if (actionError) {
                    log.warn('smart-home.clef.action.failed', actionError);
                    callback({ ok: false, error: 'I couldn\'t work out what to do with ' + device.name + '.' });
                    return;
                }
                var retryAnswer = actionResult && actionResult.answers && actionResult.answers.action;
                executeDecision(device, retryAnswer && retryAnswer.choice, state, ctx, devices, callback);
            });
        });
    });
}

exports.HUE_UUID = HUE_UUID;
exports.GOOGLE_HOME_UUID = GOOGLE_HOME_UUID;
exports.HOME_ASSISTANT_UUID = HOME_ASSISTANT_UUID;
exports.available = available;
exports.providers = discover;
exports.run = run;
exports.reset = function() {
    discovered = null;
    discoveredAt = 0;
};
