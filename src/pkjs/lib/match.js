/**
 * Token matching shared by tools that resolve a spoken reference.
 *
 * The notes matcher was the first user: it matches a spoken note reference
 * against note titles. Agenda matching needs the same work for calendar event
 * titles, including plurals, accents and wide scripts, so the tokenizer and
 * coverage scorer live here instead of importing note storage.
 *
 * A caller can add stopwords or synonyms for its own vocabulary without
 * changing the defaults. Matching stays deterministic: no model and no watch.
 */

var MATCH_THRESHOLD = 0.5;
/**
 * Two references this close can both answer a query. The caller should ask
 * rather than pick the margin's winner.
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

function isStopword(token, extra) {
    return !!(STOPWORDS[token] || (extra && extra[token]));
}

function tokens(text, options) {
    var extraStopwords = (options && options.stopwords) || null;
    var extraSynonyms = (options && options.synonyms) || null;
    var raw = String(text == null ? '' : text).toLowerCase().replace(/['\u2019]/g, '');
    var parts = raw.split(SEPARATORS);
    var out = [];
    function push(token) {
        if (!token || isStopword(token, extraStopwords)) {
            return;
        }
        out.push(SYNONYMS[token] ||
            (extraSynonyms && extraSynonyms[token]) || token);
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
                if (isStopword(chars[b], extraStopwords) ||
                    isStopword(chars[b + 1], extraStopwords)) {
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

function tokenSet(text, options) {
    var list = tokens(text, options);
    var seen = {};
    for (var i = 0; i < list.length; i++) {
        seen[list[i]] = true;
    }
    return seen;
}

/**
 * Coverage, not an average: a word the text was never going to contain does
 * not dilute the words that did match. Coverage is capped at three words so a
 * long request cannot match on one incidental word.
 */
function coverage(wanted, textOrSet, options) {
    var set = textOrSet && typeof textOrSet === 'object' ?
        textOrSet : tokenSet(textOrSet, options);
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
 * Rank items by how well their text matches a spoken query. Callers supply the
 * text for each item. Ties keep the caller's input order.
 */
function rank(query, items, textOf, options) {
    var wanted = tokens(query, options);
    if (!wanted.length) {
        return [];
    }
    var out = [];
    for (var i = 0; i < items.length; i++) {
        var score = coverage(wanted, textOf(items[i], i), options);
        if (score > 0) {
            out.push({ value: items[i], score: score });
        }
    }
    out.sort(function(a, b) {
        return b.score - a.score;
    });
    var limit = options && options.limit;
    return limit && out.length > limit ? out.slice(0, limit) : out;
}

exports.MATCH_THRESHOLD = MATCH_THRESHOLD;
exports.MATCH_MARGIN = MATCH_MARGIN;
exports.tokens = tokens;
exports.tokenSet = tokenSet;
exports.coverage = coverage;
exports.rank = rank;
