/**
 * Timers and alarms. Each kind runs on the watch or the phone, chosen by
 * independent settings; this module routes calls and formats the deterministic
 * replies. It never writes to both places.
 */

var watch = require('../../lib/watch');
var indexFeed = require('../index-feed');
var settings = require('../settings');
var util = require('../util');
var timeTool = require('./time');
var replies = require('../replies');

function plural(value, one, many) {
    return value + ' ' + (value === 1 ? one : many);
}

function durationLabel(seconds) {
    var value = Math.max(0, Math.round(seconds));
    var hours = Math.floor(value / 3600);
    var minutes = Math.floor((value % 3600) / 60);
    var secs = value % 60;
    var parts = [];
    if (hours) {
        parts.push(plural(hours, 'hour', 'hours'));
    }
    if (minutes) {
        parts.push(plural(minutes, 'minute', 'minutes'));
    }
    if (secs || !parts.length) {
        parts.push(plural(secs, 'second', 'seconds'));
    }
    return parts.join(' ');
}

function secondsLabel(seconds) {
    var value = Math.max(0, Math.round(seconds));
    var mins = Math.floor(value / 60);
    var secs = value % 60;
    if (!mins) {
        return secs + 's';
    }
    return mins + 'm ' + (secs < 10 ? '0' : '') + secs + 's';
}

function phoneError(kind, result) {
    if (result && result.code === 'date-not-supported') {
        return 'Phone alarms can only be set for the next time that clock time occurs. ' +
            'Use the watch for a specific date.';
    }
    var detail = result && (result.message || result.error);
    return 'The phone could not set that ' + kind + (detail ? ': ' + detail : '.');
}

// A spoken destination overrides the Clay default for one call. Accept a few
// natural variants so a value such as "smartwatch" still lands on the watch
// instead of silently using the setting.
function requestedDestination(args) {
    var raw = args && args.destination != null ? args.destination : '';
    var value = String(raw).toLowerCase();
    if (value.indexOf('watch') !== -1 || value.indexOf('wrist') !== -1) {
        return 'watch';
    }
    if (value.indexOf('phone') !== -1 || value.indexOf('mobile') !== -1) {
        return 'phone';
    }
    return null;
}

function destinationFor(args, onPhone) {
    return requestedDestination(args) || (onPhone ? 'phone' : 'watch');
}

function destinationLabel(destination) {
    return destination === 'phone' ? 'your phone' : 'your watch';
}

// The reply only names a device when the item landed somewhere other than the
// configured default. "Timer set for 10 minutes." is the whole story when the
// timer went where timers normally go; naming the default again is noise.
function deviceSuffix(destination, onPhone) {
    var fallback = onPhone ? 'phone' : 'watch';
    return destination === fallback ? '' : ' on ' + destinationLabel(destination);
}

function nextOccurrence(date, now) {
    var target = new Date(date.getTime());
    if (target.getTime() <= now.getTime()) {
        target.setDate(target.getDate() + 1);
    }
    return target;
}

function clockTimerSeconds(date, now) {
    var target = nextOccurrence(date, now);
    var seconds = Math.ceil((target.getTime() - now.getTime()) / 1000) - 2;
    return {
        seconds: Math.max(1, seconds),
        target: target
    };
}

function setTimer(args, ctx, callback) {
    var mode = String(args.mode || '').toLowerCase();
    var hasClock = !!args.ends_at;
    var hasDuration = args.duration_seconds != null && args.duration_seconds !== '' &&
        isFinite(Number(args.duration_seconds));
    var useClock = mode === 'clock' || (mode !== 'duration' && hasClock && !hasDuration);
    var seconds;
    var target = null;
    if (useClock) {
        if (!hasClock) {
            callback({ ok: false, error: 'What time should the timer end?' });
            return;
        }
        var date = new Date(args.ends_at);
        if (isNaN(date.getTime())) {
            callback({ ok: false, error: 'I couldn\'t understand that time.' });
            return;
        }
        util.applyMinute(date, args.minute);
        util.applyClockDate(date, args, new Date(), ctx && ctx.timeWindow);
        var computed = clockTimerSeconds(date, new Date());
        seconds = computed.seconds;
        target = computed.target.toISOString();
    }
    else {
        seconds = Math.round(Number(args.duration_seconds));
        if (!isFinite(seconds) || seconds <= 0) {
            callback({ ok: false, error: 'How long should the timer be?' });
            return;
        }
    }
    var name = args.name ? String(args.name) : null;
    var onPhone = settings.getTimerOnPhone();
    var destination = destinationFor(args, onPhone);
    var data = { seconds: seconds, name: name || '', destination: destination };
    if (target) {
        data.ends_at = target;
    }
    if (destination === 'phone') {
        indexFeed.sendPhoneTimer(seconds, function(result) {
            if (!result || result.ok === false) {
                callback({ ok: false, error: phoneError('timer', result) });
                return;
            }
            callback({
                ok: true,
                text: 'Timer set for ' + durationLabel(seconds) + deviceSuffix(destination, onPhone) + '.',
                data: data
            });
        });
        return;
    }
    var timerTarget = target ? new Date(target).getTime() : (new Date()).getTime() + (seconds * 1000);
    watch.set('timer', timerTarget, name || '', durationLabel(seconds), function(result) {
        if (!result || !result.ok) {
            callback({ ok: false, error: (result && result.error) || 'The watch could not set that timer.' });
            return;
        }
        callback({
            ok: true,
            text: 'Timer set for ' + durationLabel(seconds) + deviceSuffix(destination, onPhone) + '.',
            data: data
        });
    });
}

function setAlarm(args, ctx, callback) {
    if (!args.time) {
        callback({ ok: false, error: 'What time should the alarm be set for?' });
        return;
    }
    var date = new Date(args.time);
    if (isNaN(date.getTime())) {
        callback({ ok: false, error: 'I couldn\'t understand that time.' });
        return;
    }
    // The extractor reports the minute separately from the date/time. When it
    // is absent, the user named only an hour, so use the top of the hour.
    util.applyMinute(date, args.minute);
    util.applyClockDate(date, args, new Date(), ctx && ctx.timeWindow);
    if (date.getTime() <= (new Date()).getTime()) {
        date = new Date(date.getTime() + 24 * 60 * 60 * 1000);
    }
    var name = args.name ? String(args.name) : null;
    var onPhone = settings.getAlarmOnPhone();
    var destination = destinationFor(args, onPhone);
    if (destination === 'phone') {
        indexFeed.sendPhoneAlarm(date.toISOString(), name, function(result) {
            if (!result || result.ok === false) {
                callback({ ok: false, error: phoneError('alarm', result) });
                return;
            }
            callback({
                ok: true,
                text: 'Alarm set for ' + timeTool.formatTime(date) + deviceSuffix(destination, onPhone) + '.',
                data: { time: date.toISOString(), name: name || '', destination: destination }
            });
        });
        return;
    }
    // The alert reads "wake" over "7:30 am", so the name and the clock time
    // travel with the schedule instead of being rebuilt on the watch.
    watch.set('alarm', date.getTime(), name || '', timeTool.formatTime(date), function(result) {
        if (!result || !result.ok) {
            callback({ ok: false, error: (result && result.error) || 'The watch could not set that alarm.' });
            return;
        }
        callback({
            ok: true,
            text: 'Alarm set for ' + timeTool.formatTime(date) + deviceSuffix(destination, onPhone) + '.',
            data: { time: date.toISOString(), name: name || '', destination: destination }
        });
    });
}

function getTimers(args, ctx, callback) {
    if (settings.getTimerOnPhone()) {
        callback({
            ok: true,
            text: 'Timers are set on your phone, so Tiny can\'t list them.',
            data: { timers: [], destination: 'phone' }
        });
        return;
    }
    watch.list('timer', function(result) {
        if (!result || !result.ok) {
            callback({ ok: false, error: (result && result.error) || 'I couldn\'t read the timers.' });
            return;
        }
        var timers = (result.data || []);
        if (!timers.length) {
            callback({ ok: true, text: replies.noTimers(), data: { timers: [] } });
            return;
        }
        var parts = [];
        for (var i = 0; i < timers.length && i < 4; i++) {
            var label = timers[i].title ? timers[i].title + ': ' : '';
            parts.push(label + secondsLabel(timers[i].secondsLeft));
        }
        callback({
            ok: true,
            text: timers.length === 1 ? 'Timer: ' + parts[0] + ' left.' : 'Timers: ' + parts.join(', ') + '.',
            data: { timers: timers }
        });
    });
}

function getAlarms(args, ctx, callback) {
    if (settings.getAlarmOnPhone()) {
        callback({
            ok: true,
            text: 'Alarms are set on your phone, so Tiny can\'t list them.',
            data: { alarms: [], destination: 'phone' }
        });
        return;
    }
    watch.list('alarm', function(result) {
        if (!result || !result.ok) {
            callback({ ok: false, error: (result && result.error) || 'I couldn\'t read the alarms.' });
            return;
        }
        var alarms = (result.data || []);
        if (!alarms.length) {
            callback({ ok: true, text: replies.noAlarms(), data: { alarms: [] } });
            return;
        }
        var parts = [];
        for (var i = 0; i < alarms.length && i < 5; i++) {
            var date = new Date(alarms[i].target);
            var label = alarms[i].title ? alarms[i].title + ' at ' : '';
            parts.push(label + timeTool.formatTime(date));
        }
        callback({
            ok: true,
            text: alarms.length + (alarms.length === 1 ? ' alarm: ' : ' alarms: ') + parts.join(', ') + '.',
            data: { alarms: alarms }
        });
    });
}

// Which item "the tea timer" means is a question about names, and names live
// here, so the list is read back and one id is sent to the watch.
function cancelWatchItem(kind, name, missing, callback) {
    watch.list(kind, function(result) {
        if (!result || !result.ok) {
            callback({ ok: false, error: (result && result.error) || 'I couldn\'t read the ' + kind + 's.' });
            return;
        }
        var items = (result.data || []);
        var chosen = null;
        if (name) {
            var wanted = String(name).toLowerCase();
            for (var i = 0; i < items.length && !chosen; i++) {
                if (String(items[i].title || '').toLowerCase() === wanted) {
                    chosen = items[i];
                }
            }
        }
        else if (items.length) {
            chosen = items[items.length - 1];
        }
        if (!chosen) {
            callback({ ok: false, error: missing });
            return;
        }
        watch.cancel(chosen.id, function(done) {
            if (!done || !done.ok) {
                callback({ ok: false, error: (done && done.error) || missing });
                return;
            }
            callback({
                ok: true,
                text: kind === 'timer' ? 'Timer cancelled.' : 'Alarm cancelled.',
                data: { cancelled: done.data }
            });
        });
    });
}

function cancelTimer(args, ctx, callback) {
    if (settings.getTimerOnPhone()) {
        callback({ ok: false, error: 'Phone timers are managed by your phone\'s clock app.' });
        return;
    }
    cancelWatchItem('timer', args.name, 'I couldn\'t find that timer.', callback);
}

function cancelAlarm(args, ctx, callback) {
    if (settings.getAlarmOnPhone()) {
        callback({ ok: false, error: 'Phone alarms are managed by your phone\'s clock app.' });
        return;
    }
    cancelWatchItem('alarm', args.name, 'I couldn\'t find that alarm.', callback);
}

var nameField = {
    type: 'text',
    instructions: 'Optional short name for this item. Leave it out unless the user gave one.'
};

var destinationField = {
    type: 'enum',
    enum: ['watch', 'phone'],
    instructions: 'Where to set this item. Use watch only when the user explicitly says watch or wrist. Use phone only when the user explicitly says phone or mobile. Leave this null when the user does not name a device, so the default chosen in settings is used.'
};

// The calendar day, extracted separately from the datetime: its date is a
// guess for relative days ("tomorrow" guessed nine days back), while these
// fields are read at near-full confidence and turned into the day
// deterministically (see util.applyClockDate).
var windowField = {
    type: 'enum',
    enum: ['today', 'tomorrow', 'yesterday', 'tonight', 'this_week', 'next', 'none'],
    instructions: 'Which relative time window does the user mean? Use today for "today" or an unspecified current day. Use tomorrow for "tomorrow", tonight for "tonight", and next for "the next ..." (the first one after now). Use none when there is no relative time.'
};

var weekdayField = {
    type: 'enum',
    enum: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
    instructions: 'The weekday the user names, for example "this Sunday" or "on Friday". Leave empty when the request uses another time word such as today, tomorrow, tonight, or this week, and when no weekday is named.'
};

var dateField = {
    type: 'date',
    instructions: 'An explicit date the user names, if any, as YYYY-MM-DD. Leave empty when the date comes from a relative word like today or tomorrow.'
};

exports.setTimer = {
    name: 'set_timer',
    description: 'Start a countdown timer for a duration or until a clock time.',
    criteria: 'Start a timer that counts down for a number of minutes or hours, or until a named clock time such as 8 am or 3:30 pm.',
    fields: {
        mode: {
            type: 'enum',
            enum: ['duration', 'clock'],
            instructions: 'Use duration when the user gives a length of time such as "ten minutes" or "two hours". Use clock when the user gives a target clock time such as "8 am", "8:30 pm", or "until 3pm".'
        },
        duration_seconds: {
            type: 'number',
            integer: true,
            instructions: 'How many seconds from now until the timer should fire, when the user gives a duration such as "ten minutes" or "two hours". Convert to seconds. Leave this null when the user gives a clock time instead.'
        },
        ends_at: {
            type: 'datetime',
            instructions: 'The local date and time the timer should end, in ISO 8601, when the user gives a clock time such as "8 am", "8:30 pm", or "until 3pm". Leave this null when the user gives a duration.'
        },
        minute: {
            type: 'number',
            integer: true,
            instructions: 'The minute component of ends_at, from 0 to 59. Set this whenever the user names a minute, including "8:09", "8 09", "eight oh nine", or "half past eight". Set 0 when the user names only an hour such as "8 am" or "3 pm". Do not leave this null when the user names a minute.'
        },
        window: windowField,
        weekday: weekdayField,
        date: dateField,
        name: nameField,
        destination: destinationField
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    run: setTimer
};

exports.setAlarm = {
    name: 'set_alarm',
    description: 'Set an alarm for a clock time.',
    criteria: 'Set an alarm for a specific clock time, such as 7am or 18:30.',
    fields: {
        time: {
            type: 'datetime',
            question: 'When should the alarm go off?',
            questions: [
                'When should the alarm go off?',
                'What time?',
                'Which time do you mean?'
            ],
            instructions: 'The local date and time the alarm should fire, in ISO 8601. If the user names a time that has already passed today, use tomorrow.'
        },
        minute: {
            type: 'number',
            integer: true,
            instructions: 'The minute component of the alarm time, from 0 to 59. Set this whenever the user names a minute, including "7:30", "7 30", "seven thirty", or "half past seven". Set 0 when the user names only an hour such as "8 am" or "3 pm". Do not leave this null when the user names a minute.'
        },
        window: windowField,
        weekday: weekdayField,
        date: dateField,
        name: nameField,
        destination: destinationField
    },
    required: ['time'],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    run: setAlarm
};

exports.getTimers = {
    name: 'get_timers',
    description: 'List the timers that are currently running.',
    criteria: 'Ask how much time is left on a timer, or list running timers.',
    fields: null,
    required: [],
    requiresKeys: [],
    run: getTimers
};

exports.getAlarms = {
    name: 'get_alarms',
    description: 'List the alarms that are currently set.',
    criteria: 'Ask what alarms are set, or how long until an alarm.',
    fields: null,
    required: [],
    requiresKeys: [],
    run: getAlarms
};

exports.cancelTimer = {
    name: 'cancel_timer',
    description: 'Cancel a running timer.',
    criteria: 'Cancel or stop a timer, especially "that timer" or the most recent one.',
    fields: { name: nameField },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    run: cancelTimer
};

exports.cancelAlarm = {
    name: 'cancel_alarm',
    description: 'Cancel an alarm.',
    criteria: 'Cancel or stop an alarm, especially "that alarm" or the most recent one.',
    fields: { name: nameField },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    run: cancelAlarm
};

