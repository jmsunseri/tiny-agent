/**
 * Reminders. These are timeline pins managed by the phone.
 */

var lib = require('../../lib/reminders');
var indexFeed = require('../../lib/index-feed');
var calendar = require('../../lib/calendar');
var log = require('../log');
var timeTool = require('./time');
var replies = require('../replies');

function formatWhen(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) {
        return String(value);
    }
    return timeTool.formatDate(date) + ' at ' + timeTool.formatTime(date);
}

var NUMBER_WORDS = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
    nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
    thirty: 30, forty: 40, fortyfive: 45, fifty: 50, sixty: 60, ninety: 90
};

function secondsFromPrompt(prompt) {
    var text = String(prompt || '');
    var match = text.match(/\b(?:in|after|for)\s+(\d+|[a-z-]+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i);
    if (!match)
        match = text.match(/\b(\d+|[a-z-]+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\s+from\s+now\b/i);
    if (!match)
        return 0;
    var raw = match[1].toLowerCase().replace(/-/g, '');
    var count = /^\d+$/.test(raw) ? parseInt(raw, 10) : (NUMBER_WORDS[raw] || 0);
    if (!count)
        return 0;
    var unit = match[2].toLowerCase();
    if (unit.indexOf('sec') === 0)
        return count;
    if (unit.indexOf('min') === 0)
        return count * 60;
    if (unit.indexOf('hour') === 0 || unit.indexOf('hr') === 0)
        return count * 3600;
    if (unit.indexOf('day') === 0)
        return count * 86400;
    return 0;
}

function setReminder(args, ctx, callback) {
    if (!args.what) {
        callback({ ok: false, error: 'What should I remind you about?' });
        return;
    }
    var seconds = Number(args.in_seconds);
    if (!isFinite(seconds) || seconds <= 0)
        seconds = secondsFromPrompt(ctx.prompt);
    var when;
    if (seconds > 0) {
        when = new Date(Date.now() + (seconds * 1000)).toISOString();
    }
    else if (args.when) {
        var date = new Date(args.when);
        if (isNaN(date.getTime())) {
            callback({ ok: false, error: 'I couldn\'t understand that time.' });
            return;
        }
        if (date.getTime() <= (new Date()).getTime())
            date = new Date(date.getTime() + 24 * 60 * 60 * 1000);
        when = date.toISOString();
    }
    else {
        callback({ ok: false, error: 'When should I remind you?' });
        return;
    }
    try {
        lib.add(args.what, when);
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t add that reminder: ' + error.message });
        return;
    }
    // Best-effort mirror to the Pebble app's selected reminder destination. The
    // timeline pin above stays the local source of truth and the reliable alert.
    indexFeed.sendReminder({ what: args.what, time: when });
    var text = 'Reminder set: ' + args.what + ' on ' + formatWhen(when) + '.';
    if ((new Date(when)).getTime() < (new Date()).getTime() + 3600000) {
        text += ' Timeline reminders close to now can arrive late.';
    }
    callback({ ok: true, text: text, data: { what: args.what, when: when } });
}

var AGENDA_LIMIT = 4;
// The built-in Calendar plugin serves a short window (about eight days). A
// request beyond it is left to the reminder half and the web tools.
var CALENDAR_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;
var SINGLE_DAY = { today: true, tomorrow: true, tonight: true, date: true, now: true };

// The `type` field is optional. The fast path derives it from the resolved
// prompt so an agenda query never spends a Clairic pass on a word the user
// already said; the chat model can still set it explicitly when it calls the
// tool.
function mentionsCalendar(prompt) {
    return /\b(?:calendar|calendars|events?|meetings?|appointments?|schedule)\b/
        .test(String(prompt || '').toLowerCase());
}

// Only an explicit reminder request narrows the agenda. Naming the calendar
// or events still returns both sources: a reminder is often the thing the user
// needs to see next to the event.
function detectType(prompt) {
    var text = String(prompt || '').toLowerCase();
    if (/\breminders?\b/.test(text) && !mentionsCalendar(prompt)) {
        return 'reminders';
    }
    return 'all';
}

function agendaType(args, ctx) {
    var value = String((args && args.type) || '').replace(/^\s+|\s+$/g, '').toLowerCase();
    if (value === 'reminder' || value === 'reminders') {
        return 'reminders';
    }
    // "calendar" is accepted for compatibility but no longer filters the
    // list; calendar questions include reminders too.
    if (value === 'all' || value === 'calendar' || value === 'event' || value === 'events') {
        return 'all';
    }
    return detectType(ctx && ctx.prompt);
}

function reminderItems() {
    var reminders = lib.all();
    var items = [];
    for (var i = 0; i < reminders.length; i++) {
        var start = Date.parse(reminders[i].time);
        if (!isFinite(start)) {
            continue;
        }
        items.push({
            kind: 'reminder',
            start: start,
            end: start,
            title: reminders[i].what || 'Reminder',
            location: '',
            allDay: false
        });
    }
    return items;
}

function calendarItems(result) {
    var events = result && result.events ? result.events : [];
    var items = [];
    for (var i = 0; i < events.length; i++) {
        items.push({
            kind: 'calendar',
            start: events[i].start,
            end: events[i].end,
            title: events[i].title || 'Untitled event',
            location: events[i].location || '',
            allDay: !!events[i].allDay
        });
    }
    return items;
}

function inWindow(item, window) {
    if (!window) {
        return true;
    }
    if (!isFinite(item.start) || item.start >= window.end) {
        return false;
    }
    if (item.kind === 'reminder') {
        return item.start >= window.start;
    }
    return item.start >= window.start || item.end > window.start;
}

function select(items, window) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
        if (inWindow(items[i], window)) {
            out.push(items[i]);
        }
    }
    out.sort(function(a, b) {
        return a.start - b.start;
    });
    return out.slice(0, window && window.kind === 'next' ? 1 : AGENDA_LIMIT);
}

function withinCalendarHorizon(window) {
    if (!window) {
        return true;
    }
    var now = Date.now();
    if (window.end <= now) {
        return false;
    }
    return window.start <= now + CALENDAR_HORIZON_MS;
}

function hasKind(items, kind) {
    for (var i = 0; i < items.length; i++) {
        if (items[i].kind === kind) {
            return true;
        }
    }
    return false;
}

function nounFor(items) {
    var calendarCount = 0;
    for (var i = 0; i < items.length; i++) {
        if (items[i].kind === 'calendar') {
            calendarCount++;
        }
    }
    if (!calendarCount) {
        return items.length === 1 ? 'reminder' : 'reminders';
    }
    return items.length === 1 ? 'event' : 'events';
}

function windowWord(window) {
    if (!window) {
        return '';
    }
    if (window.kind === 'this_week') {
        return 'this week';
    }
    if (window.kind === 'next') {
        return 'coming up';
    }
    if (window.kind === 'date') {
        return 'on ' + window.label;
    }
    return window.kind;
}

var STREET_SUFFIX = /\b(?:street|st|road|rd|avenue|ave|av|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|way|highway|hwy|parkway|pkwy|square|sq|terrace|ter|circle|cir|trail|trl|route|rte|plaza|pza|alley|aly|crescent|cres|cove|cv|bend|loop|pass|path|pike|row|walk)\b\.?$/i;
var STREET_NUMBER = /^\d+\s/;
var PLUS_CODE = /^[23456789CFGHJMPQRVWX]{4,}\+[23456789CFGHJMPQRVWX]{2,}$/i;
var COORDINATES = /^\s*-?\d{1,3}(?:\.\d+)?\s*[,;]\s*-?\d{1,3}(?:\.\d+)?\s*$/;
var POSTAL_ONLY = /^\d{5}(?:-\d{4})?$/;

/**
 * A calendar location can be a venue name, a full address, or a venue plus an
 * address. Show the venue as "@ Name"; hide a bare address. A leading house
 * number, a trailing street suffix with no venue before it, a plus code,
 * coordinates, or a postal-only value is treated as an address.
 */
function venueName(location) {
    var text = String(location || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!text || COORDINATES.test(text) || /^https?:\/\//i.test(text)) {
        return '';
    }
    var first = text.split(',')[0].replace(/^\s+|\s+$/g, '');
    if (!first || STREET_NUMBER.test(first) || PLUS_CODE.test(first) ||
        POSTAL_ONLY.test(first) || /^\d+$/.test(first)) {
        return '';
    }
    if (STREET_SUFFIX.test(first)) {
        // "McDonald's 123 Main St" -> "McDonald's"; "Main St" stays hidden.
        var beforeNumber = first.replace(/\s+\d+.*$/, '').replace(/^\s+|\s+$/g, '');
        if (beforeNumber && beforeNumber !== first && !STREET_NUMBER.test(beforeNumber)) {
            return beforeNumber;
        }
        return '';
    }
    if (/^[A-Z]{2}\s+\d{5}(?:-\d{4})?$/i.test(first)) {
        return '';
    }
    return first;
}

function itemLabel(item, window, mixed) {
    var prefix = item.kind === 'reminder' && mixed ? 'Reminder: ' : '';
    var date = new Date(item.start);
    var text;
    if (item.allDay) {
        if (SINGLE_DAY[window && window.kind]) {
            text = prefix + item.title + ' all day';
        } else {
            text = timeTool.formatDate(date) + ' all day: ' + prefix + item.title;
        }
    } else if (SINGLE_DAY[window && window.kind]) {
        text = timeTool.formatTime(date) + ' ' + prefix + item.title;
    } else {
        text = timeTool.formatDate(date) + ' at ' + timeTool.formatTime(date) +
            ' ' + prefix + item.title;
    }
    var venue = venueName(item.location);
    if (venue) {
        text += ' @ ' + venue;
    }
    return text;
}

function singleItemText(item, window) {
    var date = new Date(item.start);
    var singleDay = SINGLE_DAY[window && window.kind];
    var text;
    if (item.allDay) {
        text = singleDay ? item.title + ' all day' :
            item.title + ' all day on ' + timeTool.formatDate(date);
    } else if (singleDay) {
        text = item.title + ' at ' + timeTool.formatTime(date);
    } else {
        text = item.title + ' on ' + timeTool.formatDate(date) + ' at ' +
            timeTool.formatTime(date);
    }
    var venue = venueName(item.location);
    if (venue) {
        text += ' @ ' + venue;
    }
    return text;
}

function agendaText(items, window) {
    var mixed = hasKind(items, 'reminder') && hasKind(items, 'calendar');
    if (items.length === 1) {
        var item = items[0];
        var prefix = item.kind === 'calendar' && (!window || window.kind === 'next') ?
            'Next: ' : '';
        return prefix + singleItemText(item, window) + '.';
    }
    var labels = [];
    for (var i = 0; i < items.length; i++) {
        labels.push(itemLabel(items[i], window, mixed));
    }
    var word = windowWord(window);
    return labels.length + ' ' + nounFor(items) + (word ? ' ' + word : '') +
        ': ' + labels.join(' • ') + '.';
}

/**
 * One query for both personal sources. Reminders are local and always read;
 * the calendar source is optional and read only when the request covers its
 * horizon. A calendar failure never hides reminders, and a reminder-only
 * request never waits on the calendar.
 */
function getAgenda(args, ctx, callback) {
    var type = agendaType(args, ctx);
    var window = (ctx && ctx.timeWindow) || null;
    var reminders = reminderItems();
    var calendarAvailable = calendar.available();
    var wantCalendar = type !== 'reminders' && calendarAvailable &&
        withinCalendarHorizon(window);

    function finish(calendarResult) {
        var items = reminders.slice();
        if (calendarResult && calendarResult.ok) {
            items = items.concat(calendarItems(calendarResult));
        }
        var selected = select(items, window);
        if (!selected.length) {
            if (type === 'reminders') {
                callback({ ok: true, text: replies.noReminders(), data: { items: [], type: type } });
                return;
            }
            if (calendarResult && !calendarResult.ok && !reminders.length) {
                callback(calendarResult);
                return;
            }
            if (!calendarAvailable && !reminders.length && mentionsCalendar(ctx && ctx.prompt)) {
                callback(calendar.failure({ code: 'unavailable' }));
                return;
            }
            if (!calendarAvailable) {
                callback({ ok: true, text: replies.noReminders(), data: { items: [], type: type } });
                return;
            }
            callback({ ok: true, text: replies.noEvents(), data: { items: [], type: type } });
            return;
        }
        callback({
            ok: true,
            text: agendaText(selected, window),
            data: { items: selected, type: type }
        });
    }

    if (!wantCalendar) {
        finish(null);
        return;
    }
    calendar.read(function(result) {
        if (!result.ok) {
            log.warn('agenda.calendar.failed', { code: result.code });
        }
        finish(result);
    });
}

function deleteReminder(args, ctx, callback) {
    var reminders = lib.all();
    var wanted = String(args.what || '').toLowerCase();
    var match = null;
    if (wanted) {
        for (var i = 0; i < reminders.length; i++) {
            var text = String(reminders[i].what || '').toLowerCase();
            if (text.indexOf(wanted) !== -1 || wanted.indexOf(text) !== -1) {
                match = reminders[i];
                break;
            }
        }
    } else {
        match = lib.last();
    }
    if (!match) {
        callback({ ok: false, error: 'I couldn\'t find that reminder.' });
        return;
    }
    try {
        if (!lib.remove(match.id)) {
            callback({ ok: false, error: 'I couldn\'t find that reminder.' });
            return;
        }
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t remove that reminder: ' + error.message });
        return;
    }
    callback({ ok: true, text: replies.deleted(), data: { deleted: match } });
}

exports.setReminder = {
    name: 'set_reminder',
    description: 'Set a reminder for a future time.',
    criteria: 'Remind the user to do something at a future time, or add a reminder to the timeline.',
    fields: {
        what: {
            type: 'text',
            question: 'What should I remind you about?',
            questions: [
                'What should I remind you about?',
                'Remind you about what?',
                'What is the reminder?'
            ],
            instructions: 'What the user should be reminded about, phrased briefly.'
        },
        when: {
            type: 'datetime',
            instructions: 'The local absolute date and time the reminder should arrive, in ISO 8601. Leave this null when the user gives a relative time such as "in ten minutes"; use in_seconds instead.'
        },
        in_seconds: {
            type: 'number',
            integer: true,
            instructions: 'For relative times such as "in ten minutes", "in an hour", or "in two days", the number of seconds from now. Convert the duration to seconds. Leave null when an absolute date/time was given.'
        }
    },
    required: ['what'],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Setting the reminder');
    },
    run: setReminder
};

exports.getAgenda = {
    name: 'get_agenda',
    description: 'List the user\'s reminders and calendar events in time order.',
    criteria: 'The user\'s own reminders and calendar events: what is coming up, what is on today, tomorrow, or this week, what is next, and what reminders or calendar events they have. Use for "what\'s coming up?", "any events tomorrow?", "what reminders do I have?", and "what\'s on my calendar?". Not for a team, artist, or venue\'s public schedule.',
    fields: {
        type: {
            type: 'enum',
            enum: ['all', 'reminders'],
            instructions: 'Which list to read. Use "reminders" only when the user asks specifically about reminders. "all" returns reminders and calendar events together; a calendar or event request still includes reminders.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    // The fast path can derive the scope from the resolved prompt, so an
    // ordinary agenda query needs no extraction pass.
    resolveArgs: function(ctx) {
        return { args: { type: detectType(ctx && ctx.prompt) } };
    },
    thought: function() {
        return replies.progress('Checking your agenda');
    },
    run: getAgenda
};

module.exports.detectType = detectType;
module.exports.agendaType = agendaType;
module.exports.selectAgenda = select;
module.exports.agendaText = agendaText;
module.exports.venueName = venueName;

exports.deleteReminder = {
    name: 'delete_reminder',
    description: 'Delete a reminder.',
    criteria: 'Cancel or delete a reminder, especially "that reminder" or the most recent one.',
    fields: {
        what: {
            type: 'text',
            instructions: 'Optional words from the reminder. Leave it out for the most recent reminder.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Deleting the reminder');
    },
    run: deleteReminder
};