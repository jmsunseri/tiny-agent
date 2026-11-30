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

exports.decodeEntities = decodeEntities;
exports.stripTags = stripTags;
exports.clean = clean;
