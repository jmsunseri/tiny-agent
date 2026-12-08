/**
 * Shared text sanitizing for snippets and replies.
 *
 * Search snippets routinely contain HTML entities such as &amp; and &#x27;.
 * Decode the common named entities and any numeric entity with string
 * operations, strip tags, and collapse whitespace before text reaches the
 * watch.
 */

var NAMED = [
    ['&amp;', '&'],
    ['&lt;', '<'],
    ['&gt;', '>'],
    ['&quot;', '"'],
    ['&#39;', "'"],
    ['&#x27;', "'"],
    ['&apos;', "'"],
    ['&nbsp;', ' '],
    ['&hellip;', '…'],
    ['&mdash;', '—'],
    ['&ndash;', '–'],
    ['&rsquo;', '’'],
    ['&lsquo;', '‘'],
    ['&ldquo;', '“'],
    ['&rdquo;', '”']
];

function decodeNamed(value) {
    var out = String(value || '');
    for (var i = 0; i < NAMED.length; i++) {
        out = out.split(NAMED[i][0]).join(NAMED[i][1]);
    }
    return out;
}

function decodeNumeric(value) {
    var out = String(value || '');
    var index = out.indexOf('&#');
    while (index !== -1) {
        var end = out.indexOf(';', index);
        if (end === -1) {
            break;
        }
        var code = out.slice(index + 2, end);
        var number = code.charAt(0).toLowerCase() === 'x' ?
            parseInt(code.slice(1), 16) : parseInt(code, 10);
        if (!isNaN(number)) {
            out = out.slice(0, index) + String.fromCharCode(number) + out.slice(end + 1);
        }
        index = out.indexOf('&#', index + 1);
    }
    return out;
}

function decodeEntities(value) {
    return decodeNumeric(decodeNamed(value));
}

function stripTags(value) {
    return String(value || '').replace(/<[^>]*>/g, ' ');
}

function clean(value) {
    return decodeEntities(stripTags(value))
        .replace(/\s+/g, ' ')
        .replace(/^\s+|\s+$/g, '');
}

// Tools format place names themselves so a "here" request reads naturally
// without every formatter knowing how the location tool stores its label.
function placeLabel(location) {
    if (!location || String(location).toLowerCase() === 'here') {
        return 'your location';
    }
    return location;
}

// Remove a timezone label and a trailing parenthetical from an extracted
// clock time ("9:00 PM CST (Pacific Time)" -> "9:00 PM").
function cleanTime(value, zone) {
    var out = String(value || '').trim();
    var label = String(zone || '').trim();
    if (label) {
        var index = out.toLowerCase().indexOf(label.toLowerCase());
        if (index !== -1) {
            out = (out.slice(0, index) + out.slice(index + label.length)).trim();
        }
    }
    var open = out.indexOf('(');
    if (open !== -1) {
        var close = out.indexOf(')', open);
        if (close !== -1) {
            out = (out.slice(0, open) + out.slice(close + 1)).trim();
        }
    }
    return out;
}

// A value is a worded reference, not only a number or punctuation, when it
// contains a Latin letter or any non-ASCII code unit. Treating non-ASCII as a
// letter keeps CJK, Cyrillic, accented Latin and other scripts on the same
// path; this is a text check, not an English word list.
function hasLetter(value) {
    var text = String(value || '');
    for (var i = 0; i < text.length; i++) {
        var code = text.charCodeAt(i);
        if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127) {
            return true;
        }
    }
    return false;
}

// Drop the local-offset parenthetical from a converted time so a reply does
// not read the offset aloud.
function withoutOffset(value) {
    var out = String(value || '');
    var start = out.indexOf(' (');
    if (start === -1) {
        return out;
    }
    var end = out.indexOf(')', start);
    if (end === -1) {
        return out;
    }
    return out.slice(0, start) + out.slice(end + 1);
}

exports.decodeEntities = decodeEntities;
exports.stripTags = stripTags;
exports.clean = clean;
exports.placeLabel = placeLabel;
exports.cleanTime = cleanTime;
exports.hasLetter = hasLetter;
exports.withoutOffset = withoutOffset;
