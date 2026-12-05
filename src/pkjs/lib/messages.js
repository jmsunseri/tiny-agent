/**
 * Messaging plugin bridge and per-person route memory.
 *
 * Two plugins can send from PKJS:
 *
 * - The Chat plugin (`send_message`, `list_chats`) owns iMessage, Beeper,
 *   WhatsApp, Telegram and Android SMS. A chat_id pins the connection, account
 *   and room, so remembering it keeps a person on the service that last worked.
 * - The built-in Beeper (Index) plugin (`send_instant_message`) sends through
 *   Beeper on Android. It only takes a contact name; its own settings decide
 *   which approved contact and network are used.
 *
 * The route store is best-effort. A stale or ambiguous Chat route must ask,
 * never fall through to another connection: the plugin itself refuses to
 * guess. Beeper (Index) has no chat list to ask with, so its confirmation
 * failures are reported instead.
 */

var log = require('../agent/log');

var CHAT_PLUGIN = '8197c57a-59c8-493e-9db1-eaab2988d010';
var CHAT_ACTION = 'send_message';
var LIST_ACTION = 'list_chats';

var BEEPER_PLUGIN = '00000000-0000-0000-0002-000000000002';
var BEEPER_ACTION = 'send_instant_message';

// Compatibility for callers and tests that only know the Chat plugin.
var PLUGIN_UUID = CHAT_PLUGIN;
var SEND_ACTION = CHAT_ACTION;

var ROUTES_KEY = 'ta.messageRoutes';
var ROUTES_VERSION = 1;
var MAX_ROUTES = 100;

var PENDING_KEY = 'ta.messagePending';
var PENDING_VERSION = 1;
var PENDING_TTL = 2 * 60 * 1000;
var MAX_CHOICES = 8;

// "text" and "message" say nothing about which service to use. When Clairic
// hears them as a connection name we ignore it and use the saved route.
var GENERIC_CONNECTIONS = {
    text: true,
    texts: true,
    texting: true,
    message: true,
    messages: true,
    chat: true,
    send: true
};

// Only map words the user says when they mean a service. "text" is
// deliberately absent here: it is ambiguous in a send request, but it is a
// sensible answer to "Which one?".
var CONNECTION_SYNONYMS = {
    imessage: 'imessage',
    'i message': 'imessage',
    blue: 'imessage',
    beeper: 'beeper',
    whatsapp: 'whatsapp',
    wa: 'whatsapp',
    telegram: 'telegram',
    tg: 'telegram',
    'google chat': 'google chat',
    gchat: 'google chat',
    googlechat: 'google chat'
};

var CHOICE_SYNONYMS = {
    text: 'sms',
    texts: 'sms',
    texting: 'sms',
    imessage: 'imessage',
    'i message': 'imessage',
    blue: 'imessage',
    beeper: 'beeper',
    whatsapp: 'whatsapp',
    wa: 'whatsapp',
    telegram: 'telegram',
    tg: 'telegram',
    'google chat': 'google chat',
    gchat: 'google chat',
    googlechat: 'google chat'
};

var ORDINALS = {
    one: 0, first: 0, '1': 0, '1st': 0,
    two: 1, second: 1, '2': 1, '2nd': 1,
    three: 2, third: 2, '3': 2, '3rd': 2,
    four: 3, fourth: 3, '4': 3, '4th': 3
};

var STALE_PHRASES = [
    'no longer allowed',
    'connection changed',
    'this account has changed',
    'invalid chat reference',
    'choose the chat again'
];

var cachedTargets = null;

function storage() {
    return typeof localStorage === 'undefined' ? null : localStorage;
}

function available() {
    return typeof Pebble !== 'undefined' && typeof Pebble.invokeAction === 'function';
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

function last4(value) {
    var valueDigits = digits(value);
    return valueDigits.length > 4 ? valueDigits.slice(-4) : valueDigits;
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

function connectionName(value) {
    return normalize(value).replace(/^(on|via|using|with|through)\s+/, '');
}

function isGenericConnection(value) {
    var clean = connectionName(value);
    return !clean || !!GENERIC_CONNECTIONS[clean];
}

function parseChatId(value) {
    var text = trim(value);
    if (text.indexOf('chat:') !== 0) {
        return null;
    }
    var parts = text.slice(5).split(':');
    if (parts.length !== 3) {
        return null;
    }
    var decoded = [];
    for (var i = 0; i < parts.length; i++) {
        try {
            decoded.push(decodeURIComponent(parts[i]));
        } catch (error) {
            decoded.push(parts[i]);
        }
    }
    if (!decoded[0] || !decoded[1] || !decoded[2]) {
        return null;
    }
    return { connection: decoded[0], account: decoded[1], room: decoded[2] };
}

function target(uuid, action, kind, name) {
    return { uuid: uuid, action: action, kind: kind, name: name };
}

var CHAT_TARGET = target(CHAT_PLUGIN, CHAT_ACTION, 'chat', 'Chat');
var BEEPER_TARGET = target(BEEPER_PLUGIN, BEEPER_ACTION, 'beeper', 'Beeper (Index)');

function addTarget(list, value) {
    for (var i = 0; i < list.length; i++) {
        if (list[i].uuid === value.uuid && list[i].action === value.action) {
            return;
        }
    }
    list.push(value);
}

/**
 * Ask the Pebble app which plugins are installed and which actions they offer.
 * Chat is preferred when both are present because it has a chat list, exact
 * chat IDs and the iMessage/SMS connections.
 */
function discoverPlugins() {
    if (cachedTargets) {
        return cachedTargets;
    }
    var found = [];
    var plugins = [];
    try {
        if (typeof Pebble !== 'undefined' && typeof Pebble.enumeratePlugins === 'function') {
            plugins = Pebble.enumeratePlugins() || [];
        }
    } catch (error) {
        plugins = [];
    }
    for (var i = 0; i < plugins.length; i++) {
        var plugin = plugins[i] || {};
        var actions = plugin.actions || [];
        for (var j = 0; j < actions.length; j++) {
            var action = actions[j] && actions[j].name;
            if (action === CHAT_ACTION) {
                addTarget(found, target(plugin.uuid || CHAT_PLUGIN, action, 'chat',
                    plugin.name || 'Chat'));
            } else if (action === BEEPER_ACTION) {
                addTarget(found, target(plugin.uuid || BEEPER_PLUGIN, action, 'beeper',
                    plugin.name || 'Beeper (Index)'));
            }
        }
    }
    found.sort(function(a, b) {
        return (a.kind === 'chat' ? 0 : 1) - (b.kind === 'chat' ? 0 : 1);
    });
    log.info('messages.plugins', {
        plugins: found.map(function(value) {
            return { kind: value.kind, uuid: value.uuid, action: value.action };
        })
    });
    cachedTargets = found;
    return found;
}

function clearPluginCache() {
    cachedTargets = null;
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

function invoke(plugin, action, args, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: plugin || CHAT_PLUGIN,
            action: action,
            args: args || {}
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

function unavailable(kind) {
    if (kind === 'beeper') {
        return {
            ok: false,
            code: 'unavailable',
            error: 'Beeper (Index) is not ready. Approve a contact in its settings, then try again.'
        };
    }
    return {
        ok: false,
        code: 'unavailable',
        error: 'Update the Pebble app and install the Chat plugin, then try again.'
    };
}

function noPlugin() {
    return {
        ok: false,
        code: 'unavailable',
        error: 'No messaging plugin is available. Install the Chat plugin, or set up Beeper (Index) in the Pebble app.'
    };
}

/**
 * A person is the name they are spoken as, not the service. This lets an
 * iMessage chat and an SMS chat for the same contact share one route, while
 * two different people who happen to share a first name stay separate.
 */
function personKey(chat) {
    var name = chat.recipient_name || chat.contact_name || chat.name || chat.nickname;
    if (name) {
        return (chat.is_group ? 'group:' : 'person:') + normalize(name);
    }
    var ref = parseChatId(chat.chat_id);
    var room = (ref && ref.room) || chat.roomId || chat.phone || '';
    if (digits(room)) {
        return 'tel:' + digits(room);
    }
    return 'chat:' + trim(chat.chat_id);
}

function routeAliases(chat, spoken) {
    var out = [];
    addAlias(out, chat.name);
    addAlias(out, chat.nickname);
    addAlias(out, chat.recipient_name);
    addAlias(out, chat.contact_name);
    addAlias(out, chat.roomId);
    addAlias(out, chat.phone);
    addAlias(out, spoken);
    var ref = parseChatId(chat.chat_id);
    if (ref) {
        addAlias(out, ref.room);
        addAlias(out, ref.account);
    }
    var extra = chat.aliases || [];
    for (var i = 0; i < extra.length; i++) {
        addAlias(out, extra[i]);
    }
    var phone = chat.phone || (ref && ref.room) || '';
    if (digits(phone)) {
        addAlias(out, digits(phone));
    }
    return out;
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
        // Routes are an optimisation; losing one only means asking again.
    }
}

function routeKind(chat) {
    if (chat.plugin_kind === 'beeper' || chat.action === BEEPER_ACTION) {
        return 'beeper';
    }
    return 'chat';
}

function remember(chat, spoken) {
    if (!chat) {
        return null;
    }
    var kind = routeKind(chat);
    if (kind === 'chat' && !chat.chat_id) {
        return null;
    }
    if (kind === 'beeper' && !chat.contact_name && !chat.recipient_name) {
        return null;
    }
    var state = readRoutes();
    var key = personKey(chat);
    var aliases = routeAliases(chat, spoken);
    var found = null;
    for (var i = 0; i < state.routes.length; i++) {
        var current = state.routes[i];
        if ((chat.chat_id && current.chat_id === chat.chat_id) ||
            (current.person_key && current.person_key === key)) {
            found = current;
            break;
        }
    }
    var ref = parseChatId(chat.chat_id);
    var route = {
        person_key: key,
        plugin_kind: kind,
        plugin: trim(chat.plugin || (kind === 'beeper' ? BEEPER_PLUGIN : CHAT_PLUGIN)),
        action: trim(chat.action || (kind === 'beeper' ? BEEPER_ACTION : CHAT_ACTION)),
        chat_id: trim(chat.chat_id),
        contact_name: trim(chat.contact_name),
        connection: trim(chat.connection),
        connection_name: trim(chat.connection_name),
        network: trim(chat.network),
        recipient_name: trim(chat.recipient_name || chat.contact_name ||
            chat.name || chat.nickname || spoken),
        name: trim(chat.name),
        nickname: trim(chat.nickname),
        phone: trim(chat.phone),
        room: trim((ref && ref.room) || chat.roomId),
        is_group: !!chat.is_group,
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
    log.info('messages.route.saved', {
        key: route.person_key,
        kind: route.plugin_kind,
        connection: route.connection,
        network: route.network,
        aliases: route.aliases.length
    });
    return route;
}

function rememberBeeper(plugin, contactName, spoken) {
    var name = trim(contactName) || trim(spoken);
    return remember({
        plugin: plugin,
        action: BEEPER_ACTION,
        plugin_kind: 'beeper',
        contact_name: name,
        recipient_name: name,
        name: name
    }, spoken);
}

function forgetRoute(route) {
    var state = readRoutes();
    var kept = [];
    for (var i = 0; i < state.routes.length; i++) {
        var current = state.routes[i];
        if (route.chat_id && current.chat_id === route.chat_id) {
            continue;
        }
        if (!route.chat_id && route.person_key && current.person_key === route.person_key) {
            continue;
        }
        if (!route.chat_id && !route.person_key && route.plugin_kind === current.plugin_kind &&
            normalize(route.contact_name) === normalize(current.contact_name)) {
            continue;
        }
        kept.push(current);
    }
    if (kept.length === state.routes.length) {
        return;
    }
    state.routes = kept;
    writeRoutes(state);
    log.info('messages.route.forgotten', {
        kind: route.plugin_kind,
        chat_id: route.chat_id,
        contact_name: route.contact_name
    });
}

function clearRoutes() {
    var store = storage();
    if (store) {
        store.removeItem(ROUTES_KEY);
    }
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

function routeValues(route) {
    var values = (route.aliases || []).slice();
    addAlias(values, route.recipient_name);
    addAlias(values, route.contact_name);
    addAlias(values, route.name);
    addAlias(values, route.nickname);
    addAlias(values, route.phone);
    addAlias(values, route.room);
    return values;
}

function routeMatchesExact(route, query, phone) {
    var phoneValue = digits(route.phone || route.room || '');
    if (phone && phoneValue.length >= 3 && samePhone(phoneValue, phone)) {
        return true;
    }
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

function pickRoute(routes) {
    if (!routes.length) {
        return {};
    }
    var keys = {};
    for (var i = 0; i < routes.length; i++) {
        keys[routes[i].person_key || routes[i].chat_id || routes[i].contact_name] = true;
    }
    if (Object.keys(keys).length === 1) {
        return { route: routes[0] };
    }
    return { ambiguous: routes };
}

function findRoute(recipient) {
    var query = normalize(recipient);
    var phone = digits(recipient);
    if (!query && !phone) {
        return {};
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
    return pickRoute(exact.length ? exact : partial);
}

function listChats(plugin, callback) {
    if (!available()) {
        callback(unavailable('chat'));
        return;
    }
    invoke(plugin || CHAT_PLUGIN, LIST_ACTION, {}, function(result) {
        if (!result || result.ok === false) {
            callback(result || { ok: false, code: 'failed' });
            return;
        }
        var data = result.data || result;
        var chats = data && data.chats;
        if (Object.prototype.toString.call(chats) !== '[object Array]') {
            chats = [];
        }
        var errors = data && data.errors;
        if (Object.prototype.toString.call(errors) !== '[object Array]') {
            errors = [];
        }
        callback({ ok: true, chats: chats, errors: errors });
    });
}

function chatValues(chat) {
    var out = [];
    addAlias(out, chat.roomId);
    addAlias(out, chat.name);
    addAlias(out, chat.nickname);
    addAlias(out, chat.recipient_name);
    addAlias(out, chat.phone);
    var ref = parseChatId(chat.chat_id);
    if (ref) {
        addAlias(out, ref.room);
        addAlias(out, ref.account);
    }
    var extra = chat.aliases || [];
    for (var i = 0; i < extra.length; i++) {
        addAlias(out, extra[i]);
    }
    return out;
}

function valuesMatchExact(values, query, phone) {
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

function valuesMatchPartial(values, query) {
    if (query.length < 2) {
        return false;
    }
    for (var i = 0; i < values.length; i++) {
        if (values[i] && values[i].indexOf(query) !== -1) {
            return true;
        }
    }
    return false;
}

function matchChats(chats, recipient) {
    var query = normalize(recipient);
    var phone = digits(recipient);
    if (!query && !phone) {
        return [];
    }
    var exact = [];
    var partial = [];
    for (var i = 0; i < chats.length; i++) {
        var values = chatValues(chats[i]);
        if (valuesMatchExact(values, query, phone)) {
            exact.push(chats[i]);
        } else if (valuesMatchPartial(values, query)) {
            partial.push(chats[i]);
        }
    }
    return exact.length ? exact : partial;
}

function connectionValues(chat) {
    var out = [];
    addAlias(out, chat.connection);
    addAlias(out, chat.connection_name);
    addAlias(out, chat.network);
    return out;
}

function connectionMatches(chat, spoken) {
    var query = connectionName(spoken);
    if (!query) {
        return false;
    }
    var synonyms = CONNECTION_SYNONYMS[query];
    var terms = synonyms ? [query, synonyms] : [query];
    var values = connectionValues(chat);
    for (var i = 0; i < values.length; i++) {
        for (var j = 0; j < terms.length; j++) {
            if (values[i] === terms[j] ||
                values[i].indexOf(terms[j]) !== -1 ||
                terms[j].indexOf(values[i]) !== -1) {
                return true;
            }
        }
    }
    return false;
}

function filterChatsByConnection(chats, spoken) {
    if (isGenericConnection(spoken)) {
        return chats;
    }
    var out = [];
    for (var i = 0; i < chats.length; i++) {
        if (connectionMatches(chats[i], spoken)) {
            out.push(chats[i]);
        }
    }
    return out;
}

function availableConnections(chats) {
    var names = [];
    for (var i = 0; i < chats.length; i++) {
        var name = trim(chats[i].connection_name || chats[i].network || chats[i].connection);
        if (name && names.indexOf(name) === -1) {
            names.push(name);
        }
    }
    return names;
}

function baseLabel(chat) {
    return trim(chat.network || chat.connection_name || chat.connection) || 'chat';
}

function choiceLabels(chats) {
    var labels = [];
    var counts = {};
    var used = {};
    var i;
    for (i = 0; i < chats.length; i++) {
        var base = baseLabel(chats[i]);
        labels.push(base);
        counts[base] = (counts[base] || 0) + 1;
    }
    for (i = 0; i < chats.length; i++) {
        if (counts[labels[i]] < 2) {
            used[labels[i]] = true;
            continue;
        }
        // The account is what differs between two SMS SIMs. The contact's
        // phone number is shared, so it cannot tell them apart.
        var ref = parseChatId(chats[i].chat_id);
        var discriminator = (ref && last4(ref.account)) || '';
        var label = discriminator ?
            labels[i] + ' (' + discriminator + ')' :
            labels[i] + ' ' + (i + 1);
        if (used[label]) {
            label = labels[i] + ' ' + (i + 1);
        }
        labels[i] = label;
        used[label] = true;
    }
    return labels;
}

function choiceQuestion(recipient, chats) {
    var labels = choiceLabels(chats);
    var who = trim(recipient) || 'That contact';
    if (labels.length === 2) {
        return who + ' has ' + labels[0] + ' and ' + labels[1] + '. Which one?';
    }
    var list = labels.slice(0, -1).join(', ') + ', and ' + labels[labels.length - 1];
    return who + ' has ' + list + '. Which one?';
}

function setPending(recipient, text, chats) {
    var store = storage();
    if (!store) {
        return;
    }
    var pending = {
        version: PENDING_VERSION,
        recipient: trim(recipient),
        text: trim(text),
        labels: choiceLabels(chats),
        chats: [],
        at: Date.now()
    };
    for (var i = 0; i < chats.length && i < MAX_CHOICES; i++) {
        var chat = chats[i];
        pending.chats.push({
            plugin: trim(chat.plugin),
            action: trim(chat.action),
            plugin_kind: trim(chat.plugin_kind),
            chat_id: trim(chat.chat_id),
            connection: trim(chat.connection),
            connection_name: trim(chat.connection_name),
            network: trim(chat.network),
            name: trim(chat.name),
            nickname: trim(chat.nickname),
            recipient_name: trim(chat.recipient_name),
            phone: trim(chat.phone),
            roomId: trim(chat.roomId),
            aliases: chat.aliases || [],
            is_group: !!chat.is_group
        });
    }
    try {
        store.setItem(PENDING_KEY, JSON.stringify(pending));
    } catch (error) {
        // Asking again is better than sending to the wrong chat.
    }
}

function readPending() {
    var store = storage();
    if (!store) {
        return null;
    }
    var raw = store.getItem(PENDING_KEY);
    if (!raw) {
        return null;
    }
    try {
        var pending = JSON.parse(raw);
        if (!pending || pending.version !== PENDING_VERSION) {
            return null;
        }
        if (Date.now() - (pending.at || 0) > PENDING_TTL) {
            return null;
        }
        if (Object.prototype.toString.call(pending.chats) !== '[object Array]' ||
            !pending.chats.length) {
            return null;
        }
        return pending;
    } catch (error) {
        return null;
    }
}

function clearPending() {
    var store = storage();
    if (store) {
        store.removeItem(PENDING_KEY);
    }
}

function ordinalIndex(prompt) {
    var clean = normalize(prompt)
        .replace(/^(the|number|option)\s+/, '')
        .replace(/\s+one$/, '');
    return Object.prototype.hasOwnProperty.call(ORDINALS, clean) ? ORDINALS[clean] : -1;
}

function pendingChatMatches(chat, label, prompt) {
    var query = connectionName(prompt);
    var terms = [query];
    var synonym = CHOICE_SYNONYMS[query];
    if (synonym && terms.indexOf(synonym) === -1) {
        terms.push(synonym);
    }
    // "the SMS one" and "the text one" should still pick the SMS chat.
    for (var key in CHOICE_SYNONYMS) {
        if (Object.prototype.hasOwnProperty.call(CHOICE_SYNONYMS, key) &&
            query.indexOf(key) !== -1 &&
            terms.indexOf(CHOICE_SYNONYMS[key]) === -1) {
            terms.push(CHOICE_SYNONYMS[key]);
        }
    }
    // Only channel words distinguish choices. The recipient is already
    // fixed, so including their name would match every candidate.
    var values = [
        label,
        chat.connection,
        chat.connection_name,
        chat.network
    ];
    var ref = parseChatId(chat.chat_id);
    if (ref) {
        values.push(ref.connection);
        values.push(last4(ref.account));
    }
    for (var i = 0; i < values.length; i++) {
        var value = normalize(values[i]);
        if (!value) {
            continue;
        }
        for (var j = 0; j < terms.length; j++) {
            if (value === terms[j] ||
                value.indexOf(terms[j]) !== -1 ||
                terms[j].indexOf(value) !== -1) {
                return true;
            }
        }
    }
    return false;
}

/**
 * A one-shot answer to the previous "Which one?" question. A longer prompt is
 * treated as a fresh request, so "text Sarah on SMS" is not mistaken for a
 * choice between chats.
 */
function pendingReply(prompt) {
    var pending = readPending();
    if (!pending) {
        clearPending();
        return null;
    }
    var words = normalize(prompt).split(' ');
    if (words.length > 1 && GENERIC_CONNECTIONS[words[0]]) {
        clearPending();
        return null;
    }
    var index = ordinalIndex(prompt);
    if (index >= 0 && index < pending.chats.length) {
        var chosen = pending.chats[index];
        clearPending();
        return { chat: chosen, recipient: pending.recipient, text: pending.text };
    }
    var matched = [];
    for (var i = 0; i < pending.chats.length; i++) {
        if (pendingChatMatches(pending.chats[i], pending.labels[i], prompt)) {
            matched.push(i);
        }
    }
    if (!matched.length) {
        clearPending();
        return null;
    }
    if (matched.length === 1) {
        clearPending();
        return {
            chat: pending.chats[matched[0]],
            recipient: pending.recipient,
            text: pending.text
        };
    }
    var narrowed = [];
    for (var j = 0; j < matched.length; j++) {
        narrowed.push(pending.chats[matched[j]]);
    }
    setPending(pending.recipient, pending.text, narrowed);
    return { question: choiceQuestion(pending.recipient, narrowed) };
}

function newOperationId() {
    return 'ta-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function isStale(result) {
    var message = normalize(result && (result.message || result.error || ''));
    for (var i = 0; i < STALE_PHRASES.length; i++) {
        if (message.indexOf(STALE_PHRASES[i]) !== -1) {
            return true;
        }
    }
    return false;
}

function mergeChat(chat, data) {
    var out = {};
    var sources = [chat, data];
    for (var s = 0; s < sources.length; s++) {
        var source = sources[s] || {};
        for (var key in source) {
            if (Object.prototype.hasOwnProperty.call(source, key) &&
                source[key] !== '' && source[key] !== null &&
                typeof source[key] !== 'undefined') {
                out[key] = source[key];
            }
        }
    }
    return out;
}

function sentName(result, fallback) {
    var text = result && typeof result.text === 'string' ? trim(result.text) : '';
    var match = /^Sent to (.+?)\.?$/i.exec(text);
    return match ? match[1] : fallback;
}

function success(chat, result) {
    var name = trim(chat.recipient_name || chat.contact_name ||
        chat.name || chat.nickname) || 'them';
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
            chat_id: trim(chat.chat_id),
            connection: trim(chat.connection),
            network: trim(chat.network),
            recipient_name: name,
            plugin: trim(chat.plugin),
            action: trim(chat.action),
            plugin_kind: routeKind(chat)
        }
    };
}

function failure(result, kind) {
    var code = (result && result.code) || 'failed';
    var message = trim(result && (result.message || result.error));

    if (kind === 'beeper') {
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

    if (code === 'unavailable' || code === 'PLUGIN_UNAVAILABLE') {
        return unavailable('chat');
    }
    if (code === 'PERMISSION_DENIED') {
        return {
            ok: false,
            code: code,
            error: 'Allow Tiny to send messages in the Pebble app, then try again.'
        };
    }
    if (code === 'AUTH_REQUIRED') {
        return {
            ok: false,
            code: code,
            error: 'Sign in to the Chat plugin, then try again.'
        };
    }
    if (code === 'TIMEOUT') {
        return {
            ok: false,
            code: code,
            error: 'The Chat plugin took too long. Check your messages before trying again.'
        };
    }
    if (code === 'RATE_LIMITED') {
        return {
            ok: false,
            code: code,
            error: 'The Chat plugin is busy. Try again in a moment.'
        };
    }
    if (/^several allowed chats match/i.test(message)) {
        return {
            ok: false,
            code: 'choice',
            error: 'That name matches more than one chat. Say which app to use.'
        };
    }
    if (/^no allowed chat matches/i.test(message)) {
        return {
            ok: false,
            code: 'no-chat',
            error: 'No approved chat matches. Add it in the Chat plugin settings.'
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

function noConnection(connection, chats) {
    if (connectionName(connection).indexOf('sim') !== -1) {
        return {
            ok: false,
            code: 'sim',
            error: 'The Chat plugin can\'t choose a SIM from the watch. It uses your phone\'s default SMS SIM. Say "on SMS" to send a text.'
        };
    }
    var names = availableConnections(chats);
    return {
        ok: false,
        code: 'no-connection',
        error: 'I can\'t send with ' + connection + '. ' +
            (names.length ? 'Available: ' + names.join(', ') + '.' : 'Check Chat settings.')
    };
}

function askChoice(recipient, chats, text, callback) {
    setPending(recipient, text, chats);
    callback({
        ok: false,
        code: 'choice',
        error: choiceQuestion(recipient, chats),
        data: { choices: choiceLabels(chats) }
    });
}

function sendChatTarget(chat, text, spoken, allowRetry, callback) {
    if (!chat || !chat.chat_id) {
        callback({
            ok: false,
            code: 'no-chat',
            error: 'No approved chat for ' + (spoken || 'that contact') + '.'
        });
        return;
    }
    var payload = {
        text: text,
        chat_id: chat.chat_id,
        operation_id: newOperationId()
    };
    invoke(chat.plugin || CHAT_PLUGIN, CHAT_ACTION, payload, function(result) {
        if (result && result.ok !== false) {
            var merged = mergeChat(chat, result.data || result || {});
            remember(merged, spoken);
            callback(success(merged, result));
            return;
        }
        if (allowRetry && isStale(result)) {
            forgetRoute(chat);
            log.info('messages.route.stale', {
                chat_id: chat.chat_id,
                code: result && result.code
            });
            resolveWithCurrentPlugins(spoken, text, '', callback);
            return;
        }
        callback(failure(result, 'chat'));
    });
}

function sendBeeperTarget(target, text, spoken, callback) {
    var contactName = trim(target.contact_name || target.recipient_name || spoken);
    if (!contactName) {
        callback({
            ok: false,
            code: 'recipient',
            error: 'Who should I message?'
        });
        return;
    }
    var plugin = target.plugin || BEEPER_PLUGIN;
    // The built-in tool schema names the argument contact_name. Its Kotlin
    // side decodes snake_case, so contactName would be ignored.
    invoke(plugin, BEEPER_ACTION, {
        contact_name: contactName,
        text: text
    }, function(result) {
        if (result && result.ok !== false) {
            var name = sentName(result, contactName);
            rememberBeeper(plugin, name, spoken);
            callback(success({
                plugin: plugin,
                action: BEEPER_ACTION,
                plugin_kind: 'beeper',
                contact_name: name,
                recipient_name: name
            }, result));
            return;
        }
        callback(failure(result, 'beeper'));
    });
}

function resolveAndSendChat(plugin, recipient, text, connection, callback) {
    listChats(plugin.uuid, function(result) {
        if (!result.ok) {
            callback(failure(result, 'chat'));
            return;
        }
        var chats = result.chats || [];
        if (!chats.length) {
            callback({
                ok: false,
                code: 'no-chats',
                error: result.errors && result.errors.length ?
                    'The Chat plugin could not list approved chats. Check Chat settings.' :
                    'No approved chats. Add contacts in the Chat plugin settings.'
            });
            return;
        }
        for (var i = 0; i < chats.length; i++) {
            chats[i].plugin = plugin.uuid;
            chats[i].action = CHAT_ACTION;
            chats[i].plugin_kind = 'chat';
        }
        if (!isGenericConnection(connection)) {
            var filtered = filterChatsByConnection(chats, connection);
            if (!filtered.length) {
                callback(noConnection(connection, chats));
                return;
            }
            chats = filtered;
        }
        var matches = matchChats(chats, recipient);
        if (!matches.length) {
            callback({
                ok: false,
                code: 'no-chat',
                error: 'No approved ' +
                    (connection ? connectionName(connection) + ' ' : '') +
                    'chat for ' + recipient + '. Add it in Chat settings.'
            });
            return;
        }
        if (matches.length > 1) {
            askChoice(recipient, matches, text, callback);
            return;
        }
        sendChatTarget(matches[0], text, recipient, false, callback);
    });
}

/**
 * Try the installed plugins in preference order. Chat is first when both are
 * present. If the chosen plugin is unavailable, try the next one.
 */
function resolveWithCurrentPlugins(recipient, text, connection, callback) {
    var targets = discoverPlugins();
    if (!targets.length) {
        callback(noPlugin());
        return;
    }
    tryTarget(targets, 0, recipient, text, connection, callback);
}

function tryTarget(targets, index, recipient, text, connection, callback) {
    if (index >= targets.length) {
        callback(noPlugin());
        return;
    }
    var plugin = targets[index];
    function next(result) {
        if (result && result.ok === false && result.code === 'unavailable' &&
            index + 1 < targets.length) {
            clearPluginCache();
            tryTarget(targets, index + 1, recipient, text, connection, callback);
            return;
        }
        callback(result);
    }
    if (plugin.kind === 'beeper') {
        sendBeeperTarget({
            plugin: plugin.uuid,
            action: BEEPER_ACTION,
            contact_name: recipient
        }, text, recipient, next);
        return;
    }
    resolveAndSendChat(plugin, recipient, text, connection, next);
}

function sendRoute(route, text, spoken, callback) {
    if (route.plugin_kind === 'beeper' || route.action === BEEPER_ACTION) {
        sendBeeperTarget(route, text, spoken, callback);
        return;
    }
    sendChatTarget(route, text, spoken, true, callback);
}

function send(args, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    args = args || {};
    var text = trim(args.text);
    if (!text) {
        done({ ok: false, code: 'text', error: 'What should the message say?' });
        return;
    }
    if (!available()) {
        done(noPlugin());
        return;
    }
    if (args.chat && args.chat.chat_id) {
        sendChatTarget(args.chat, text, trim(args.recipient), false, done);
        return;
    }
    if (args.chat && (args.chat.contact_name || args.chat.action === BEEPER_ACTION)) {
        sendBeeperTarget(args.chat, text, trim(args.recipient), done);
        return;
    }
    if (args.chat_id) {
        sendChatTarget({
            chat_id: trim(args.chat_id),
            plugin: trim(args.plugin) || CHAT_PLUGIN,
            action: CHAT_ACTION
        }, text, trim(args.recipient), false, done);
        return;
    }
    var recipient = trim(args.recipient);
    if (!recipient) {
        done({ ok: false, code: 'recipient', error: 'Who should I message?' });
        return;
    }
    var connection = isGenericConnection(args.connection) ? '' : trim(args.connection);
    if (!connection) {
        var found = findRoute(recipient);
        if (found.route) {
            sendRoute(found.route, text, recipient, done);
            return;
        }
        if (found.ambiguous) {
            askChoice(recipient, found.ambiguous, text, done);
            return;
        }
    }
    resolveWithCurrentPlugins(recipient, text, connection, done);
}

exports.CHAT_PLUGIN = CHAT_PLUGIN;
exports.CHAT_ACTION = CHAT_ACTION;
exports.BEEPER_PLUGIN = BEEPER_PLUGIN;
exports.BEEPER_ACTION = BEEPER_ACTION;
exports.PLUGIN_UUID = PLUGIN_UUID;
exports.SEND_ACTION = SEND_ACTION;
exports.LIST_ACTION = LIST_ACTION;
exports.ROUTES_KEY = ROUTES_KEY;
exports.PENDING_KEY = PENDING_KEY;
exports.available = available;
exports.discoverPlugins = discoverPlugins;
exports.clearPluginCache = clearPluginCache;
exports.listChats = listChats;
exports.send = send;
exports.findRoute = findRoute;
exports.remember = remember;
exports.rememberBeeper = rememberBeeper;
exports.forget = forgetRoute;
exports.clearRoutes = clearRoutes;
exports.choiceQuestion = choiceQuestion;
exports.choiceLabels = choiceLabels;
exports.setPending = setPending;
exports.pendingReply = pendingReply;
exports.clearPending = clearPending;
exports.parseChatId = parseChatId;
exports.isStale = isStale;
exports.reset = function() {
    clearRoutes();
    clearPending();
    clearPluginCache();
};
