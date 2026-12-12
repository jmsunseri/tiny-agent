/**
 * Notes. Structured, stored on the phone, newest first.
 *
 * A note has a short title, optional prose content, and an optional list of
 * items. The split matters: "add bread to that note" appends one item instead
 * of asking a model to rewrite the whole note, and the Clay page can render a
 * real title and list instead of one wall of text.
 *
 * This module is pure storage: no network, no model, no watch. The agent's
 * note tools and the Clay Notes tab share it. The tab renders a bounded
 * window (see clay-config.js), but the store keeps everything up to the caps
 * below so a note is never silently dropped just because the page is small.
 */

var STORAGE_KEY = 'ta.notes';
var SCHEMA_VERSION = 2;
var MAX_NOTES = 200;
var MAX_NOTE_CHARS = 2000;
var MAX_TITLE_CHARS = 80;
var MAX_ITEM_CHARS = 800;
var match = require('./match');
var util = require('../agent/util');

function empty() {
    return {
        version: SCHEMA_VERSION,
        notes: []
    };
}

function itemKey(item) {
    return util.tidy(item).toLowerCase().replace(/[.,;:!?。、，；：！？]+$/g, '').replace(/\s+/g, ' ');
}

function sameItem(a, b) {
    return itemKey(a) === itemKey(b);
}

function normalizeItems(items) {
    var out = [];
    var source;
    if (Object.prototype.toString.call(items) === '[object Array]') {
        source = items;
    } else if (typeof items === 'string') {
        var splits = /[,;，；、・]/;
        source = items.indexOf('\n') !== -1 ? items.split('\n') :
            (splits.test(items) ? items.split(splits) : [items]);
    } else {
        source = [];
    }
    for (var i = 0; i < source.length; i++) {
        var item = util.tidy(source[i]).replace(/^[-*\u2022\u30fb]\s*/, '');
        if (!item) {
            continue;
        }
        var duplicate = false;
        for (var j = 0; j < out.length; j++) {
            if (sameItem(out[j], item)) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate) {
            out.push(item);
        }
    }
    return out;
}

/**
 * Turn one block of dictated text into a title, prose, and list items.
 *
 * The first line is treated as a heading when the note spans several lines,
 * which is how people already dictate headings ("Groceries:") and how the
 * previous plain-text store laid notes out. Single-line notes stay prose until
 * the cleanup model supplies a title.
 */
function parseText(text) {
    var raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    var lines = raw.split('\n');
    var nonEmpty = [];
    for (var i = 0; i < lines.length; i++) {
        var line = util.tidy(lines[i]).replace(/^[-*\u2022\u30fb]\s*/, '');
        if (line) {
            nonEmpty.push(line);
        }
    }
    if (!nonEmpty.length) {
        return { title: '', content: '', items: [] };
    }
    if (nonEmpty.length === 1) {
        var single = nonEmpty[0];
        var heading = single.match(/^([^:：]{1,80})[:：]\s*(.+)$/);
        if (heading) {
            var rest = util.tidy(heading[2]);
            var parts = rest.split(/,|;|，|；|、|・|\s+and\s+/);
            if (parts.length > 1) {
                return {
                    title: util.tidy(heading[1]),
                    content: '',
                    items: normalizeItems(parts)
                };
            }
            return {
                title: util.tidy(heading[1]),
                content: rest,
                items: []
            };
        }
        return { title: '', content: single, items: [] };
    }
    // A bare list with no heading ("milk\neggs\nbread") should stay a list;
    // taking the first line as a title would turn the first item into a name.
    var bareList = true;
    for (var b = 0; b < nonEmpty.length; b++) {
        if (nonEmpty[b].indexOf(' ') !== -1) {
            bareList = false;
            break;
        }
    }
    if (bareList && nonEmpty[0].slice(-1) !== ':' && nonEmpty[0].slice(-1) !== '：') {
        return { title: '', content: '', items: normalizeItems(nonEmpty) };
    }
    var first = nonEmpty[0].replace(/[:：]\s*$/, '');
    if (first.length <= MAX_TITLE_CHARS) {
        return {
            title: first,
            content: '',
            items: normalizeItems(nonEmpty.slice(1))
        };
    }
    return {
        title: '',
        content: nonEmpty.join('\n'),
        items: []
    };
}

function normalizeValue(value) {
    if (typeof value === 'string') {
        return parseText(value);
    }
    if (!value || typeof value !== 'object') {
        return { title: '', content: '', items: [] };
    }
    if (!value.title && !value.content &&
        !(Object.prototype.toString.call(value.items) === '[object Array]' && value.items.length) &&
        typeof value.text === 'string') {
        return parseText(value.text);
    }
    return {
        title: typeof value.title === 'string' ? value.title.replace(/[:：]\s*$/, '') : '',
        content: typeof value.content === 'string' ? value.content : '',
        items: normalizeItems(value.items)
    };
}

/**
 * Clamp a structured note to the storage caps. The budget subtracts line
 * separators too, so format() can never exceed MAX_NOTE_CHARS.
 */
function clampValue(value) {
    var title = util.tidy(value.title);
    var content = util.tidy(value.content);
    var items = normalizeItems(value.items);
    var lines = (title ? 1 : 0) + (content ? 1 : 0) + items.length;
    var budget = Math.max(0, MAX_NOTE_CHARS - lines);

    if (title.length > MAX_TITLE_CHARS) {
        title = title.substring(0, MAX_TITLE_CHARS);
    }
    if (title.length > budget) {
        title = title.substring(0, budget);
        budget = 0;
    } else {
        budget -= title.length;
    }

    if (content.length > budget) {
        content = content.substring(0, budget);
        budget = 0;
    } else {
        budget -= content.length;
    }

    var kept = [];
    for (var i = 0; i < items.length && budget > 0; i++) {
        var item = items[i];
        if (item.length > MAX_ITEM_CHARS) {
            item = item.substring(0, MAX_ITEM_CHARS);
        }
        if (item.length > budget) {
            item = item.substring(0, budget);
        }
        if (item) {
            kept.push(item);
            budget -= item.length;
        }
    }
    return { title: title, content: content, items: kept };
}

/**
 * A note as one line of text: the title, then the prose, then the items joined
 * by commas. The reply is shown on a watch, where a newline costs a whole row,
 * so the items are flattened here rather than by the caller.
 */
function format(note) {
    var value = normalizeValue(note);
    var body = value.content || '';
    if (value.items.length) {
        var list = value.items.join(', ');
        if (body) {
            // Prose and items are both present: close the sentence, then run
            // the items on as a comma-separated tail.
            if (!/[.!?。！？]\s*$/.test(body)) {
                body += '.';
            }
            body += ' ' + list;
        } else {
            body = list;
        }
    }
    if (!value.title) {
        return body;
    }
    return body ? value.title + ': ' + body : value.title;
}

function previousValue(previous) {
    if (!previous) {
        return null;
    }
    if (!previous.title && !previous.content &&
        !(Object.prototype.toString.call(previous.items) === '[object Array]' && previous.items.length) &&
        typeof previous.text === 'string') {
        var parsed = parseText(previous.text);
        return {
            title: parsed.title,
            content: parsed.content,
            items: parsed.items,
            cleaned: !!previous.cleaned,
            at: Number(previous.at) || 0
        };
    }
    return {
        title: String(previous.title || ''),
        content: String(previous.content || ''),
        items: normalizeItems(previous.items),
        cleaned: !!previous.cleaned,
        at: Number(previous.at) || 0
    };
}

function load() {
    var store = util.storage();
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
    if (!data || (data.version !== 1 && data.version !== SCHEMA_VERSION) ||
        Object.prototype.toString.call(data.notes) !== '[object Array]') {
        return empty();
    }
    var clean = [];
    for (var i = 0; i < data.notes.length; i++) {
        var note = data.notes[i];
        if (!note || typeof note.id !== 'string') {
            continue;
        }
        var value = normalizeValue(note);
        // Keep any record that still holds text. A structured note keeps the
        // original dictation in raw, and an item edit can empty the title,
        // prose and items; dropping the record then would delete the note
        // without anyone asking.
        var stored = typeof note.raw === 'string' ? note.raw :
            (typeof note.text === 'string' ? note.text : '');
        if (!value.title && !value.content && !value.items.length && !stored) {
            continue;
        }
        var previous = previousValue(note.previous);
        clean.push({
            id: note.id,
            title: String(value.title || ''),
            content: String(value.content || ''),
            items: normalizeItems(value.items),
            raw: typeof note.raw === 'string' ? String(note.raw) :
                (typeof note.text === 'string' ? String(note.text) : format(value)),
            createdAt: Number(note.createdAt) || 0,
            updatedAt: Number(note.updatedAt) || Number(note.createdAt) || 0,
            cleaned: !!note.cleaned,
            previous: previous
        });
    }
    data.notes = clean;
    data.version = SCHEMA_VERSION;
    return data;
}

function save(data) {
    var store = util.storage();
    if (!store) {
        return;
    }
    util.saveHalving(store, STORAGE_KEY, data, 'notes');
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
    // Most recently changed first. An edit moves a note to the top, and voice
    // matching uses the same order. Equal timestamps fall back to insertion
    // order, so a note added later never sorts below one added earlier.
    list.sort(function(a, b) {
        return (b.note.updatedAt - a.note.updatedAt) ||
            (b.note.createdAt - a.note.createdAt) ||
            (b.index - a.index);
    });
    return list.map(function(entry) {
        return entry.note;
    });
}

function get(id) {
    return findBy(load(), id);
}

function mostRecent() {
    return all()[0] || null;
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
    // Prune the least recently changed note, matching the list order, so an
    // old note that was just edited is not the first thing to disappear.
    data.notes.sort(function(a, b) {
        return (a.updatedAt - b.updatedAt) || (a.createdAt - b.createdAt);
    });
    while (data.notes.length > MAX_NOTES) {
        var drop = oldestIndexExcept(data.notes, keepId);
        if (drop === -1) {
            break;
        }
        data.notes.splice(drop, 1);
    }
}

function add(value, cleaned) {
    var data = load();
    var now = Date.now();
    var note = clampValue(normalizeValue(value));
    var raw = typeof value === 'string' ? value :
        (value && typeof value.raw === 'string' ? value.raw : format(note));
    var created = {
        id: newId(now),
        title: note.title,
        content: note.content,
        items: note.items,
        raw: String(raw).substring(0, MAX_NOTE_CHARS),
        createdAt: now,
        updatedAt: now,
        cleaned: !!cleaned,
        previous: null
    };
    data.notes.push(created);
    trim(data, created.id);
    save(data);
    return created;
}

function setNote(id, value, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var next = clampValue(normalizeValue(value));
    if (!next.title && !next.content && !next.items.length) {
        return null;
    }
    note.title = next.title;
    note.content = next.content;
    note.items = next.items;
    note.cleaned = !!cleaned;
    trim(data, note.id);
    save(data);
    return note;
}

function snapshot(note) {
    return {
        title: note.title,
        content: note.content,
        items: note.items.slice(),
        cleaned: !!note.cleaned,
        at: note.updatedAt
    };
}

function applyEdit(id, value, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var next = clampValue(normalizeValue(value));
    if (!next.title && !next.content && !next.items.length) {
        return null;
    }
    note.previous = snapshot(note);
    note.title = next.title;
    note.content = next.content;
    note.items = next.items;
    note.cleaned = !!cleaned;
    note.updatedAt = Date.now();
    trim(data, note.id);
    save(data);
    return note;
}

function isEmptyValue(value) {
    return !value.title && !value.content && !value.items.length;
}

function sameItems(a, b) {
    if (a.length !== b.length) {
        return false;
    }
    for (var i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

function sameValue(note, next) {
    return note.title === next.title && note.content === next.content &&
        sameItems(note.items, next.items);
}

/**
 * A manual edit staged from the Clay Notes tab. Like applyEdit, except the
 * note's cleanup state is preserved (typing in the settings page is not a
 * dictation to clean up) and an edit that normalizes to the stored value is
 * a no-op: no undo snapshot is consumed and updatedAt does not move, so the
 * caller can compare formats to tell a real change from a re-save.
 */
function applyManualEdit(id, value) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var next = clampValue(normalizeValue(value));
    if (isEmptyValue(next)) {
        return null;
    }
    if (sameValue(note, next)) {
        return note;
    }
    return applyEdit(id, next, note.cleaned);
}

function appendItems(id, items, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var add = normalizeItems(items);
    if (!add.length) {
        return note;
    }
    var next = note.items.slice();
    var changed = false;
    for (var i = 0; i < add.length; i++) {
        var present = false;
        for (var j = 0; j < next.length; j++) {
            if (sameItem(next[j], add[i])) {
                present = true;
                break;
            }
        }
        if (!present) {
            next.push(add[i]);
            changed = true;
        }
    }
    if (!changed) {
        return note;
    }
    note.previous = snapshot(note);
    note.items = next;
    note.cleaned = !!cleaned;
    note.updatedAt = Date.now();
    trim(data, note.id);
    save(data);
    return note;
}

function removeItems(id, items, cleaned) {
    var data = load();
    var note = findBy(data, id);
    if (!note) {
        return null;
    }
    var remove = [];
    var wanted = normalizeItems(items);
    for (var i = 0; i < wanted.length; i++) {
        remove.push(itemKey(wanted[i]));
    }
    if (!remove.length) {
        return note;
    }
    var exact = {};
    for (var r = 0; r < remove.length; r++) {
        exact[remove[r]] = false;
        for (var e = 0; e < note.items.length; e++) {
            if (itemKey(note.items[e]) === remove[r]) {
                exact[remove[r]] = true;
                break;
            }
        }
    }
    var next = [];
    var changed = false;
    for (var j = 0; j < note.items.length; j++) {
        var key = itemKey(note.items[j]);
        var drop = false;
        for (var k = 0; k < remove.length; k++) {
            if (exact[remove[k]] ? key === remove[k] : key.indexOf(remove[k]) !== -1) {
                drop = true;
                break;
            }
        }
        if (drop) {
            changed = true;
        } else {
            next.push(note.items[j]);
        }
    }
    if (!changed) {
        return null;
    }
    // Removing every item from a note that has no title or prose would leave
    // nothing to show, and an empty record is not a note. Refuse the edit, the
    // same way setNote and applyEdit do, so a note is only ever removed by an
    // explicit delete.
    if (!note.title && !note.content && !next.length) {
        return null;
    }
    note.previous = snapshot(note);
    note.items = next;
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
    var current = snapshot(note);
    note.title = note.previous.title;
    note.content = note.previous.content;
    note.items = note.previous.items.slice();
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

function removeAll() {
    var data = load();
    var count = data.notes.length;
    if (!count) {
        return 0;
    }
    data.notes = [];
    save(data);
    // Report success only when the reloaded store is actually empty, so a
    // failed write cannot masquerade as a successful bulk delete.
    return load().notes.length === 0 ? count : 0;
}

function clear() {
    var store = util.storage();
    if (!store) {
        return;
    }
    try {
        store.removeItem(STORAGE_KEY);
    } catch (e) {
        // ignore
    }
}

/**
 * Score how well a note answers a spoken reference. A note is matched by its
 * name: the title. A note the user never titled has no name to match, so its
 * body stands in for one. The items and prose of a titled note are deliberately
 * not searched, because a shared item word ("the thing with the milk") reached
 * the wrong list as often as the right one.
 *
 * Coverage, not an average: a word the note was never going to contain does not
 * dilute the words that did match. Coverage is capped at three words so a long
 * request cannot match on one incidental word. A reference made only of generic
 * words ("that note") still scores zero, which lets the tools fall back to the
 * most recent note.
 */
function scoreNote(wanted, note) {
    var set = note.title ?
        match.tokenSet(note.title) :
        match.tokenSet(note.content + ' ' + note.items.join(' '));
    return match.coverage(wanted, set);
}

/**
 * The one note that clearly answers a spoken reference, or null when nothing
 * reaches the match threshold.
 */
function find(query) {
    var wanted = match.tokens(query);
    if (!wanted.length) {
        return null;
    }
    var list = all();
    var best = null;
    var bestScore = 0;
    for (var i = 0; i < list.length; i++) {
        var score = scoreNote(wanted, list[i]);
        // all() is newest first, so a tie keeps the newer note.
        if (score > bestScore) {
            best = list[i];
            bestScore = score;
        }
    }
    return bestScore >= match.MATCH_THRESHOLD ? best : null;
}

/**
 * Rank every note that shares a word with a spoken reference, best first.
 * Ties keep the newer note, which is also the order all() uses. The update tool
 * uses this to offer a choice when the reference does not clearly name one
 * note, instead of silently creating a duplicate.
 */
function ranked(query) {
    var wanted = match.tokens(query);
    if (!wanted.length) {
        return [];
    }
    var list = all();
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var score = scoreNote(wanted, list[i]);
        if (score > 0) {
            out.push({ note: list[i], score: score });
        }
    }
    out.sort(function(a, b) {
        if (b.score !== a.score) {
            return b.score - a.score;
        }
        return b.note.updatedAt - a.note.updatedAt;
    });
    return out;
}

function candidates(query, limit) {
    var out = ranked(query);
    return limit && out.length > limit ? out.slice(0, limit) : out;
}

/**
 * Resolve a spoken reference. Generic references ("that note", "it") mean the
 * most recently changed note; a named reference still has to match.
 */
function resolve(query) {
    if (!match.tokens(query).length) {
        return mostRecent();
    }
    return find(query);
}

function isGeneric(query) {
    return match.tokens(query).length === 0;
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
        maxNotes: MAX_NOTES,
        maxNoteChars: MAX_NOTE_CHARS
    };
}

exports.STORAGE_KEY = STORAGE_KEY;
exports.SCHEMA_VERSION = SCHEMA_VERSION;
exports.MAX_NOTES = MAX_NOTES;
exports.MAX_NOTE_CHARS = MAX_NOTE_CHARS;
exports.MAX_TITLE_CHARS = MAX_TITLE_CHARS;
exports.MATCH_THRESHOLD = match.MATCH_THRESHOLD;
exports.MATCH_MARGIN = match.MATCH_MARGIN;
exports.load = load;
exports.add = add;
exports.all = all;
exports.get = get;
exports.setNote = setNote;
exports.applyEdit = applyEdit;
exports.applyManualEdit = applyManualEdit;
exports.appendItems = appendItems;
exports.removeItems = removeItems;
exports.undo = undo;
exports.remove = remove;
exports.removeAll = removeAll;
exports.clear = clear;
exports.find = find;
exports.candidates = candidates;
exports.resolve = resolve;
exports.isGeneric = isGeneric;
exports.mostRecent = mostRecent;
exports.lastChanged = lastChanged;
exports.stats = stats;
exports.tokens = match.tokens;
exports.parseText = parseText;
exports.normalizeValue = normalizeValue;
exports.normalizeItems = normalizeItems;
exports.format = format;
/**
 * The block form of a note: the title, then the prose, then one item per line.
 * A notes app keeps the lines the user wrote; only the watch reply flattens
 * them, so an exported copy must use this rather than `format`.
 */
exports.formatMultiline = function(note) {
    var value = normalizeValue(note);
    var lines = [];
    var hasBody = !!value.content || value.items.length > 0;
    if (value.title) {
        lines.push(value.title + (hasBody ? ':' : ''));
    }
    if (value.content) {
        lines.push(value.content);
    }
    for (var i = 0; i < value.items.length; i++) {
        lines.push(value.items[i]);
    }
    return lines.join('\n');
};
