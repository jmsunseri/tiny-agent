/**
 * Bridge local items to the Pebble app's Index plugin actions.
 *
 * Notes use the built-in "Notes (Index)" plugin's create_note action. When no
 * destination is passed, the Pebble app sends the note to the notes app the
 * user selected in the Index Agent settings (Index Notes, Notion, Obsidian,
 * Apple Notes, a plugin, and so on). Passing "Index Notes" here would force
 * the built-in feed instead.
 *
 * Shopping lists use the built-in "Lists (Index)" plugin's create_list_item
 * action. Clef decides between a note and a shopping list. Shopping-list items
 * are sent one at a time, and only items that were added since the previous
 * local version are sent. The note destination has no update or delete action,
 * so each copy is a new item containing the note's full text; deleting a local
 * note leaves the copy alone.
 *
 * Reminders and the phone timer/alarm modes use their built-in plugin actions.
 * Those writes are best-effort: the local note, reminder, watch timer or watch
 * alarm always remains the source of truth, and Index being disabled, Clef
 * failing, or a permission being refused must never break the local action.
 */

var notes = require('../lib/notes');
var settings = require('./settings');
var cloudflare = require('./cloudflare');
var log = require('./log');
var util = require('./util');

var NOTE_PLUGIN_UUID = '00000000-0000-0000-0002-000000000003';
var CREATE_NOTE = 'create_note';

var REMINDER_PLUGIN_UUID = '00000000-0000-0000-0002-000000000004';
var CREATE_REMINDER = 'create_reminder';

var CLOCK_PLUGIN_UUID = '00000000-0000-0000-0002-000000000001';
var SET_PHONE_TIMER = 'set_timer';
var SET_PHONE_ALARM = 'set_alarm';

var LIST_PLUGIN_UUID = '00000000-0000-0000-0002-000000000005';
var CREATE_LIST_ITEM = 'create_list_item';
// The provider's title is "Built-in" on older app versions; current versions
// also match it, even though their lists label is "Index Lists".
var LIST_DESTINATION = 'Built-in';
var SHOPPING_LIST = 'shopping';

var cachedListPlugin = null;
var STATE_KEY = 'ta.indexFeed';
var STATE_LIMIT = 250;

var DESTINATION_QUESTION = {
    destination: {
        type: 'choice',
        instructions: 'Where should this note be copied in the Pebble Index app?',
        criteria: {
            notes: 'A general note, idea, reminder, prose, or a list that is not a shopping list.',
            shopping: 'A shopping list or grocery list whose items are things to buy.'
        }
    }
};

function available() {
    return typeof Pebble !== 'undefined' && typeof Pebble.invokeAction === 'function';
}

/**
 * The built-in Lists plugin is normally 00000000-0000-0000-0002-000000000005,
 * but it is only registered while Index is enabled and some app versions do
 * not expose it at all. Ask the registry which plugin actually offers
 * create_list_item so an older or renamed UUID still works.
 */
function findListPluginUuid() {
    if (cachedListPlugin) {
        return cachedListPlugin;
    }
    if (typeof Pebble === 'undefined' || typeof Pebble.enumeratePlugins !== 'function') {
        cachedListPlugin = LIST_PLUGIN_UUID;
        return cachedListPlugin;
    }
    var plugins = [];
    try {
        plugins = Pebble.enumeratePlugins() || [];
    } catch (error) {
        log.warn('index-feed.plugins.failed', { error: error && error.message });
        cachedListPlugin = LIST_PLUGIN_UUID;
        return cachedListPlugin;
    }
    var summary = [];
    for (var i = 0; i < plugins.length; i++) {
        var plugin = plugins[i] || {};
        var actions = plugin.actions || [];
        var names = [];
        for (var j = 0; j < actions.length; j++) {
            names.push(actions[j] && actions[j].name);
            if (actions[j] && actions[j].name === CREATE_LIST_ITEM) {
                if (!cachedListPlugin) {
                    cachedListPlugin = plugin.uuid || LIST_PLUGIN_UUID;
                }
            }
        }
        summary.push({ uuid: plugin.uuid, name: plugin.name, actions: names });
    }
    log.info('index-feed.plugins', { plugins: summary });
    return cachedListPlugin;
}

function readState() {
    try {
        var raw = localStorage.getItem(STATE_KEY);
        var data = raw ? JSON.parse(raw) : {};
        return data && typeof data === 'object' ? data : {};
    } catch (error) {
        return {};
    }
}

function writeState(state) {
    var keys = Object.keys(state);
    if (keys.length > STATE_LIMIT) {
        keys.sort(function(a, b) {
            return (state[a].at || 0) - (state[b].at || 0);
        });
        while (keys.length > STATE_LIMIT) {
            delete state[keys.shift()];
        }
    }
    try {
        localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (error) {
        // Keep the copy best-effort; a failed write only risks a duplicate.
    }
}

function sentShoppingItems(id) {
    var entry = readState()[id];
    return entry && Object.prototype.toString.call(entry.shopping) === '[object Array]' ?
        entry.shopping : [];
}

function sentNoteText(id) {
    var entry = readState()[id];
    return entry && typeof entry.notes === 'string' ? entry.notes : '';
}

function markShoppingSent(id, items) {
    if (!id) {
        return;
    }
    var state = readState();
    var entry = state[id] || {};
    var sent = Object.prototype.toString.call(entry.shopping) === '[object Array]' ?
        entry.shopping.slice() : [];
    for (var i = 0; i < items.length; i++) {
        var present = false;
        for (var j = 0; j < sent.length; j++) {
            if (sameItem(items[i], sent[j])) {
                present = true;
                break;
            }
        }
        if (!present) {
            sent.push(items[i]);
        }
    }
    entry.shopping = sent;
    entry.at = Date.now();
    state[id] = entry;
    writeState(state);
}

// The decided destination for an item-bearing note, cached per note id and
// title: adding items to the same grocery list reuses the first Clef
// decision instead of re-asking on every copy. A title change (the strongest
// signal the note was repurposed) invalidates it. Only Clef decisions are
// cached, never the keyword fallback, so a fallback can still be corrected
// by a later successful Clef call.
function cachedDestination(id, title) {
    if (!id) {
        return null;
    }
    var entry = readState()[id];
    if (!entry || entry.destinationTitle !== title) {
        return null;
    }
    return entry.destination === 'shopping' || entry.destination === 'notes' ?
        entry.destination : null;
}

function markDestination(id, title, destination) {
    if (!id) {
        return;
    }
    var state = readState();
    var entry = state[id] || {};
    entry.destination = destination;
    entry.destinationTitle = title;
    entry.at = Date.now();
    state[id] = entry;
    writeState(state);
}

function markNoteSent(id, text) {
    if (!id) {
        return;
    }
    var state = readState();
    var entry = state[id] || {};
    entry.notes = text;
    entry.at = Date.now();
    state[id] = entry;
    writeState(state);
}

function report(result, callback) {
    if (result && result.ok === false) {
        log.warn('index-feed.refused', {
            code: result.code || 'unknown',
            message: result.message || ''
        });
    }
    callback(result || { ok: true });
}

function invoke(plugin, action, args, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!available()) {
        log.warn('index-feed.unavailable');
        done({ ok: false, code: 'unavailable' });
        return;
    }
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: plugin,
            action: action,
            args: args
        });
    } catch (error) {
        log.warn('index-feed.failed', { error: error && error.message });
        done({ ok: false, code: 'failed' });
        return;
    }
    if (request && typeof request.then === 'function') {
        request.then(function(result) {
            report(result, done);
        }, function(error) {
            log.warn('index-feed.failed', { error: error && error.message });
            done({ ok: false, code: 'failed' });
        });
        return;
    }
    done({ ok: true });
}

function noteText(note) {
    // An exported copy keeps the user's lines: the destination is a notes app,
    // not the watch, so one item per line is what belongs there.
    return typeof note === 'string' ? note : (note ? notes.formatMultiline(note) : '');
}

var REMINDER_MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

/**
 * The Reminders (Index) plugin parses the spoken-style date/time fields the
 * Index agent uses, not an ISO string. Build an unambiguous English value such
 * as "December 3, 2026 at 3:00 PM" from the local time.
 */
function formatReminderWhen(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) {
        return '';
    }
    var hours = date.getHours();
    var suffix = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    if (hours === 0) {
        hours = 12;
    }
    return REMINDER_MONTHS[date.getMonth()] + ' ' + date.getDate() + ', ' +
        date.getFullYear() + ' at ' + hours + ':' + util.pad(date.getMinutes()) + ' ' + suffix;
}

/**
 * Send the complete note text to the notes destination the user selected in
 * the Pebble app's Index Agent settings. The plugin is create-only: it cannot
 * replace or delete an existing note, so each update becomes a new copy.
 *
 * No destination is passed on purpose. The built-in Notes (Index) plugin uses
 * the selected destination when the argument is absent; naming "Index Notes"
 * would override the user's choice and force the built-in feed.
 */
function sendNote(note, callback) {
    var text = String(noteText(note) || '').replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    invoke(NOTE_PLUGIN_UUID, CREATE_NOTE, {
        text: text.substring(0, notes.MAX_NOTE_CHARS)
    }, callback);
}

/**
 * Mirror a reminder to the reminder destination the user selected in the
 * Pebble app's Index Agent settings. The timeline pin remains Tiny's own copy,
 * so this is best-effort and never changes the local reminder.
 *
 * No destination is passed on purpose: the built-in Reminders (Index) plugin
 * uses the selected destination when the argument is absent (Index Reminders,
 * Google Tasks, Apple Reminders, a plugin, and so on).
 */
function sendReminder(reminder, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexReminders()) {
        done({ ok: false, skipped: true });
        return;
    }
    var text = String(reminder && reminder.what ? reminder.what : '').replace(/^\s+|\s+$/g, '');
    var when = formatReminderWhen(reminder && reminder.time);
    if (!text || !when) {
        done({ ok: false, skipped: true });
        return;
    }
    invoke(REMINDER_PLUGIN_UUID, CREATE_REMINDER, {
        message: text,
        date_time_human: when
    }, done);
}

function durationPhrase(seconds) {
    var value = Math.max(0, Math.round(Number(seconds)));
    var hours = Math.floor(value / 3600);
    var minutes = Math.floor((value % 3600) / 60);
    var secs = value % 60;
    var parts = [];
    if (hours) {
        parts.push(hours + ' ' + (hours === 1 ? 'hour' : 'hours'));
    }
    if (minutes) {
        parts.push(minutes + ' ' + (minutes === 1 ? 'minute' : 'minutes'));
    }
    if (secs || !parts.length) {
        parts.push(secs + ' ' + (secs === 1 ? 'second' : 'seconds'));
    }
    return parts.join(' ');
}

function sameLocalDate(a, b) {
    return a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate();
}

/**
 * Set a timer on the phone's clock app. The Index clock action takes the same
 * spoken-style duration Tiny shows to the user, not a count of seconds.
 */
function sendPhoneTimer(seconds, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    var value = Math.round(Number(seconds));
    if (!isFinite(value) || value <= 0) {
        done({ ok: false, code: 'invalid' });
        return;
    }
    invoke(CLOCK_PLUGIN_UUID, SET_PHONE_TIMER, {
        time_human: durationPhrase(value)
    }, done);
}

/**
 * Set an alarm on the phone's clock app. The Index clock action only takes an
 * hour and minute, so it can only target the next occurrence of that time.
 * Refuse a date it cannot represent instead of silently setting the wrong day.
 */
function sendPhoneAlarm(time, label, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    var date = new Date(time);
    if (isNaN(date.getTime())) {
        done({ ok: false, code: 'invalid' });
        return;
    }
    var now = new Date();
    var next = new Date(now);
    next.setHours(date.getHours(), date.getMinutes(), 0, 0);
    if (next.getTime() <= now.getTime()) {
        next.setDate(next.getDate() + 1);
    }
    if (!sameLocalDate(next, date)) {
        done({ ok: false, code: 'date-not-supported' });
        return;
    }
    var args = {
        time_hours: date.getHours(),
        time_minutes: date.getMinutes()
    };
    if (label) {
        args.label = String(label);
    }
    invoke(CLOCK_PLUGIN_UUID, SET_PHONE_ALARM, args, done);
}

/** Add one item to the built-in Index Shopping list. */
function sendListItem(item, callback) {
    var text = String(item == null ? '' : item).replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    var plugin = findListPluginUuid();
    if (!plugin) {
        log.warn('index-feed.lists.unavailable');
        if (callback) callback({ ok: false, code: 'PLUGIN_UNAVAILABLE' });
        return;
    }
    invoke(plugin, CREATE_LIST_ITEM, {
        list_name: SHOPPING_LIST,
        message: text,
        destination: LIST_DESTINATION
    }, callback);
}

/**
 * Fallback when Clef cannot decide. The title is the strongest signal; an
 * unrecognised list stays in the selected note destination rather than being
 * sent shopping.
 */
function fallbackDestination(value) {
    var text = [value.title || '', value.content || ''].join(' ').toLowerCase();
    return /\b(?:grocer(?:y|ies)?|shopping|supermarket)\b/.test(text) ? 'shopping' : 'notes';
}

function decideDestination(value, id, callback) {
    var state = [
        'Note title: ' + (value.title || '(none)'),
        'Note content: ' + (value.content || '(none)'),
        'Note items:',
        value.items.length ?
            value.items.map(function(item) { return '- ' + item; }).join('\n') :
            '(none)'
    ].join('\n');
    try {
        cloudflare.clef(state, DESTINATION_QUESTION, function(err, result) {
            if (err) {
                log.warn('index-feed.clef.failed', { error: err.message || String(err) });
                callback(fallbackDestination(value));
                return;
            }
            var answer = (result && result.answers && result.answers.destination) || {};
            var choice = answer.choice;
            var probabilities = answer.probabilities || {};
            if (choice === 'shopping' &&
                (typeof probabilities.shopping !== 'number' || probabilities.shopping >= 0.5)) {
                markDestination(id, value.title, 'shopping');
                callback('shopping');
                return;
            }
            markDestination(id, value.title, 'notes');
            callback('notes');
        });
    } catch (error) {
        log.warn('index-feed.clef.failed', { error: error && error.message });
        callback(fallbackDestination(value));
    }
}

function sameItem(a, b) {
    return notes.normalizeItems([a, b]).length === 1;
}

/** Items that have not been successfully sent to the Index shopping list yet. */
function missingItems(items, sent) {
    var missing = [];
    for (var i = 0; i < items.length; i++) {
        var present = false;
        for (var j = 0; j < sent.length; j++) {
            if (sameItem(items[i], sent[j])) {
                present = true;
                break;
            }
        }
        if (!present) {
            missing.push(items[i]);
        }
    }
    return missing;
}

function sendListItems(noteId, items, callback) {
    var index = 0;
    var sent = 0;
    var sentItems = [];
    function next() {
        if (index >= items.length) {
            if (sentItems.length) {
                markShoppingSent(noteId, sentItems);
            }
            callback({ ok: true, count: sent });
            return;
        }
        var item = items[index++];
        sendListItem(item, function(result) {
            if (result && result.ok !== false) {
                sent++;
                sentItems.push(item);
            }
            next();
        });
    }
    next();
}

/**
 * Copy a note to the user's selected notes destination when the Clay option is
 * on. Clef chooses notes or Shopping; shopping notes send only newly added
 * items.
 */
function copy(note, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexNotes()) {
        done({ ok: false, skipped: true });
        return;
    }
    if (!note) {
        done({ ok: false, skipped: true });
        return;
    }
    var value = notes.normalizeValue(note);
    var id = note.id || '';
    var text = typeof note === 'string' ? note : notes.formatMultiline(note);
    if (!value.items.length) {
        if (id && sentNoteText(id) === text) {
            done({ ok: true, skipped: true });
            return;
        }
        log.info('index-feed.destination', {
            title: value.title,
            destination: 'notes',
            items: 0
        });
        sendNote(note, function(result) {
            if (id && result && result.ok !== false) {
                markNoteSent(id, text);
            }
            done(result);
        });
        return;
    }
    var decided = cachedDestination(id, value.title);
    if (decided) {
        deliverDestination(decided);
        return;
    }
    decideDestination(value, id, deliverDestination);

    function deliverDestination(destination) {
        log.info('index-feed.destination', {
            title: value.title,
            destination: destination,
            items: value.items.length
        });
        if (destination === 'shopping') {
            var added = missingItems(value.items, id ? sentShoppingItems(id) : []);
            log.info('index-feed.shopping', {
                title: value.title,
                added: added.length
            });
            if (!added.length) {
                done({ ok: true, skipped: true });
                return;
            }
            sendListItems(id, added, done);
            return;
        }
        if (id && sentNoteText(id) === text) {
            done({ ok: true, skipped: true });
            return;
        }
        sendNote(note, function(result) {
            if (id && result && result.ok !== false) {
                markNoteSent(id, text);
            }
            done(result);
        });
    }
}

exports.PLUGIN_UUID = NOTE_PLUGIN_UUID;
exports.LIST_PLUGIN_UUID = LIST_PLUGIN_UUID;
exports.available = available;
exports.reset = function() {
    cachedListPlugin = null;
};
exports.send = function(note, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexNotes()) {
        done({ ok: false, skipped: true });
        return;
    }
    sendNote(note, done);
};
exports.sendNote = sendNote;
exports.sendReminder = sendReminder;
exports.sendPhoneTimer = sendPhoneTimer;
exports.sendPhoneAlarm = sendPhoneAlarm;
exports.copy = copy;
