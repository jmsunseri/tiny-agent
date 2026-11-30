/**
 * Absolute time windows for relative words.
 *
 * "Today" is not one date; it is the user's local day as a range of absolute
 * instants. An event in the US can start on the previous local date there and
 * still fall inside the user's local day. The resolver names the window; the
 * engine computes the instants and compares event times against them.
 */

var DAY_MS = 86400000;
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
    return day;
}

function utcDates(start, end) {
    var first = isoDate(new Date(start));
    var last = isoDate(new Date(end - 1));
    return first === last ? [first] : [first, last];
}

function make(kind, start, duration, offset) {
    var end = start + duration;
    return {
        kind: kind,
        start: start,
        end: end,
        label: label(start, offset, kind),
        utcDates: utcDates(start, end)
    };
}

function build(kind, date, now, offset) {
    var text = String(kind || '').toLowerCase().replace(/^\s+|\s+$/g, '');
    if (date) {
        var parts = String(date).split('-');
        if (parts.length === 3) {
            var start = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) -
                offset * 60000;
            return make('date', start, DAY_MS, offset);
        }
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
    return null;
}

function contains(window, timestamp) {
    return !!window && timestamp >= window.start && timestamp < window.end;
}

function rangeText(window) {
    if (!window) {
        return '';
    }
    return new Date(window.start).toISOString() + ' to ' + new Date(window.end).toISOString();
}

exports.build = build;
exports.contains = contains;
exports.localDayStart = localDayStart;
exports.rangeText = rangeText;
exports.DAY_MS = DAY_MS;
