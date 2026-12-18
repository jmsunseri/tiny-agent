/**
 * Reminders. These are timeline pins managed by the phone.
 */

var lib = require('../../lib/reminders');
var indexFeed = require('../index-feed');
var calendar = require('../../lib/calendar');
var match = require('../../lib/match');
var log = require('../log');
var util = require('../util');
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
    // The extractor also guesses the field the user did not name: a duration
    // for a clock time, or the current time for a duration. The mode says
    // which form the user actually gave, so it decides which field to trust
    // (as set_timer does). Without a mode, in_seconds keeps winning.
    var mode = String(args.mode || '').toLowerCase();
    var seconds = Number(args.in_seconds);
    if (!isFinite(seconds) || seconds <= 0)
        seconds = 0;
    if (mode === 'clock') {
        seconds = 0;
    }
    else if (seconds === 0) {
        seconds = secondsFromPrompt(ctx.prompt);
    }
    var when;
    if (seconds > 0) {
        when = new Date(Date.now() + (seconds * 1000)).toISOString();
    }
    else if (args.when && mode !== 'duration') {
        var date = new Date(args.when);
        if (isNaN(date.getTime())) {
            callback({ ok: false, error: 'I couldn\'t understand that time.' });
            return;
        }
        // The structured minute is authoritative; the datetime's minute is a
        // guess. Absent means the user named only an hour.
        util.applyMinute(date, args.minute);
        util.applyClockDate(date, args, new Date(), ctx && ctx.timeWindow);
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
var SINGLE_DAY = { today: true, tomorrow: true, tonight: true, date: true, now: true, weekday: true };

// Extra tokens that carry no distinguishing meaning in an agenda question.
// The shared matcher keeps the notes vocabulary; these cover calendar nouns
// and common filler in the languages the agenda eval exercises.
var AGENDA_STOPWORDS = {
    event: true, events: true, appointment: true, appointments: true,
    meeting: true, meetings: true, calendar: true, calendars: true,
    schedule: true, schedules: true, agenda: true, reminder: true, reminders: true,
    cita: true, citas: true, reunion: true, reuniones: true, evento: true,
    eventos: true, calendario: true, recordatorio: true, recordatorios: true,
    con: true, el: true, la: true, los: true, las: true, de: true, del: true,
    mi: true, mis: true, tu: true, tus: true, su: true, sus: true, es: true,
    son: true, esta: true, estan: true, donde: true, cuando: true, que: true,
    como: true, y: true, o: true, en: true, por: true, para: true, al: true,
    rendez: true, vous: true, chez: true, le: true, les: true, un: true,
    une: true, des: true, du: true, et: true, ou: true, au: true, aux: true,
    dans: true, sur: true, avec: true, sans: true, pour: true, par: true,
    qui: true, quoi: true, comment: true, quand: true, mon: true, ma: true,
    mes: true, ton: true, ta: true, tes: true, sa: true, ses: true, est: true,
    sont: true, evenement: true, evenements: true, calendrier: true,
    rappel: true, rappels: true,
    termin: true, termine: true, besprechung: true, besprechungen: true,
    veranstaltung: true, veranstaltungen: true, kalender: true,
    erinnerung: true, erinnerungen: true, wo: true, ist: true, mein: true,
    meine: true, beim: true, bei: true, der: true, die: true, das: true,
    den: true, dem: true, ein: true, eine: true, und: true, oder: true,
    im: true, am: true, an: true, auf: true, mit: true, ohne: true, fur: true,
    von: true, zu: true, zum: true, zur: true,
    '予約': true, '会議': true, 'イベント': true, 'カレンダー': true,
    'スケジュール': true, 'リマインダー': true,
    '預約': true, '预约': true, '會議': true, '会议': true, '活動': true,
    '活动': true, '日曆': true, '日历': true, '日程': true, '提醒': true
};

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
    if (window.kind === 'date' || window.kind === 'weekday') {
        return 'on ' + window.label;
    }
    return window.kind;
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
    return text;
}

function singleItemText(item, window, showLocation) {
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
    if (showLocation && item.location) {
        text += ' @ ' + item.location;
    }
    return text;
}

function agendaText(items, window, showLocation) {
    var mixed = hasKind(items, 'reminder') && hasKind(items, 'calendar');
    if (items.length === 1) {
        var item = items[0];
        var prefix = item.kind === 'calendar' && !showLocation &&
            (!window || window.kind === 'next') ? 'Next: ' : '';
        return prefix + singleItemText(item, window, showLocation) + '.';
    }
    var labels = [];
    for (var i = 0; i < items.length; i++) {
        labels.push(itemLabel(items[i], window, mixed));
    }
    var word = windowWord(window);
    return labels.length + ' ' + nounFor(items) + (word ? ' ' + word : '') +
        ': ' + labels.join(' • ') + '.';
}

function focusFor(args, ctx) {
    var value = (args && args.focus) ||
        (ctx && ctx.resolvedFacts && ctx.resolvedFacts.reference) || '';
    return String(value).replace(/^\s+|\s+$/g, '');
}

function focusLabel(item) {
    var title = item.title || 'Untitled event';
    if (title.length > 24) {
        title = title.substring(0, 21) + '...';
    }
    if (item.allDay) {
        return title + ' all day';
    }
    return timeTool.formatTime(new Date(item.start)) + ' ' + title;
}

/**
 * Resolve a specific-event reference with the shared matcher. A clear winner
 * is used directly; a tie returns the candidates so the tool can ask which one
 * instead of guessing. A focus that matches nothing is not a tie: the caller
 * answers the window's list rather than offering unrelated events to pick from.
 */
function chooseFocus(items, focus) {
    var ranked = match.rank(focus, items, function(item) {
        return [item.title || '', item.location || ''].join(' ');
    }, { stopwords: AGENDA_STOPWORDS, limit: AGENDA_LIMIT });
    if (!ranked.length) {
        if (items.length === 1) {
            return { item: items[0], ambiguous: false };
        }
        return { item: null, ambiguous: false };
    }
    var best = ranked[0];
    var clear = best.score >= match.MATCH_THRESHOLD &&
        (ranked.length === 1 || ranked[1].score < best.score - match.MATCH_MARGIN);
    if (clear) {
        return { item: best.value, ambiguous: false };
    }
    var ordered = [];
    for (var i = 0; i < ranked.length; i++) {
        ordered.push(ranked[i].value);
    }
    for (var j = 0; j < items.length; j++) {
        if (ordered.indexOf(items[j]) === -1) {
            ordered.push(items[j]);
        }
    }
    return { item: null, ambiguous: true, candidates: ordered };
}

function askFocus(candidates, ctx, callback) {
    var options = [];
    var labels = [];
    for (var i = 0; i < candidates.length && i < AGENDA_LIMIT; i++) {
        var label = focusLabel(candidates[i]);
        labels.push(label);
        options.push({ key: String(i), label: label });
    }
    if (ctx && typeof ctx.ask === 'function' && options.length > 1) {
        ctx.ask({ title: 'Which event?', options: options }, function(answer) {
            var index = answer && answer.key != null ? Number(answer.key) : -1;
            callback(index >= 0 && index < candidates.length ? candidates[index] : null, null);
        });
        return;
    }
    callback(null, 'Which event? ' + labels.join(' • '));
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
    var focus = focusFor(args, ctx);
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
        var showLocation = false;
        if (focus && selected.length) {
            var choice = chooseFocus(selected, focus);
            if (choice.ambiguous) {
                askFocus(choice.candidates, ctx, function(chosen, text) {
                    if (chosen) {
                        callback({
                            ok: true,
                            text: agendaText([chosen], window, true),
                            data: { items: [chosen], type: type, focus: focus }
                        });
                        return;
                    }
                    callback({
                        ok: true,
                        text: text || 'Okay.',
                        data: { items: [], type: type, cancelled: !text }
                    });
                });
                return;
            }
            if (choice.item) {
                selected = [choice.item];
                showLocation = true;
            }
        }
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
            text: agendaText(selected, window, showLocation),
            data: { items: selected, type: type, focus: focus || null }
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
        mode: {
            type: 'enum',
            enum: ['duration', 'clock'],
            instructions: 'Use duration when the user gives a length of time such as "in ten minutes" or "in an hour". Use clock when the user gives a date or clock time such as "at eleven am", "tomorrow at 9", or "at 3:30 pm".'
        },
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
        minute: {
            type: 'number',
            integer: true,
            instructions: 'The minute component of the reminder time, from 0 to 59. Set this whenever the user names a minute, including "11:30", "11 30", "eleven thirty", or "half past eleven". Set 0 when the user names only an hour such as "eleven am" or "11 am". Do not leave this null when the user names a minute.'
        },
        window: {
            type: 'enum',
            enum: ['today', 'tomorrow', 'yesterday', 'tonight', 'this_week', 'next', 'none'],
            instructions: 'Which relative time window does the user mean? Use today for "today" or an unspecified current day. Use tomorrow for "tomorrow", tonight for "tonight", and next for "the next ..." (the first one after now). Use none when there is no relative time.'
        },
        weekday: {
            type: 'enum',
            enum: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
            instructions: 'The weekday the user names, for example "this Sunday" or "on Friday". Leave empty when the request uses another time word such as today, tomorrow, tonight, or this week, and when no weekday is named.'
        },
        date: {
            type: 'date',
            instructions: 'An explicit date the user names, if any, as YYYY-MM-DD. Leave empty when the date comes from a relative word like today or tomorrow.'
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
    run: setReminder
};

exports.getAgenda = {
    name: 'get_agenda',
    description: 'List the user\'s reminders and calendar events, or answer a question about one specific event.',
    criteria: 'The user\'s own reminders and calendar events: what is coming up, what is on today, tomorrow, or this week, what is next, what reminders or calendar events they have, and the details of one specific event such as where it is. Use for "what\'s coming up?", "any events tomorrow?", "what reminders do I have?", "what\'s on my calendar?", and "where is my dentist appointment?". Not for a team, artist, or venue\'s public schedule.',
    fields: {
        type: {
            type: 'enum',
            enum: ['all', 'reminders'],
            instructions: 'Which list to read. Use "reminders" only when the user asks specifically about reminders. "all" returns reminders and calendar events together; a calendar or event request still includes reminders.'
        },
        focus: {
            type: 'text',
            instructions: 'When the user asks about one specific event, the event\'s distinguishing name in the user\'s language, using as few words as possible, for example "dentist" for "where is my dentist appointment?" or "dentista" for "¿dónde es mi cita con el dentista?". Leave empty when they ask for a list, an overview, or what is coming up.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    // Reminders need no extraction: the scope is visible in the prompt. A
    // calendar question may name one event, even inside a day window, so let
    // Clairic fill the optional focus there.
    resolveArgs: function(ctx) {
        var type = detectType(ctx && ctx.prompt);
        if (type === 'reminders') {
            return { args: { type: type } };
        }
        return null;
    },
    run: getAgenda
};

module.exports.detectType = detectType;
module.exports.agendaType = agendaType;
module.exports.selectAgenda = select;
module.exports.agendaText = agendaText;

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
    run: deleteReminder
};