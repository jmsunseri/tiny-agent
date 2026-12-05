/**
 * Send messages through the Pebble app's built-in Beeper (Index) plugin.
 *
 * The Chat plugin is not public yet, so Tiny only uses the Beeper plugin that
 * ships with the phone app. Its `send_instant_message` action takes a contact
 * name and message text; Beeper decides which approved contact and network to
 * use. This bridge remembers the resolved contact name for each spoken name so
 * a nickname keeps working without another lookup.
 *
 * Everything is best-effort. A missing plugin, a refused permission, or an
 * unapproved contact must return a short explanation, never a silent send.
 */

var log = require('../agent/log');

var BEEPER_PLUGIN = '00000000-0000-0000-0002-000000000002';
var BEEPER_ACTION = 'send_instant_message';

var ROUTES_KEY = 'ta.beeperRoutes';
var ROUTES_VERSION = 1;
var MAX_ROUTES = 100;

var cachedPlugin = null;

function storage() {
    return typeof localStorage === 'undefined' ? null : localStorage;
}

function available() {
    return typeof Pebble !== 'undefined' &&
        typeof Pebble.invokeAction === 'function' &&
        typeof Pebble.enumeratePlugins === 'function';
}

function trim(value) {
    return String(value == null ? '' : value).replace(/^\s+|\s+$/g, '');
}

function normalize(value) {
    return trim(value).toLowerCase().replace(/\s+/g, ' ');
}

function digits(value) {
    return String(value == null ? '' : value).replace(/[^\d]/g, '');
}

function union(a, b) {
    var out = (a || []).slice();
    for (var i = 0; i < (b || []).length; i++) {
        if (out.indexOf(b[i]) === -1) {
            out.push(b[i]);
        }
    }
    return out;
}

function addAlias(out, value) {
    var clean = normalize(value);
    if (clean.length >= 2 && out.indexOf(clean) === -1) {
        out.push(clean);
    }
}

var GENERIC_CONNECTIONS = {
    text: true,
    texts: true,
    texting: true,
    message: true,
    messages: true,
    chat: true,
    send: true
};

function connectionName(value) {
    return normalize(value).replace(/^(on|via|using|with|through)\s+/, '');
}

function requestedConnection(value) {
    var name = connectionName(value);
    return !name || GENERIC_CONNECTIONS[name] ? '' : name;
}

function isBeeper(value) {
    return value === 'beeper' || value === 'beeper (index)' ||
        value === 'beeper index' || value === 'beeper chat';
}

function samePhone(a, b) {
    if (!a || !b) {
        return false;
    }
    if (a === b) {
        return true;
    }
    return a.length >= 7 && b.length >= 7 && a.slice(-7) === b.slice(-7);
}

/**
 * The Beeper plugin is registered while Index is enabled. Ask the app which
 * plugin actually offers the action instead of assuming its reserved uuid.
 */
function discoverPlugin() {
    if (cachedPlugin) {
        return cachedPlugin;
    }
    if (!available()) {
        return null;
    }
    var plugins = [];
    try {
        plugins = Pebble.enumeratePlugins() || [];
    } catch (error) {
        plugins = [];
    }
    for (var i = 0; i < plugins.length; i++) {
        var plugin = plugins[i] || {};
        var actions = plugin.actions || [];
        for (var j = 0; j < actions.length; j++) {
            if (actions[j] && actions[j].name === BEEPER_ACTION) {
                cachedPlugin = {
                    uuid: plugin.uuid || BEEPER_PLUGIN,
                    action: BEEPER_ACTION,
                    name: plugin.name || 'Beeper (Index)'
                };
                log.info('beeper.plugin.found', {
                    uuid: cachedPlugin.uuid,
                    name: cachedPlugin.name
                });
                return cachedPlugin;
            }
        }
    }
    log.warn('beeper.plugin.missing');
    return null;
}

function clearPluginCache() {
    cachedPlugin = null;
}

function noPlugin() {
    return {
        ok: false,
        code: 'unavailable',
        error: 'Beeper (Index) is not available. Update the Pebble app and make sure the plugin is enabled.'
    };
}

function readRoutes() {
    var store = storage();
    if (!store) {
        return { version: ROUTES_VERSION, routes: [] };
    }
    var raw = store.getItem(ROUTES_KEY);
    if (!raw) {
        return { version: ROUTES_VERSION, routes: [] };
    }
    try {
        var data = JSON.parse(raw);
        if (!data || data.version !== ROUTES_VERSION ||
            Object.prototype.toString.call(data.routes) !== '[object Array]') {
            return { version: ROUTES_VERSION, routes: [] };
        }
        return data;
    } catch (error) {
        return { version: ROUTES_VERSION, routes: [] };
    }
}

function writeRoutes(state) {
    var store = storage();
    if (!store) {
        return;
    }
    state.version = ROUTES_VERSION;
    state.routes.sort(function(a, b) {
        return (b.updated_at || 0) - (a.updated_at || 0);
    });
    if (state.routes.length > MAX_ROUTES) {
        state.routes = state.routes.slice(0, MAX_ROUTES);
    }
    try {
        store.setItem(ROUTES_KEY, JSON.stringify(state));
    } catch (error) {
        // Losing a route only means using the spoken name next time.
    }
}

function routeValues(route) {
    var values = (route.aliases || []).slice();
    addAlias(values, route.contact_name);
    addAlias(values, route.recipient_name);
    return values;
}

function routeMatchesExact(route, query, phone) {
    var values = routeValues(route);
    for (var i = 0; i < values.length; i++) {
        if (values[i] === query) {
            return true;
        }
        if (phone && samePhone(digits(values[i]), phone)) {
            return true;
        }
    }
    return false;
}

function routeMatchesPartial(route, query) {
    if (query.length < 2) {
        return false;
    }
    var values = routeValues(route);
    for (var i = 0; i < values.length; i++) {
        if (values[i] && values[i].indexOf(query) !== -1) {
            return true;
        }
    }
    return false;
}

/** Last used wins when two remembered people share a spoken name. */
function findRoute(recipient) {
    var query = normalize(recipient);
    var phone = digits(recipient);
    if (!query && !phone) {
        return null;
    }
    var state = readRoutes();
    var exact = [];
    var partial = [];
    for (var i = 0; i < state.routes.length; i++) {
        var route = state.routes[i];
        if (routeMatchesExact(route, query, phone)) {
            exact.push(route);
        } else if (routeMatchesPartial(route, query)) {
            partial.push(route);
        }
    }
    var matches = exact.length ? exact : partial;
    return matches.length ? matches[0] : null;
}

function remember(contactName, spoken) {
    var name = trim(contactName) || trim(spoken);
    if (!name) {
        return null;
    }
    var key = 'person:' + normalize(name);
    var state = readRoutes();
    var aliases = [];
    addAlias(aliases, name);
    addAlias(aliases, spoken);
    if (digits(name)) {
        addAlias(aliases, digits(name));
    }
    var found = null;
    for (var i = 0; i < state.routes.length; i++) {
        var current = state.routes[i];
        if (current.key === key ||
            normalize(current.contact_name) === normalize(name) ||
            normalize(current.recipient_name) === normalize(name)) {
            found = current;
            break;
        }
    }
    var route = {
        key: key,
        contact_name: name,
        recipient_name: name,
        aliases: aliases,
        updated_at: Date.now(),
        sent_count: 1
    };
    if (found) {
        route.aliases = union(found.aliases || [], aliases);
        route.sent_count = (found.sent_count || 0) + 1;
        for (var j = 0; j < state.routes.length; j++) {
            if (state.routes[j] === found) {
                state.routes[j] = route;
                break;
            }
        }
    } else {
        state.routes.push(route);
    }
    writeRoutes(state);
    log.info('beeper.route.saved', {
        key: route.key,
        contact: route.contact_name,
        aliases: route.aliases.length
    });
    return route;
}

function clearRoutes() {
    var store = storage();
    if (store) {
        store.removeItem(ROUTES_KEY);
    }
}

function errorResult(error) {
    if (!error) {
        return { ok: false, code: 'failed', message: '' };
    }
    return {
        ok: false,
        code: error.code || 'failed',
        message: error.message || error.error || String(error)
    };
}

function invoke(plugin, contactName, text, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: plugin.uuid || BEEPER_PLUGIN,
            action: BEEPER_ACTION,
            // The built-in schema and its Kotlin decoder use snake_case.
            args: { contact_name: contactName, text: text }
        });
    } catch (error) {
        done(errorResult(error));
        return;
    }
    if (request && typeof request.then === 'function') {
        request.then(function(result) {
            done(result || { ok: true });
        }, function(error) {
            done(errorResult(error));
        });
        return;
    }
    done(request || { ok: true });
}

function sentName(result, fallback) {
    var text = result && typeof result.text === 'string' ? trim(result.text) : '';
    var match = /^Sent to (.+?)\.?$/i.exec(text);
    return match ? match[1] : fallback;
}

function success(result, name) {
    var text = result && typeof result.text === 'string' ? trim(result.text) : '';
    if (!text || text.length > 80 || !/^Sent\b/i.test(text)) {
        text = 'Sent to ' + name + '.';
    } else if (!/[.!?]$/.test(text)) {
        text += '.';
    }
    return {
        ok: true,
        text: text,
        data: {
            contact_name: name,
            plugin: BEEPER_PLUGIN,
            action: BEEPER_ACTION
        }
    };
}

function failure(result) {
    var code = (result && result.code) || 'failed';
    var message = trim(result && (result.message || result.error));
    if (code === 'PLUGIN_UNAVAILABLE' || /not available right now/i.test(message)) {
        return {
            ok: false,
            code: code,
            error: 'Beeper (Index) is not ready. Approve a contact in its settings, then try again.'
        };
    }
    if (code === 'PERMISSION_DENIED' && /needs the user's confirmation/i.test(message)) {
        return {
            ok: false,
            code: code,
            error: 'Approve that contact in Beeper (Index) settings, then try again.'
        };
    }
    if (code === 'PERMISSION_DENIED') {
        return {
            ok: false,
            code: code,
            error: 'Allow Tiny to send messages through Beeper in the Pebble app, then try again.'
        };
    }
    if (code === 'TIMEOUT') {
        return {
            ok: false,
            code: code,
            error: 'Beeper (Index) took too long. Check your messages before trying again.'
        };
    }
    if (code === 'RATE_LIMITED') {
        return {
            ok: false,
            code: code,
            error: 'Beeper (Index) is busy. Try again in a moment.'
        };
    }
    if (/no contacts match/i.test(message)) {
        return {
            ok: false,
            code: 'no-chat',
            error: 'No approved Beeper contact matches. Approve it in Beeper (Index) settings.'
        };
    }
    if (/ios does not support|not support sending instant messages/i.test(message)) {
        return {
            ok: false,
            code: 'unavailable',
            error: 'Sending messages from the watch isn\'t available on iPhone yet.'
        };
    }
    return {
        ok: false,
        code: code,
        error: message ?
            'The message could not be sent: ' + message :
            'The message could not be sent.'
    };
}

function send(args, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    args = args || {};
    var text = trim(args.text);
    if (!text) {
        done({ ok: false, code: 'text', error: 'What should the message say?' });
        return;
    }
    var recipient = trim(args.recipient);
    if (!recipient) {
        done({ ok: false, code: 'recipient', error: 'Who should I message?' });
        return;
    }
    var connection = requestedConnection(args.connection);
    if (connection && !isBeeper(connection)) {
        done({
            ok: false,
            code: 'unsupported',
            error: 'Only Beeper is available right now. iMessage and SMS will come when the Chat plugin is public.'
        });
        return;
    }
    var plugin = discoverPlugin();
    if (!plugin) {
        done(noPlugin());
        return;
    }
    var route = findRoute(recipient);
    var contactName = route ? route.contact_name : recipient;
    invoke(plugin, contactName, text, function(result) {
        if (result && result.ok !== false) {
            var name = sentName(result, contactName);
            remember(name, recipient);
            done(success(result, name));
            return;
        }
        done(failure(result));
    });
}

exports.BEEPER_PLUGIN = BEEPER_PLUGIN;
exports.BEEPER_ACTION = BEEPER_ACTION;
exports.ROUTES_KEY = ROUTES_KEY;
exports.available = available;
exports.discoverPlugin = discoverPlugin;
exports.clearPluginCache = clearPluginCache;
exports.send = send;
exports.findRoute = findRoute;
exports.remember = remember;
exports.clearRoutes = clearRoutes;
exports.reset = function() {
    clearRoutes();
    clearPluginCache();
};
