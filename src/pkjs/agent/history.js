/**
 * Phone-side conversation history.
 *
 * The full transcript is kept for the Clay History tab. The model only ever
 * sees a small recent window (see recentMessages / recentContext).
 */

var STORAGE_KEY = 'ta.transcript';
var TIME_FACT_KEY = 'ta.timefact';
var SCHEMA_VERSION = 2;
var MAX_TURNS = 500;
var MAX_TOTAL_CHARS = 200000;
var MAX_CONTEXT_MESSAGES = 4;
var CONTEXT_CHARS = 2000;

function storage() {
    if (typeof localStorage === 'undefined') {
        return null;
    }
    return localStorage;
}

function newThreadId() {
    var random = Math.floor(Math.random() * 0xFFFFFF).toString(16);
    return 'ta-' + (new Date()).getTime().toString(16) + '-' + random;
}

function empty(threadId) {
    return {
        version: SCHEMA_VERSION,
        threadId: threadId || '',
        turns: [],
        updated: 0
    };
}

function load() {
    var store = storage();
    if (!store) {
        return empty('');
    }
    var raw = store.getItem(STORAGE_KEY);
    if (!raw) {
        return empty('');
    }
    try {
        var data = JSON.parse(raw);
        if (!data || data.version !== SCHEMA_VERSION) {
            return empty('');
        }
        if (!data.turns || Object.prototype.toString.call(data.turns) !== '[object Array]') {
            return empty('');
        }
        return data;
    } catch (e) {
        return empty('');
    }
}

function save(data) {
    var store = storage();
    if (!store) {
        return;
    }
    data.updated = (new Date()).getTime();
    try {
        store.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
        data.turns = data.turns.slice(Math.floor(data.turns.length / 2));
        try {
            store.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch (e2) {
            // Give up quietly; history is an optimisation.
        }
    }
}

function trim(data) {
    while (data.turns.length > MAX_TURNS) {
        data.turns.shift();
    }
    var total = 0;
    for (var i = 0; i < data.turns.length; i++) {
        total += data.turns[i].text.length;
    }
    while (total > MAX_TOTAL_CHARS && data.turns.length > 10) {
        total -= data.turns.shift().text.length;
    }
}

function begin(preferredThreadId) {
    var data = load();
    if (preferredThreadId && preferredThreadId !== data.threadId) {
        data = empty(preferredThreadId);
    }
    if (!data.threadId) {
        data.threadId = newThreadId();
    }
    save(data);
    return data.threadId;
}

function append(role, text) {
    var data = load();
    if (!data.threadId) {
        data.threadId = newThreadId();
    }
    data.turns.push({
        role: role,
        text: String(text || ''),
        at: (new Date()).getTime()
    });
    trim(data);
    save(data);
}

function recentContext() {
    var data = load();
    var turns = data.turns;
    var lines = [];
    var chars = 0;
    for (var i = turns.length - 1; i >= 0 && lines.length < MAX_CONTEXT_MESSAGES; i--) {
        var turn = turns[i];
        var label = turn.role === 'user' ? 'User' : 'Assistant';
        var line = label + ': ' + turn.text;
        if (chars + line.length > CONTEXT_CHARS) {
            break;
        }
        lines.unshift(line);
        chars += line.length + 1;
    }
    return lines.join('\n');
}

function recentMessages(maxTurns) {
    var data = load();
    var turns = data.turns.slice(-(maxTurns || MAX_CONTEXT_MESSAGES));
    var messages = [];
    for (var i = 0; i < turns.length; i++) {
        messages.push({
            role: turns[i].role === 'user' ? 'user' : 'assistant',
            content: turns[i].text
        });
    }
    return messages;
}

function clear() {
    var store = storage();
    if (store) {
        store.removeItem(TIME_FACT_KEY);
    }
    var data = empty(newThreadId());
    save(data);
    return data.threadId;
}

// The last event time the engine converted. A later question such as "what
// time is that in Taipei?" can convert from the original zone again instead
// of guessing from the assistant's wording.
function setTimeFact(fact) {
    var store = storage();
    if (!store || !fact) {
        return;
    }
    store.setItem(TIME_FACT_KEY, JSON.stringify(fact));
}

function getTimeFact() {
    var store = storage();
    if (!store) {
        return null;
    }
    var raw = store.getItem(TIME_FACT_KEY);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        return null;
    }
}

exports.begin = begin;
exports.append = append;
exports.recentContext = recentContext;
exports.recentMessages = recentMessages;
exports.clear = clear;
exports.load = load;
exports.save = save;
exports.setTimeFact = setTimeFact;
exports.getTimeFact = getTimeFact;
exports.newThreadId = newThreadId;
exports.STORAGE_KEY = STORAGE_KEY;
exports.MAX_CONTEXT_MESSAGES = MAX_CONTEXT_MESSAGES;
