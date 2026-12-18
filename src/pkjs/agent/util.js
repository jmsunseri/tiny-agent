/**
 * Small shared helpers that were previously copied module to module:
 * zero padding and clock/offset formatting, whitespace tidying, guarded
 * localStorage access, halving saves on quota failure, and the location
 * line several model prompts share. Everything here is deterministic and
 * language-neutral (numbers, offsets, storage) except locationLine,
 * whose wording is the prompt text its callers already sent.
 */

var location = require('../location');
var timeWindow = require('./time-window');

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function offsetLabel(minutes) {
    var sign = minutes >= 0 ? '+' : '-';
    var absolute = Math.abs(minutes);
    return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

function clockLabel(hours, minutes) {
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (!hour) {
        hour = 12;
    }
    return hour + ':' + pad(minutes) + ' ' + suffix;
}

// Set a date's minute (and zero seconds/ms) from the separately extracted
// minute. The datetime's own minute is a guess that can echo the hour or the
// current minute, so clock-time tools must not trust it: a missing minute
// means the user named only an hour.
function applyMinute(date, value) {
    var minute = Number(value);
    if (!isFinite(minute)) {
        minute = 0;
    }
    date.setMinutes(Math.max(0, Math.min(59, Math.round(minute))), 0, 0);
    return date;
}

var SINGLE_DAY_KINDS = {
    today: true, tomorrow: true, tonight: true, weekday: true, date: true
};

// A YYYY-MM-DD string that names a real day, normalised, or null.
function explicitDate(value) {
    var parts = String(value || '').split('-');
    if (parts.length !== 3) {
        return null;
    }
    var year = Number(parts[0]);
    var month = Number(parts[1]);
    var day = Number(parts[2]);
    if (!isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
    }
    var check = new Date(year, month - 1, day);
    if (check.getFullYear() !== year || check.getMonth() !== month - 1 ||
        check.getDate() !== day) {
        return null;
    }
    return year + '-' + pad(month) + '-' + pad(day);
}

// The single local day a clock time belongs to, from the already resolved
// window when there is one, else from the structured day fields. The
// datetime's own date is a guess for relative days ("tomorrow" guessed a
// date nine days back), so these fields are authoritative.
function clockWindow(args, now, resolvedWindow) {
    if (resolvedWindow && SINGLE_DAY_KINDS[resolvedWindow.kind] &&
        isFinite(resolvedWindow.start)) {
        return resolvedWindow;
    }
    if (!args) {
        return null;
    }
    var offset = -now.getTimezoneOffset();
    var date = explicitDate(args.date);
    if (date) {
        var byDate = timeWindow.build('date', date, now.getTime(), offset, null);
        return byDate && isFinite(byDate.start) ? byDate : null;
    }
    var kind = tidy(String(args.window || '')).toLowerCase();
    var weekday = args.weekday ? tidy(String(args.weekday)).toLowerCase() : '';
    // A named weekday names the day even when the window came back as
    // this_week, next, today, or none.
    if (weekday && (kind === 'this_week' || kind === 'next' || kind === 'none' ||
        kind === 'today' || kind === '')) {
        kind = 'none';
    }
    var window = timeWindow.build(kind, null, now.getTime(), offset, weekday || null);
    return window && SINGLE_DAY_KINDS[window.kind] && isFinite(window.start) ? window : null;
}

function applyClockDate(date, args, now, resolvedWindow) {
    var window = clockWindow(args, now || new Date(), resolvedWindow);
    if (!window) {
        return date;
    }
    var start = new Date(window.start);
    date.setFullYear(start.getFullYear(), start.getMonth(), start.getDate());
    return date;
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

// Trim only (the notes modules' `tidy`/`trim`).
function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

// Collapse whitespace runs and trim (resolver/fact-check `normalized`).
function normalized(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

function storage() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch (e) {
        return null;
    }
}

// Write JSON, and on quota failure keep the newest half of the named
// array field and retry once (history turns, notes). A second failure
// gives up quietly: the caller treats persistence as an optimisation,
// never as a reason to break the turn.
function saveHalving(store, key, data, field) {
    try {
        store.setItem(key, JSON.stringify(data));
    } catch (e) {
        data[field] = data[field].slice(Math.floor(data[field].length / 2));
        try {
            store.setItem(key, JSON.stringify(data));
        } catch (e2) {
        }
    }
}

// Resolve the position for a tool run. A turn snapshots a ready position
// (ctx.position) or joins the GPS fix the engine started at turn start
// (ctx.whenPosition), so a tool never starts a second fix mid-turn and a
// turn that needs no position never waits for one. Outside a turn (direct
// tool calls, tests) there is no snapshot and a fresh request is made.
function withPosition(ctx, callback) {
    if (ctx && ctx.position && typeof ctx.position.lat === 'number' &&
        typeof ctx.position.lon === 'number') {
        callback(null, ctx.position);
        return;
    }
    if (ctx && ctx.locationError) {
        callback(ctx.locationError);
        return;
    }
    if (ctx && typeof ctx.whenPosition === 'function') {
        ctx.whenPosition(callback);
        return;
    }
    location.request(callback);
}

function locationLine() {
    if (location.isReady()) {
        var pos = location.getPos();
        if (pos && typeof pos.lat === 'number' && typeof pos.lon === 'number') {
            return 'User location (latitude, longitude): ' + pos.lat.toFixed(4) + ', ' + pos.lon.toFixed(4) + '.';
        }
    }
    return 'User location: unavailable.';
}

function ellipsize(cleaned, limit) {
    if (cleaned.length > limit) {
        return cleaned.substring(0, limit - 3) + '...';
    }
    return cleaned;
}

exports.pad = pad;
exports.offsetLabel = offsetLabel;
exports.clockLabel = clockLabel;
exports.applyMinute = applyMinute;
exports.applyClockDate = applyClockDate;
exports.localParts = localParts;
exports.tidy = tidy;
exports.normalized = normalized;
exports.storage = storage;
exports.saveHalving = saveHalving;
exports.withPosition = withPosition;
exports.locationLine = locationLine;
exports.ellipsize = ellipsize;
