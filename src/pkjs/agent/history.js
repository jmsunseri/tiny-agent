/**
 * Phone-side conversation history.
 *
 * The full transcript is kept for the Clay History tab. The model only ever
 * sees a small recent window (see recentMessages / recentContext).
 */

var STORAGE_KEY = 'ta.transcript';
var TIME_FACT_KEY = 'ta.timefact';
var EVENT_FACT_KEY = 'ta.eventfact';
var PLACE_FACT_KEY = 'ta.placefact';
var FACT_PLAN_KEY = 'ta.factplan';
var SCHEMA_VERSION = 2;
var MAX_TURNS = 500;
var MAX_TOTAL_CHARS = 200000;
var MAX_CONTEXT_MESSAGES = 4;
var CONTEXT_CHARS = 2000;
var RESOLVER_CONTEXT_CHARS = 3000;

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

function clearFacts() {
    var store = storage();
    if (!store) {
        return;
    }
    store.removeItem(TIME_FACT_KEY);
    store.removeItem(EVENT_FACT_KEY);
    store.removeItem(PLACE_FACT_KEY);
    store.removeItem(FACT_PLAN_KEY);
}

function begin(preferredThreadId) {
    var data = load();
    if (preferredThreadId && preferredThreadId !== data.threadId) {
        data = empty(preferredThreadId);
        // A new thread has no shared subject, so the remembered event and its
        // source snippet must not leak into it.
        clearFacts();
    }
    if (!data.threadId) {
        data.threadId = newThreadId();
    }
    save(data);
    return data.threadId;
}

function append(role, text, attribution) {
    var data = load();
    if (!data.threadId) {
        data.threadId = newThreadId();
    }
    var turn = {
        role: role,
        text: String(text || ''),
        at: (new Date()).getTime()
    };
    if (attribution) {
        turn.attribution = String(attribution);
    }
    data.turns.push(turn);
    trim(data);
    save(data);
}

// A cancelled turn never answered its prompt, so the question is removed from
// the transcript rather than left to steer the next request. Search from the
// end because an asynchronous note error may have been appended after it.
function removeUser(prompt) {
    var data = load();
    for (var i = data.turns.length - 1; i >= 0; i--) {
        var turn = data.turns[i];
        if (turn.role === 'user' && turn.text === prompt) {
            data.turns.splice(i, 1);
            save(data);
            return true;
        }
    }
    return false;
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

function recentMessages(maxTurns, maxChars) {
    var data = load();
    var turns = data.turns.slice(-(maxTurns || MAX_CONTEXT_MESSAGES));
    var messages = [];
    for (var i = 0; i < turns.length; i++) {
        messages.push({
            role: turns[i].role === 'user' ? 'user' : 'assistant',
            content: turns[i].text
        });
    }
    var limit = typeof maxChars === 'number' ? maxChars : CONTEXT_CHARS;
    if (messages.length <= 2) {
        return messages;
    }
    // Keep the newest exchange whole, then add older messages until the
    // character budget is reached. The resolver can read eight turns to find
    // a reference, but it must not grow without bound.
    var kept = [];
    var chars = 0;
    for (var j = messages.length - 1; j >= 0; j--) {
        var length = messages[j].content.length;
        if (kept.length >= 2 && chars + length > limit) {
            break;
        }
        kept.unshift(messages[j]);
        chars += length;
    }
    return kept;
}

function clear() {
    clearFacts();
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

// The last event the engine actually read, including the snippet the answer
// came from. A follow-up such as "who are they playing?" or "where is it?"
// can then be answered from that snippet instead of searching again: the
// opponent and venue were already on screen in the source result.
function setEventFact(fact) {
    var store = storage();
    if (!store || !fact) {
        return;
    }
    store.setItem(EVENT_FACT_KEY, JSON.stringify(fact));
}

function getEventFact() {
    var store = storage();
    if (!store) {
        return null;
    }
    var raw = store.getItem(EVENT_FACT_KEY);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        return null;
    }
}

// The needs plan for the last web question. A later follow-up uses it to tell
// whether last turn's value belongs to the property being asked now, instead
// of binding the value to whatever subject is current.
function setFactPlan(plan) {
    var store = storage();
    if (!store || !plan || !plan.needs || !plan.needs.length) {
        return;
    }
    store.setItem(FACT_PLAN_KEY, JSON.stringify({
        needs: plan.needs,
        relation: plan.relation || '',
        at: (new Date()).getTime()
    }));
}

function getFactPlan() {
    var store = storage();
    if (!store) {
        return null;
    }
    var raw = store.getItem(FACT_PLAN_KEY);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        return null;
    }
}

// The place the user was just shown. A follow-up such as "what about driving"
// can route to it without another search, and a new thread clears it with the
// other facts.
function setPlaceFact(fact) {
    var store = storage();
    if (!store || !fact) {
        return;
    }
    store.setItem(PLACE_FACT_KEY, JSON.stringify(fact));
}

function getPlaceFact() {
    var store = storage();
    if (!store) {
        return null;
    }
    var raw = store.getItem(PLACE_FACT_KEY);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        return null;
    }
}

function clearPlaceFact() {
    var store = storage();
    if (store) {
        store.removeItem(PLACE_FACT_KEY);
    }
}

var FACT_KEYS = [TIME_FACT_KEY, EVENT_FACT_KEY, PLACE_FACT_KEY, FACT_PLAN_KEY];

// A cancelled turn may have written a time, event or plan while it was
// resolving. Keep the facts as they were before the turn so a quick follow-up
// does not inherit context from a request the user stopped.
function snapshotFacts() {
    var store = storage();
    var snapshot = {};
    if (!store) {
        return snapshot;
    }
    for (var i = 0; i < FACT_KEYS.length; i++) {
        snapshot[FACT_KEYS[i]] = store.getItem(FACT_KEYS[i]);
    }
    return snapshot;
}

function restoreFacts(snapshot) {
    var store = storage();
    if (!store || !snapshot) {
        return;
    }
    for (var i = 0; i < FACT_KEYS.length; i++) {
        var key = FACT_KEYS[i];
        if (snapshot[key] == null) {
            store.removeItem(key);
        } else {
            store.setItem(key, snapshot[key]);
        }
    }
}

exports.begin = begin;
exports.append = append;
exports.removeUser = removeUser;
exports.recentContext = recentContext;
exports.recentMessages = recentMessages;
exports.clear = clear;
exports.load = load;
exports.save = save;
exports.setTimeFact = setTimeFact;
exports.getTimeFact = getTimeFact;
exports.setEventFact = setEventFact;
exports.getEventFact = getEventFact;
exports.setFactPlan = setFactPlan;
exports.getFactPlan = getFactPlan;
exports.snapshotFacts = snapshotFacts;
exports.restoreFacts = restoreFacts;

exports.setPlaceFact = setPlaceFact;
exports.getPlaceFact = getPlaceFact;
exports.clearPlaceFact = clearPlaceFact;
exports.clearFacts = clearFacts;
exports.newThreadId = newThreadId;
exports.STORAGE_KEY = STORAGE_KEY;
exports.MAX_CONTEXT_MESSAGES = MAX_CONTEXT_MESSAGES;
exports.CONTEXT_CHARS = CONTEXT_CHARS;
exports.RESOLVER_CONTEXT_CHARS = RESOLVER_CONTEXT_CHARS;
