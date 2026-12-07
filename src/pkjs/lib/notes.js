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
var MATCH_THRESHOLD = 0.5;
/**
 * Two notes this close can both answer a reference. The update tool asks
 * rather than picking the margin's winner, because picking wrongly edits the
 * wrong list.
 */
var MATCH_MARGIN = 0.15;

var STOPWORDS = {
    a: true, an: true, the: true, my: true, our: true, your: true,
    to: true, for: true, of: true, on: true, in: true, at: true,
    and: true, or: true, is: true, are: true, was: true, were: true,
    it: true, that: true, this: true, with: true, about: true,
    please: true, note: true, notes: true, list: true, lists: true,
    me: true, i: true, we: true, you: true,
    // Command verbs and filler nouns can leak into an extracted note
    // reference; they are never the distinguishing part of a note.
    add: true, get: true, got: true, buy: true, remove: true, delete: true,
    change: true, put: true, take: true, make: true, remember: true,
    also: true, plus: true, new: true, thing: true, things: true,
    stuff: true, item: true, items: true, entry: true, entries: true,
    write: true, wrote: true, written: true, say: true, said: true,
    tell: true, told: true, mention: true, mentioned: true,
    // Chinese, Japanese and Korean filler and "note" words. A wide-script
    // reference is tokenised per character (see tokens()), so these are the
    // single characters and the whole words that carry no meaning on their own.
    '的': true, '了': true, '呢': true, '嗎': true, '吗': true, '吧': true,
    '啊': true, '我': true, '你': true, '他': true, '她': true, '它': true,
    '這': true, '这': true, '那': true, '個': true, '个': true, '是': true,
    '在': true, '和': true, '與': true, '与': true, '請': true, '请': true,
    '把': true, '給': true, '给': true, '幫': true, '帮': true,
    '筆': true, '笔': true, '記': true, '记': true,
    '筆記': true, '笔记': true, '便簽': true, '便签': true,
    '清單': true, '清单': true, '列表': true, '東西': true, '东西': true,
    '我的': true, '你的': true, '他的': true, '她的': true,
    '這個': true, '这个': true, '那個': true, '那个': true,
    'の': true, 'は': true, 'を': true, 'に': true, 'が': true,
    'で': true, 'と': true, 'も': true, 'へ': true, 'や': true
};

// Common ways people name the same note. Matching is still deterministic; this
// only maps the vocabulary, so "my shopping list" reaches a note titled
// "Groceries" without asking a model or guessing at the note's text.
var CONCEPTS = {
    grocery: { grocery: true, groceries: true, shopping: true, shop: true },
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

function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

function itemKey(item) {
    return tidy(item).toLowerCase().replace(/[.,;:!?。、，；：！？]+$/g, '').replace(/\s+/g, ' ');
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
        var item = tidy(source[i]).replace(/^[-*\u2022\u30fb]\s*/, '');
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
        var line = tidy(lines[i]).replace(/^[-*\u2022\u30fb]\s*/, '');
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
            var rest = tidy(heading[2]);
            var parts = rest.split(/,|;|，|；|、|・|\s+and\s+/);
            if (parts.length > 1) {
                return {
                    title: tidy(heading[1]),
                    content: '',
                    items: normalizeItems(parts)
                };
            }
            return {
                title: tidy(heading[1]),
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
    var title = tidy(value.title);
    var content = tidy(value.content);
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

/**
 * Characters that only separate words: whitespace, ASCII and Latin-1
 * punctuation, general punctuation, and CJK and full-width punctuation.
 * Letters of any script stay inside a word, so a Chinese or Cyrillic title is
 * not erased the way an ASCII-only split erases it.
 */
var SEPARATORS = /[\s!-\/:-@\[-`{-~\u00a1-\u00bf\u00d7\u00f7\u2000-\u206f\u3000-\u303f\u30fb\ufe30-\ufe4f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/;
var ASCII_WORD = /^[a-z0-9]+$/;
// Scripts written without spaces between words. A word cannot be recovered
// without a dictionary, so these are indexed as single characters and
// overlapping bigrams, which is enough to match a name against a reference.
var WIDE_WORD = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/**
 * Fold accented Latin letters onto their base letters so "café" matches
 * "cafe". normalize() is not guaranteed in the phone's JavaScript runtime, so
 * a missing implementation leaves the word alone rather than failing the turn.
 */
function fold(word) {
    if (typeof word.normalize !== 'function') {
        return word;
    }
    try {
        return word.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    } catch (error) {
        return word;
    }
}

function tokens(text) {
    var raw = String(text == null ? '' : text).toLowerCase().replace(/['\u2019]/g, '');
    var parts = raw.split(SEPARATORS);
    var out = [];
    function push(token) {
        if (!token || STOPWORDS[token]) {
            return;
        }
        out.push(SYNONYMS[token] || token);
    }
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part) {
            continue;
        }
        if (WIDE_WORD.test(part)) {
            var chars = part.split('');
            for (var c = 0; c < chars.length; c++) {
                push(chars[c]);
            }
            for (var b = 0; b + 1 < chars.length; b++) {
                // A bigram that includes a filler character is noise on both
                // sides; skipping it keeps 「那個筆記」 as empty as "that note".
                if (STOPWORDS[chars[b]] || STOPWORDS[chars[b + 1]]) {
                    continue;
                }
                push(chars[b] + chars[b + 1]);
            }
            continue;
        }
        var word = fold(part);
        if (ASCII_WORD.test(word)) {
            push(stem(word));
            continue;
        }
        // Cyrillic, Greek, Arabic and other spaced scripts: the word is the
        // token, and the English plural rules do not apply to it.
        push(word);
    }
    return out;
}

function tokenSet(text) {
    var list = tokens(text);
    var seen = {};
    for (var i = 0; i < list.length; i++) {
        seen[list[i]] = true;
    }
    return seen;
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
        tokenSet(note.title) :
        tokenSet(note.content + ' ' + note.items.join(' '));
    var total = 0;
    for (var i = 0; i < wanted.length; i++) {
        if (set[wanted[i]]) {
            total += 1;
        }
    }
    var divisor = Math.min(wanted.length, 3);
    return divisor ? total / divisor : 0;
}

/**
 * The one note that clearly answers a spoken reference, or null when nothing
 * reaches the match threshold.
 */
function find(query) {
    var wanted = tokens(query);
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
    return bestScore >= MATCH_THRESHOLD ? best : null;
}

/**
 * Rank every note that shares a word with a spoken reference, best first.
 * Ties keep the newer note, which is also the order all() uses. The update tool
 * uses this to offer a choice when the reference does not clearly name one
 * note, instead of silently creating a duplicate.
 */
function ranked(query) {
    var wanted = tokens(query);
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
    if (!tokens(query).length) {
        return mostRecent();
    }
    return find(query);
}

function isGeneric(query) {
    return tokens(query).length === 0;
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
exports.MATCH_THRESHOLD = MATCH_THRESHOLD;
exports.MATCH_MARGIN = MATCH_MARGIN;
exports.load = load;
exports.add = add;
exports.all = all;
exports.get = get;
exports.setNote = setNote;
exports.applyEdit = applyEdit;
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
exports.tokens = tokens;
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
