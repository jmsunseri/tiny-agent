/**
 * Notes. Plain text, stored on the phone, newest first.
 *
 * This module is pure storage: no network, no model, no watch. The agent's
 * note tools and the Clay Notes tab share it. The tab renders a bounded
 * window (see clay-config.js), but the store keeps everything up to the caps
 * below so a note is never silently dropped just because the page is small.
 */

var STORAGE_KEY = 'ta.notes';
var SCHEMA_VERSION = 1;
var MAX_NOTES = 200;
var MAX_TOTAL_CHARS = 100000;
var MAX_NOTE_CHARS = 2000;
var MATCH_THRESHOLD = 0.5;

var STOPWORDS = {
    a: true, an: true, the: true, my: true, our: true, your: true,
    to: true, for: true, of: true, on: true, in: true, at: true,
    and: true, or: true, is: true, are: true, was: true, were: true,
    it: true, that: true, this: true, with: true, about: true,
    please: true, note: true, notes: true, list: true,
    me: true, i: true, we: true, you: true,
    // Command verbs can leak into an extracted note reference; they are never
    // the distinguishing part of a note's content.
    add: true, get: true, got: true, buy: true, remove: true, delete: true,
    change: true, put: true, take: true, make: true, remember: true,
    also: true, plus: true, new: true
};

// Common ways people name the same note. Matching is still deterministic; this
// only maps the vocabulary, so "my shopping list" reaches a note titled
// "Groceries" without asking a model or guessing at the note's text.
var CONCEPTS = {
    grocery: { grocery: true, shopping: true, shop: true },
    car: { car: true, auto: true, vehicle: true },
    trip: { trip: true, travel: true, vacation: true },
    medicine: {
        medicine: true, medication: true, med: true,
        prescription: true, pharmacy: true
    },
    work: { work: true, job: true },
    school: { school: true, class: true, college: true, university: true }
};

var SYNONYMS = {};
for (var concept in CONCEPTS) {
    if (CONCEPTS.hasOwnProperty(concept)) {
        for (var word in CONCEPTS[concept]) {
            if (CONCEPTS[concept].hasOwnProperty(word)) {
                SYNONYMS[word] = concept;
            }
        }
    }
}

function storage() {
    if (typeof localStorage === 'undefined') {
        return null;
    }
    return localStorage;
}

function empty() {
    return {
        version: SCHEMA_VERSION,
        notes: []
    };
}

function load() {
    var store = storage();
    if (!store) {
        return empty();
    }
    var raw;
    try {
        raw = store.getItem(STORAGE_KEY);
    } catch (e) {
        return empty();
    }
    if (!raw) {
        return empty();
    }
    var data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        return empty();
    }
    if (!data || data.version !== SCHEMA_VERSION ||
        Object.prototype.toString.call(data.notes) !== '[object Array]') {
        return empty();
    }
    var clean = [];
    for (var i = 0; i < data.notes.length; i++) {
        var note = data.notes[i];
        if (!note || typeof note.id !== 'string' || typeof note.text !== 'string') {
            continue;
        }
        var previous = null;
        if (note.previous && typeof note.previous.text === 'string') {
            previous = {
                text: String(note.previous.text),
                cleaned: !!note.previous.cleaned,
                at: Number(note.previous.at) || 0
            };
        }
        clean.push({
            id: note.id,
            text: String(note.text),
            raw: typeof note.raw === 'string' ? String(note.raw) : String(note.text),
            createdAt: Number(note.createdAt) || 0,
            updatedAt: Number(note.updatedAt) || Number(note.createdAt) || 0,
            cleaned: !!note.cleaned,
            previous: previous
        });
    }
    data.notes = clean;
    return data;
}

function save(data) {
    var store = storage();
    if (!store) {
        return;
    }
    try {
        store.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
        // Notes are small next to the browser quota, but a large transcript
        // could still crowd them out. Keep the newest half and retry once.
        data.notes = data.notes.slice(Math.floor(data.notes.length / 2));
        try {
            store.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch (e2) {
            // Give up quietly rather than break the turn.
        }
    }
}

function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

function clampText(text) {
    var value = tidy(text);
    if (value.length > MAX_NOTE_CHARS) {
        value = value.substring(0, MAX_NOTE_CHARS);
    }
    return value;
}

function newId(now) {
    return 'ta-note-' + (now || Date.now()).toString(36) + '-' +
        Math.random().toString(36).slice(2, 8);
}

function findBy(data, id) {
    for (var i = 0; i < data.notes.length; i++) {
        if (data.notes[i].id === id) {
            return data.notes[i];
        }
    }
    return null;
}

function all() {
    var list = load().notes.map(function(note, index) {
        return { note: note, index: index };
    });
    // Newest first; equal millisecond timestamps fall back to insertion order,
    // so a note added later never sorts below one added earlier in the same tick.
    list.sort(function(a, b) {
        return (b.note.createdAt - a.note.createdAt) || (b.index - a.index);
    });
    return list.map(function(entry) {
        return entry.note;
    });
}

function get(id) {
    return findBy(load(), id);
}

function totalChars(notes) {
    var total = 0;
    for (var i = 0; i < notes.length; i++) {
        total += notes[i].text.length;
    }
    return total;
}

function oldestIndexExcept(notes, keepId) {
    for (var i = 0; i < notes.length; i++) {
        if (notes[i].id !== keepId) {
            return i;
        }
    }
    return -1;
}

function trim(data, keepId) {
    data.notes.sort(function(a, b) {
        return a.createdAt - b.createdAt;
    });
    var total = totalChars(data.notes);
    while (data.notes.length > MAX_NOTES) {
        var drop = oldestIndexExcept(data.notes, keepId);
        if (drop === -1) {
            break;
        }
        total -= data.notes[drop].text.length;
        data.notes.splice(drop, 1);
    }
    while (total > MAX_TOTAL_CHARS && data.notes.length > 1) {
        var overflow = oldestIndexExcept(data.notes, keepId);
        if (overflow === -1) {
            overflow = 0;
        }
        total -= data.notes[overflow].text.length;
        data.notes.splice(overflow, 1);
    }
    if (total > MAX_TOTAL_CHARS && data.notes.length === 1) {
        var only = data.notes[0];
        only.text = only.text.substring(0, MAX_TOTAL_CHARS);
        only.raw = only.raw.substring(0, MAX_TOTAL_CHARS);
    }
}

function add(text, cleaned) {
    var data = load();
    var now = Date.now();
    var value = clampText(text);
    var note = {
        id: newId(now),
        text: value,
        raw: value,
        createdAt: now,
        updatedAt: now,
        cleaned: !!cleaned,
        previous: null
    };
    data.notes.push(note);
    trim(data, note.id);
    save(data);
    return note;
}

function setText(id, text, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var value = clampText(text);
    if (!value) {
        return null;
    }
    note.text = value;
    note.cleaned = !!cleaned;
    trim(data, note.id);
    save(data);
    return note;
}

function applyEdit(id, text, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var value = clampText(text);
    if (!value) {
        return null;
    }
    note.previous = {
        text: note.text,
        cleaned: !!note.cleaned,
        at: note.updatedAt
    };
    note.text = value;
    note.cleaned = !!cleaned;
    note.updatedAt = Date.now();
    trim(data, note.id);
    save(data);
    return note;
}

function undo(id) {
    var data = load();
    var note = findBy(data, id);
    if (!note || !note.previous) {
        return null;
    }
    var current = {
        text: note.text,
        cleaned: !!note.cleaned,
        at: note.updatedAt
    };
    note.text = note.previous.text;
    note.cleaned = !!note.previous.cleaned;
    note.updatedAt = Date.now();
    note.previous = current;
    trim(data, note.id);
    save(data);
    return note;
}

function remove(id) {
    var data = load();
    for (var i = 0; i < data.notes.length; i++) {
        if (data.notes[i].id === id) {
            data.notes.splice(i, 1);
            save(data);
            return true;
        }
    }
    return false;
}

function clear() {
    var store = storage();
    if (!store) {
        return;
    }
    try {
        store.removeItem(STORAGE_KEY);
    } catch (e) {
        // ignore
    }
}

function stem(token) {
    if (token.length > 4 && token.slice(-3) === 'ies') {
        return token.slice(0, -3) + 'y';
    }
    if (token.length > 4 && token.slice(-3) === 'oes') {
        return token.slice(0, -2);
    }
    if (token.length > 4 && /(?:ses|xes|zes|ches|shes)$/.test(token)) {
        return token.slice(0, -2);
    }
    if (token.length > 3 && token.slice(-1) === 's' && token.slice(-2) !== 'ss') {
        return token.slice(0, -1);
    }
    return token;
}

function tokens(text) {
    var raw = String(text == null ? '' : text).toLowerCase().replace(/['\u2019]/g, '');
    var parts = raw.split(/[^a-z0-9]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
        var token = stem(parts[i]);
        if (!token || STOPWORDS[token]) {
            continue;
        }
        out.push(SYNONYMS[token] || token);
    }
    return out;
}

function overlap(queryTokens, noteTokens) {
    if (!queryTokens.length) {
        return 0;
    }
    var seen = {};
    for (var i = 0; i < noteTokens.length; i++) {
        seen[noteTokens[i]] = true;
    }
    var matched = 0;
    for (var j = 0; j < queryTokens.length; j++) {
        if (seen[queryTokens[j]]) {
            matched++;
        }
    }
    return matched / queryTokens.length;
}

function find(query) {
    var wanted = tokens(query);
    if (!wanted.length) {
        return null;
    }
    var list = all();
    var best = null;
    var bestScore = 0;
    for (var i = 0; i < list.length; i++) {
        var score = overlap(wanted, tokens(list[i].text));
        // all() is newest first, so a tie keeps the newer note.
        if (score > bestScore) {
            best = list[i];
            bestScore = score;
        }
    }
    return bestScore >= MATCH_THRESHOLD ? best : null;
}

function lastChanged() {
    var list = all();
    var best = null;
    for (var i = 0; i < list.length; i++) {
        if (!list[i].previous) {
            continue;
        }
        if (!best || list[i].updatedAt > best.updatedAt) {
            best = list[i];
        }
    }
    return best;
}

function stats() {
    var list = load().notes;
    return {
        count: list.length,
        chars: totalChars(list),
        maxNotes: MAX_NOTES,
        maxChars: MAX_TOTAL_CHARS,
        maxNoteChars: MAX_NOTE_CHARS
    };
}

exports.STORAGE_KEY = STORAGE_KEY;
exports.SCHEMA_VERSION = SCHEMA_VERSION;
exports.MAX_NOTES = MAX_NOTES;
exports.MAX_TOTAL_CHARS = MAX_TOTAL_CHARS;
exports.MAX_NOTE_CHARS = MAX_NOTE_CHARS;
exports.MATCH_THRESHOLD = MATCH_THRESHOLD;
exports.load = load;
exports.add = add;
exports.all = all;
exports.get = get;
exports.setText = setText;
exports.applyEdit = applyEdit;
exports.undo = undo;
exports.remove = remove;
exports.clear = clear;
exports.find = find;
exports.lastChanged = lastChanged;
exports.stats = stats;
exports.tokens = tokens;
exports.overlap = overlap;
