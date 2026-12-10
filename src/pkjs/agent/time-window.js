/**
 * Absolute time windows for relative words.
 *
 * "Today" is not one date; it is the user's local day as a range of absolute
 * instants. An event in the US can start on the previous local date there and
 * still fall inside the user's local day. The resolver names the window; the
 * engine computes the instants and compares event times against them.
 */

var DAY_MS = 86400000;
// Two date-specific queries are the budget for a watch turn. Each one costs a
// search and a controller pass; a later event needs a page-level schedule read,
// not another round of searches.
var MAX_QUERY_DATES = 2;
var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function localDayStart(now, offset) {
    var local = new Date(now + offset * 60000);
    return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) -
        offset * 60000;
}

function isoDate(date) {
    return date.toISOString().slice(0, 10);
}

function label(start, offset, kind) {
    var date = new Date(start + offset * 60000);
    var day = DAYS[date.getUTCDay()] + ', ' + MONTHS[date.getUTCMonth()] + ' ' +
        date.getUTCDate() + ', ' + date.getUTCFullYear();
    if (kind === 'tonight') {
        return day + ' evening';
    }
    if (kind === 'this_week') {
        return 'the week of ' + day;
    }
    if (kind === 'next') {
        return 'the next 30 days';
    }
    return day;
}

function utcDates(start, end) {
    var first = isoDate(new Date(start));
    var last = isoDate(new Date(end - 1));
    return first === last ? [first] : [first, last];
}

function localDateLabels(start, offset, count) {
    var out = [];
    var day = localDayStart(start, offset);
    for (var i = 0; i < count; i++) {
        var date = new Date(day + i * DAY_MS + offset * 60000);
        out.push(MONTHS[date.getUTCMonth()] + ' ' + date.getUTCDate() + ' ' + date.getUTCFullYear());
    }
    return out;
}

function make(kind, start, duration, offset) {
    var end = start + duration;
    var window = {
        kind: kind,
        start: start,
        end: end,
        label: label(start, offset, kind),
        utcDates: utcDates(start, end)
    };
    if (kind === 'next') {
        window.localDates = localDateLabels(start, offset, MAX_QUERY_DATES);
    }
    return window;
}

// The weekday name comes from the model as a grounded enum, so this only
// validates it. No word list of user text; the language lives in the decoder.
function weekdayIndex(name) {
    var value = String(name || '').toLowerCase().replace(/^\s+|\s+$/g, '');
    for (var i = 0; i < DAYS.length; i++) {
        if (DAYS[i].toLowerCase() === value) {
            return i;
        }
    }
    return -1;
}

// The coming occurrence of a weekday, counting today when the name matches:
// on a Thursday, "this Sunday" is the Sunday three days out, and on a Sunday
// "this Sunday" is today.
function weekdayStart(weekday, now, offset) {
    var start = localDayStart(now, offset);
    var today = new Date(start + offset * 60000).getUTCDay();
    return start + ((weekday - today + 7) % 7) * DAY_MS;
}

function build(kind, date, now, offset, weekday) {
    var text = String(kind || '').toLowerCase().replace(/^\s+|\s+$/g, '');
    if (date) {
        var parts = String(date).split('-');
        if (parts.length === 3) {
            var start = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) -
                offset * 60000;
            return make('date', start, DAY_MS, offset);
        }
    }
    var named = weekdayIndex(weekday);
    // A named weekday only names the window when the decoder did not already
    // read a day word: "tomorrow" is Monday's Friday, not "the coming Friday".
    var relativeDay = text === 'today' || text === 'day' || text === 'tomorrow' ||
        text === 'yesterday' || text === 'tonight' || text === 'evening' ||
        text === 'this_week' || text === 'this week' || text === 'week';
    if (named >= 0 && !relativeDay) {
        return make('weekday', weekdayStart(named, now, offset), DAY_MS, offset);
    }
    var dayStart = localDayStart(now, offset);
    if (text === 'today' || text === 'day') {
        return make('today', dayStart, DAY_MS, offset);
    }
    if (text === 'tomorrow') {
        return make('tomorrow', dayStart + DAY_MS, DAY_MS, offset);
    }
    if (text === 'yesterday') {
        return make('yesterday', dayStart - DAY_MS, DAY_MS, offset);
    }
    if (text === 'tonight' || text === 'evening') {
        return make('tonight', dayStart + 18 * 3600000, 12 * 3600000, offset);
    }
    if (text === 'this_week' || text === 'this week' || text === 'week') {
        var local = new Date(now + offset * 60000);
        var weekday = (local.getUTCDay() + 6) % 7;
        return make('this_week', dayStart - weekday * DAY_MS, 7 * DAY_MS, offset);
    }
    if (text === 'now') {
        return make('now', now, 3600000, offset);
    }
    if (text === 'next') {
        return make('next', now, 30 * DAY_MS, offset);
    }
    return null;
}

function contains(window, timestamp) {
    return !!window && timestamp >= window.start && timestamp < window.end;
}

function dateParts(iso) {
    var parts = String(iso).split('-');
    return {
        year: Number(parts[0]),
        month: Number(parts[1]) - 1,
        day: Number(parts[2])
    };
}

function queryDates(window) {
    if (window && window.kind === 'next' && window.localDates) {
        return window.localDates;
    }
    if (!window || !window.utcDates || !window.utcDates.length) {
        return [];
    }
    var out = [];
    for (var i = 0; i < window.utcDates.length; i++) {
        var parts = dateParts(window.utcDates[i]);
        out.push(MONTHS[parts.month] + ' ' + parts.day + ' ' + parts.year);
    }
    return out;
}

function queries(base, window) {
    if (!base) {
        return [];
    }
    if (!window) {
        return [base];
    }
    var perDate = window.kind === 'today' || window.kind === 'tomorrow' ||
        window.kind === 'yesterday' || window.kind === 'tonight' ||
        window.kind === 'date' || window.kind === 'next' ||
        window.kind === 'weekday';
    if (!perDate) {
        return [base];
    }
    var dates = queryDates(window);
    var out = [];
    for (var i = 0; i < dates.length && i < MAX_QUERY_DATES; i++) {
        var query = base;
        if (query.indexOf('{DATE}') !== -1) {
            query = query.replace('{DATE}', dates[i]);
        } else if (query.indexOf('{DATES}') !== -1) {
            query = query.replace('{DATES}', dates[i]);
        } else {
            query = query + ' ' + dates[i];
        }
        out.push(query);
    }
    return out;
}

// The window's UTC dates are the source dates that can fall inside it. A
// date-only event is inside when its date lies between the first and last of
// those, which works for a one-day window and for an open-ended "next" one.
function dateInWindow(date, window) {
    if (!date || !window || !window.utcDates || !window.utcDates.length) {
        return false;
    }
    var value = String(date);
    return value >= window.utcDates[0] &&
        value <= window.utcDates[window.utcDates.length - 1];
}

function rangeText(window) {
    if (!window) {
        return '';
    }
    return new Date(window.start).toISOString() + ' to ' + new Date(window.end).toISOString();
}

exports.build = build;
exports.contains = contains;
exports.dateInWindow = dateInWindow;
exports.rangeText = rangeText;
exports.queryDates = queryDates;
exports.queries = queries;
