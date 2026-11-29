/**
 * Absolute event-time extraction and local-day comparison.
 *
 * Search snippets occasionally contain an unambiguous instant: ISO 8601
 * (2026-11-29T23:00:00Z) or a clock time with UTC/GMT/an explicit offset.
 * Those can be normalized deterministically. Relative words such as "today"
 * are deliberately not interpreted here.
 */

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var MONTH_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function offsetLabel(minutes) {
    var sign = minutes >= 0 ? '+' : '-';
    var absolute = Math.abs(minutes);
    return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

function localParts(timestamp, offsetMinutes) {
    var date = new Date(timestamp + offsetMinutes * 60000);
    return {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth(),
        day: date.getUTCDate(),
        hours: date.getUTCHours(),
        minutes: date.getUTCMinutes(),
        weekday: date.getUTCDay()
    };
}

function clockLabel(hours, minutes) {
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (!hour) {
        hour = 12;
    }
    return hour + ':' + pad(minutes) + ' ' + suffix;
}

function formatLocal(timestamp, offsetMinutes, includeOffset) {
    var local = localParts(timestamp, offsetMinutes);
    return DAYS[local.weekday] + ', ' + MONTHS[local.month] + ' ' + local.day +
        ' at ' + clockLabel(local.hours, local.minutes) +
        (includeOffset === false ? '' : ' (' + offsetLabel(offsetMinutes) + ')');
}

function formatTime(timestamp, offsetMinutes) {
    var local = localParts(timestamp, offsetMinutes);
    return clockLabel(local.hours, local.minutes);
}

// Last-resort output guard: never show a raw ISO timestamp on the watch.
function localizeIso(text, offsetMinutes) {
    return String(text || '').replace(
        /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g,
        function(match) {
            var timestamp = Date.parse(match);
            return isNaN(timestamp) ? match : formatLocal(timestamp, offsetMinutes, false);
        }
    );
}

// Rewrite the UTC/GMT forms too, so a model answer or a fallback template
// cannot leak "Nov 29, 2026, 11:00 PM UTC" to the watch.
function localize(text, offsetMinutes) {
    var value = localizeIso(text, offsetMinutes);
    var monthDay = new RegExp(
        '\\b(?:' + MONTH_PATTERN + ')\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?' +
        '(?:,?\\s+\\d{4})?,?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*' +
        '(?:AM|PM)?\\s*(?:UTC|GMT)\\b',
        'gi'
    );
    value = value.replace(monthDay, function(match) {
        var timestamp = Date.parse(match);
        return isNaN(timestamp) ? match : formatLocal(timestamp, offsetMinutes, false);
    });
    var numeric = /\b\d{1,2}\/\d{1,2}\/\d{4},?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\s*(?:UTC|GMT)\b/gi;
    return value.replace(numeric, function(match) {
        var timestamp = Date.parse(match);
        return isNaN(timestamp) ? match : formatLocal(timestamp, offsetMinutes, false);
    });
}

function isSameLocalDay(timestamp, now, offsetMinutes) {
    var a = localParts(timestamp, offsetMinutes);
    var b = localParts(now, offsetMinutes);
    return a.year === b.year && a.month === b.month && a.day === b.day;
}

function add(out, seen, timestamp, source) {
    if (isNaN(timestamp)) {
        return;
    }
    var key = String(timestamp);
    if (seen[key]) {
        return;
    }
    seen[key] = true;
    out.push({ timestamp: timestamp, source: source });
}

function findAbsoluteTimes(text) {
    var value = String(text || '');
    var out = [];
    var seen = {};

    var iso = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g;
    var match;
    while ((match = iso.exec(value)) !== null && out.length < 6) {
        add(out, seen, Date.parse(match[0]), match[0]);
    }

    var zoned = /\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\s*(?:UTC|GMT|[+-]\d{2}:?\d{2})\b/gi;
    while ((match = zoned.exec(value)) !== null && out.length < 6) {
        var prefix = value.substring(Math.max(0, match.index - 60), match.index);
        var words = prefix.split(/\s+/);
        for (var i = 0; i < words.length; i++) {
            var candidate = words.slice(i).join(' ').replace(/^\s+|\s+$/g, '') + ' ' + match[0];
            var timestamp = Date.parse(candidate);
            if (!isNaN(timestamp)) {
                add(out, seen, timestamp, candidate);
                break;
            }
        }
    }

    return out;
}

exports.findAbsoluteTimes = findAbsoluteTimes;
exports.formatLocal = formatLocal;
exports.formatTime = formatTime;
exports.isSameLocalDay = isSameLocalDay;
exports.localizeIso = localizeIso;
exports.localize = localize;
exports.offsetLabel = offsetLabel;
