/**
 * Deterministic timezone conversion for synthesis.
 *
 * The chat model is good at picking the time out of a snippet but unreliable
 * at doing the arithmetic. This tool converts a clock time from one timezone
 * to another using fixed offsets and the US daylight-saving rule.
 */

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function offsetLabel(minutes) {
    var sign = minutes >= 0 ? '+' : '-';
    var absolute = Math.abs(minutes);
    return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

function firstSunday(year, month) {
    var weekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return weekday === 0 ? 1 : 8 - weekday;
}

function secondSunday(year, month) {
    return firstSunday(year, month) + 7;
}

// US daylight saving: second Sunday in March through the first Sunday in
// November. Enough for the ET/CT/MT/PT abbreviations the model is likely to
// use; explicit EST/EDT/CST/CDT/etc. bypass this.
function isUsDst(date) {
    var year = date.getUTCFullYear();
    var month = date.getUTCMonth();
    var day = date.getUTCDate();
    if (month > 2 && month < 10) {
        return true;
    }
    if (month < 2 || month > 10) {
        return false;
    }
    if (month === 2) {
        return day >= secondSunday(year, month);
    }
    return day < firstSunday(year, month);
}

function parseOffset(value, date) {
    var text = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!text) {
        return null;
    }
    var fixed = {
        UTC: 0, GMT: 0, Z: 0,
        EST: -300, EDT: -240,
        CST: -360, CDT: -300,
        MST: -420, MDT: -360,
        PST: -480, PDT: -420
    };
    if (Object.prototype.hasOwnProperty.call(fixed, text)) {
        return fixed[text];
    }
    var named = { ET: -300, CT: -360, MT: -420, PT: -480 };
    if (Object.prototype.hasOwnProperty.call(named, text)) {
        return named[text] + (isUsDst(date) ? 60 : 0);
    }
    var match = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(text);
    if (match) {
        var minutes = Number(match[2]) * 60 + Number(match[3] || 0);
        return match[1] === '-' ? -minutes : minutes;
    }
    return null;
}

function parseDate(value) {
    var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) {
        return null;
    }
    return {
        year: Number(match[1]),
        month: Number(match[2]) - 1,
        day: Number(match[3])
    };
}

function parseTime(value) {
    var match = /^\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*$/i.exec(String(value || ''));
    if (!match) {
        return null;
    }
    var hours = Number(match[1]);
    var minutes = Number(match[2] || 0);
    var suffix = String(match[3] || '').toLowerCase().replace(/\./g, '');
    if (suffix === 'pm' && hours < 12) {
        hours += 12;
    } else if (suffix === 'am' && hours === 12) {
        hours = 0;
    }
    if (hours > 23 || minutes > 59) {
        return null;
    }
    return { hours: hours, minutes: minutes };
}

function localParts(utcMs, offsetMinutes) {
    var date = new Date(utcMs + offsetMinutes * 60000);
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

var TIME_ZONE = /(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))\s*(ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|PT|PST|PDT|UTC|GMT)/i;
var MONTH_NUMBERS = {
    january: 1, jan: 1, february: 2, feb: 2,
    march: 3, mar: 3, april: 4, apr: 4, may: 5,
    june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
    september: 9, sep: 9, october: 10, oct: 10,
    november: 11, nov: 11, december: 12, dec: 12
};
var MONTH_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';

function dateMatches(text) {
    var value = String(text || '');
    var out = [];
    var patterns = [
        {
            regex: /\b(20\d{2})-(\d{2})-(\d{2})\b/g,
            build: function(match) {
                return match[1] + '-' + match[2] + '-' + match[3];
            }
        },
        {
            regex: new RegExp('\\b(' + MONTH_PATTERN + ')\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?\\b', 'gi'),
            build: function(match) {
                var month = MONTH_NUMBERS[match[1].toLowerCase()];
                var year = match[3] || new Date().getFullYear();
                return year + '-' + pad(month) + '-' + pad(Number(match[2]));
            }
        },
        {
            regex: new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(' + MONTH_PATTERN + ')(?:,?\\s+(20\\d{2}))?\\b', 'gi'),
            build: function(match) {
                var month = MONTH_NUMBERS[match[2].toLowerCase()];
                var year = match[3] || new Date().getFullYear();
                return year + '-' + pad(month) + '-' + pad(Number(match[1]));
            }
        }
    ];
    for (var i = 0; i < patterns.length; i++) {
        var match;
        while ((match = patterns[i].regex.exec(value)) !== null) {
            out.push({ index: match.index, date: patterns[i].build(match) });
        }
    }
    out.sort(function(a, b) {
        return a.index - b.index;
    });
    return out;
}

function findDate(text) {
    var matches = dateMatches(text);
    return matches.length ? matches[0].date : null;
}

function findClosestDate(text, index) {
    var matches = dateMatches(text);
    if (!matches.length) {
        return null;
    }
    var best = matches[0];
    var distance = Math.abs(best.index - index);
    for (var i = 1; i < matches.length; i++) {
        var candidate = Math.abs(matches[i].index - index);
        if (candidate < distance) {
            best = matches[i];
            distance = candidate;
        }
    }
    return best.date;
}

// Find every clock time that names a timezone, then look for a date near
// each one. A schedule snippet often contains several games; the caller needs
// all of them to decide which one falls on the user's today.
function extractAll(text, fallbackText) {
    var value = String(text || '');
    var out = [];
    var seen = {};
    var pattern = new RegExp(TIME_ZONE.source, 'gi');
    var matches = [];
    var match;
    while ((match = pattern.exec(value)) !== null && matches.length < 6) {
        matches.push({
            index: match.index,
            time: match[1].replace(/^\s+|\s+$/g, ''),
            from: match[2].toUpperCase()
        });
    }
    for (var i = 0; i < matches.length; i++) {
        var entry = matches[i];
        var start = Math.max(0, entry.index - 40);
        var end = Math.min(value.length, entry.index + 70);
        if (i > 0) {
            start = Math.max(start, matches[i - 1].index + matches[i - 1].time.length);
        }
        if (i < matches.length - 1) {
            end = Math.min(end, matches[i + 1].index);
        }
        // Do not fall back to the query date: a generic schedule page lists
        // "1:00 PM ET" with no event date, and the query date is the user's
        // local date rather than the event's date.
        var date = findClosestDate(value, entry.index) || undefined;
        var context = value.substring(start, end).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
        var key = entry.time + '|' + entry.from + '|' + (date || '');
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push({ time: entry.time, from: entry.from, date: date, context: context });
    }
    return out;
}

function extractTimes(text, zone) {
    var value = String(text || '');
    var out = [];
    var seen = {};
    var pattern = /(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))/gi;
    var match;
    while ((match = pattern.exec(value)) !== null && out.length < 6) {
        var time = match[1].replace(/^\s+|\s+$/g, '');
        var date = findClosestDate(value, match.index);
        if (!date) {
            continue;
        }
        var context = value.substring(Math.max(0, match.index - 40), Math.min(value.length, match.index + 70))
            .replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
        var key = time + '|' + zone + '|' + date;
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push({ time: time, from: zone, date: date, context: context });
    }
    return out;
}

function extract(text, fallbackText) {
    return extractAll(text, fallbackText)[0] || null;
}

function convert(args) {
    args = args || {};
    var time = parseTime(args.time);
    if (!time) {
        return { ok: false, error: 'Could not read the time. Use a value like "1:00 PM".' };
    }
    var now = new Date();
    var date = parseDate(args.date);
    var reference = date ?
        new Date(Date.UTC(date.year, date.month, date.day, 12)) :
        now;
    var sourceOffset = parseOffset(args.from, reference);
    if (sourceOffset === null) {
        return { ok: false, error: 'Unknown source timezone. Use ET, CT, MT, PT, UTC or an offset like -05:00.' };
    }
    if (!date) {
        var sourceNow = localParts(now.getTime(), sourceOffset);
        date = { year: sourceNow.year, month: sourceNow.month, day: sourceNow.day };
    }
    var targetValue = args.to;
    var targetOffset = targetValue && !/your time|local/i.test(String(targetValue)) ?
        parseOffset(targetValue, reference) : -now.getTimezoneOffset();
    if (targetOffset === null) {
        return { ok: false, error: 'Unknown target timezone. Use ET, CT, MT, PT, UTC or an offset like +08:00.' };
    }
    var utcMs = Date.UTC(date.year, date.month, date.day, time.hours, time.minutes) -
        sourceOffset * 60000;
    var target = localParts(utcMs, targetOffset);
    var text = DAYS[target.weekday] + ', ' + MONTHS[target.month] + ' ' + target.day +
        ' at ' + clockLabel(target.hours, target.minutes) + ' (' + offsetLabel(targetOffset) + ')';
    var targetNow = localParts(now.getTime(), targetOffset);
    var difference = Math.round((Date.UTC(target.year, target.month, target.day) -
        Date.UTC(targetNow.year, targetNow.month, targetNow.day)) / 86400000);
    var relative = difference === 0 ? 'today' :
        difference === 1 ? 'tomorrow' :
        difference === -1 ? 'yesterday' :
        difference > 1 ? 'in ' + difference + ' days' :
        Math.abs(difference) + ' days ago';
    return {
        ok: true,
        time: pad(target.hours) + ':' + pad(target.minutes),
        date: target.year + '-' + pad(target.month + 1) + '-' + pad(target.day),
        offset: offsetLabel(targetOffset),
        relative: relative,
        isToday: difference === 0,
        text: text
    };
}

exports.convert = convert;
exports.extract = extract;
exports.extractAll = extractAll;
exports.extractTimes = extractTimes;
exports.findDate = findDate;
exports.findClosestDate = findClosestDate;
exports.tool = {
    type: 'function',
    function: {
        name: 'convert_time',
        description: 'Convert a clock time from one timezone to another. Use this instead of doing timezone math yourself.',
        parameters: {
            type: 'object',
            properties: {
                time: {
                    type: 'string',
                    description: 'Clock time, for example "1:00 PM".'
                },
                from: {
                    type: 'string',
                    description: 'Source timezone: ET, CT, MT, PT, UTC, or an offset like -05:00.'
                },
                to: {
                    type: 'string',
                    description: 'Target timezone: ET, CT, MT, PT, UTC, or an offset like +08:00.'
                },
                date: {
                    type: 'string',
                    description: 'Source date in YYYY-MM-DD, when known.'
                }
            },
            required: ['time', 'from', 'to']
        }
    }
};
