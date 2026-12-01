/**
 * Deterministic note item edits.
 *
 * Common instructions ("add carrots", "remove celery", "add carrots and
 * remove celery") must not go through a rewrite model: appending and removing
 * one item is exact, and it is the case that used to create a duplicate note.
 * Complex instructions (reorder, change the quantity, rewrite prose) return
 * null so the caller can use the model instead.
 */

var notes = require('./notes');

var FALLBACK = /(?:\b(?:first|second|third|fourth|fifth|last)\b|reorder|\bmove\b|\binstead\b|\bactually\b|make it|\brename\b|change the|\b(?:remove|delete|clear) all\b|correct|fix\b)/i;
var NOISE = /^(?:keep|leave)\s+(?:everything|the rest|all|it)/i;

function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

function cleanItem(text) {
    var item = tidy(text)
        .replace(/^(?:the|a|an|some)\s+/i, '')
        .replace(/\s+(?:please|too|as well)$/i, '')
        // "add carrots to my grocery list" -> "carrots"
        .replace(/\s+(?:on|to|in|from)\s+(?:my|our|the)\s+.*$/i, '')
        // "take the eggs off the list" -> "eggs"
        .replace(/\s+(?:off|out of)\s+(?:the|my|our)\s+list$/i, '')
        .replace(/\s+(?:off)$/i, '');
    return tidy(item).replace(/[.,;:!?]+$/g, '');
}

function splitItems(text) {
    var value = tidy(text)
        .replace(/^(?:the|my|our)\s+list\s+with\s+/i, '')
        .replace(/^(?:the|my|our)\s+(?:grocery|shopping)\s+list\s+with\s+/i, '')
        .replace(/^(?:with|everything\s+else\s+with)\s+/i, '');
    var parts = value.split(/,|;|\s+and\s+|\s*&\s*/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
        var item = cleanItem(parts[i]);
        if (!item || /^and$/i.test(item)) {
            continue;
        }
        var duplicate = false;
        for (var j = 0; j < out.length; j++) {
            if (notes.normalizeItems([out[j], item]).length === 1) {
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

function actionOf(segment) {
    var text = tidy(segment);
    var lower = text.toLowerCase();
    var patterns = [
        {
            kind: 'remove',
            re: /^(?:remove|delete|drop|forget|stop(?:\s+buying)?|don'?t\s+(?:get|buy|need)|do\s+not\s+(?:get|buy|need)|no\s+longer\s+(?:need|want))\s+(.+)$/i
        },
        {
            kind: 'replace',
            re: /^(?:replace|reset|start\s+over\s+with|clear|wipe|empty|new\s+list\s+with)\b(.*)$/i
        },
        {
            kind: 'add',
            re: /^(?:add|also|plus|include|get|buy|need|put|remember)\s+(.+)$/i
        }
    ];
    for (var i = 0; i < patterns.length; i++) {
        var match = text.match(patterns[i].re);
        if (match) {
            var rest = tidy(match[1] || '');
            // "also get garlic bread", "remember to buy milk": strip a nested
            // verb so only the item remains.
            rest = rest.replace(/^(?:to\s+)?(?:get|buy|add|need|put)\s+/i, '');
            // "clear the list" and "empty my note" have no replacement items.
            if (patterns[i].kind === 'replace' && /^(?:clear|wipe|empty)\b/i.test(text) &&
                /^(?:(?:the|my|our)\s+)?(?:list|note|notes)?$/i.test(rest)) {
                rest = '';
            }
            return { kind: patterns[i].kind, rest: rest, raw: lower };
        }
    }
    return null;
}

function parseInstruction(change) {
    var text = tidy(change);
    if (!text || FALLBACK.test(text)) {
        return { direct: false, add: [], remove: [], replace: false, items: [] };
    }
    var segments = text.split(/\s+and\s+|\s+then\s+|;\s*/);
    var add = [];
    var remove = [];
    var replace = false;
    var current = null;
    var seen = false;
    for (var i = 0; i < segments.length; i++) {
        var segment = tidy(segments[i]);
        if (!segment || NOISE.test(segment)) {
            continue;
        }
        var action = actionOf(segment);
        if (action) {
            current = action.kind;
            seen = true;
            if (current === 'replace') {
                replace = true;
                var items = splitItems(action.rest);
                if (items.length) {
                    add = items;
                }
                continue;
            }
        }
        var body = action ? action.rest : segment;
        var list = splitItems(body);
        if (!list.length) {
            continue;
        }
        if (current === 'remove') {
            remove = remove.concat(list);
        } else if (current === 'add' || current === 'replace') {
            add = add.concat(list);
        } else {
            return { direct: false, add: [], remove: [], replace: false, items: [] };
        }
    }
    if (!seen || (!add.length && !remove.length && !replace)) {
        return { direct: false, add: [], remove: [], replace: false, items: [] };
    }
    return {
        direct: true,
        add: notes.normalizeItems(add),
        remove: notes.normalizeItems(remove),
        replace: replace,
        items: replace ? notes.normalizeItems(add) : []
    };
}

function matchesItem(item, target) {
    var key = item.toLowerCase();
    var wanted = target.toLowerCase();
    if (!wanted) {
        return false;
    }
    return key === wanted || key.indexOf(wanted) !== -1;
}

function isSameItem(a, b) {
    return notes.normalizeItems([a, b]).length === 1;
}

/**
 * Apply a simple add/remove/replace instruction to a note.
 * Returns a new structured value, or null when the instruction needs the
 * model (reorder, prose edit, a removal that is not a list item, and so on).
 */
function applyChange(note, change) {
    var value = notes.normalizeValue(note);
    var parsed = parseInstruction(change);
    if (!parsed.direct) {
        return null;
    }
    var items = value.items.slice();
    if (parsed.replace) {
        items = parsed.items.slice();
    } else {
        for (var r = 0; r < parsed.remove.length; r++) {
            var before = items.length;
            var target = parsed.remove[r];
            var exact = false;
            for (var e = 0; e < items.length; e++) {
                if (isSameItem(items[e], target)) {
                    exact = true;
                    break;
                }
            }
            var kept = [];
            for (var i = 0; i < items.length; i++) {
                var drop = exact ? isSameItem(items[i], target) : matchesItem(items[i], target);
                if (!drop) {
                    kept.push(items[i]);
                }
            }
            items = kept;
            if (items.length === before) {
                // Not a list item. A prose match needs a careful edit, not a
                // blunt delete, so let the model decide.
                if (value.content && value.content.toLowerCase().indexOf(target.toLowerCase()) !== -1) {
                    return null;
                }
            }
        }
        items = notes.normalizeItems(items.concat(parsed.add));
    }
    return {
        title: value.title,
        content: value.content,
        items: notes.normalizeItems(items)
    };
}

exports.parseInstruction = parseInstruction;
exports.applyChange = applyChange;
exports.splitItems = splitItems;
exports.cleanItem = cleanItem;
exports.matchesItem = matchesItem;
