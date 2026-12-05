/**
 * Reminders. These are timeline pins managed by the phone.
 */

var lib = require('../../lib/reminders');
var indexFeed = require('../../lib/index-feed');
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

function getReminders(args, ctx, callback) {
    var reminders = lib.all();
    if (!reminders.length) {
        callback({ ok: true, text: replies.noReminders(), data: { reminders: [] } });
        return;
    }
    var parts = [];
    for (var i = 0; i < reminders.length && i < 4; i++) {
        parts.push(reminders[i].what + ' (' + formatWhen(reminders[i].time) + ')');
    }
    callback({
        ok: true,
        text: reminders.length + (reminders.length === 1 ? ' reminder: ' : ' reminders: ') + parts.join('; ') + '.',
        data: { reminders: reminders }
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

exports.getReminders = {
    name: 'get_reminders',
    description: 'List current reminders.',
    criteria: 'Ask what reminders exist, or what is coming up.',
    fields: null,
    required: [],
    requiresKeys: [],
    thought: function() {
        return replies.progress('Checking the reminders');
    },
    run: getReminders
};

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