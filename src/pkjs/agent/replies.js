/**
 * Short canned replies, picked from a list by the millisecond clock.
 *
 * Each list is written to fit a watch screen: the longest plain line is 25
 * characters, so it wraps at most once on Emery. Lists hold ten entries, which
 * means a reply lands on the timestamp's last digit, but the picker works with
 * any length (see pick.js).
 *
 * Style rules that the lists follow:
 * - Success replies may be warm ("All set!", "Nailed it."); failures never are.
 *   A cheerful line after a broken turn reads as mocking.
 * - Empty states keep their subject ("No timers running."), because the subject
 *   is the answer. Only the wrapper varies.
 * - The mistake is always Tiny's ("Something broke"), never the user's.
 * - Only "Got it, boss." assumes a relationship; the rest stay neutral for
 *   strangers.
 */

var pick = require('./pick');

// Lines containing a {placeholder} are filled by the exported function below.
var LISTS = {
    // A turn finished with nothing specific to say.
    done: [
        'As you wish.',
        'You got it!',
        'All set!',
        'There ya go.',
        'Done and done.',
        'Easy peasy.',
        'Sorted!',
        'Boom. Done.',
        'Nailed it.',
        'All yours.'
    ],
    // A note was saved or changed. The reply lands before cleanup finishes, so
    // nothing here claims more than "stored".
    noted: [
        'Noted!',
        'Got it, boss.',
        'Writing that down.',
        'Locked in.',
        'On it.',
        'Jotted!',
        'Yep, got that.',
        'Saved in my brain.',
        'Consider it remembered.',
        'Noted, don\'t worry.'
    ],
    // One note or reminder was removed. The counted "Deleted all N notes."
    // stays literal because it carries a number the list cannot.
    deleted: [
        'Gone!',
        'Poof. Gone.',
        'Wiped it.',
        'Nuked.',
        'Shredded.',
        'Erased!',
        'Off the list!',
        'Consider it gone.',
        'Deleted, no worries.',
        'Gone bye-bye.'
    ],
    // More than one tool or action in one request.
    multi: [
        'Whoa, one at a time.',
        'Easy there, one thing.',
        'One thing at a time.',
        'Slow down! One thing.',
        'Hmm, one at a time.',
        'Just one, please.',
        'One ask at a time.',
        'Too much, one thing.',
        'Patience! One thing.',
        'Let\'s do one thing first.'
    ],
    // A tool or the whole turn failed. Deliberately no exclamation marks.
    error: [
        'Hmm, not good.',
        'That didn\'t work.',
        'Yikes.',
        'Something broke.',
        'Oops, that failed.',
        'Hmm, that glitched.',
        'That went sideways.',
        'Well, that\'s not great.',
        'Yikes, that broke.',
        'Not good, sorry.'
    ],
    noTimers: [
        'No timers running.',
        'No timers going.',
        'Nothing ticking.',
        'No timers left.',
        'Timers: none.',
        'Zero timers running.',
        'Timer list: empty.',
        'No timers at all.',
        'Clock\'s clear.',
        'No timer is running.'
    ],
    noAlarms: [
        'No alarms set.',
        'No alarms scheduled.',
        'Alarms: none.',
        'Zero alarms set.',
        'No alarms waiting.',
        'Nothing set to ring.',
        'No alarms on the books.',
        'Alarm list: empty.',
        'No alarms at all.',
        'No alarms pending.'
    ],
    noNotes: [
        'You have no notes.',
        'No notes yet.',
        'Not a single note.',
        'Notes: none.',
        'Nothing noted yet.',
        'Your notes are empty.',
        'No notes in there.',
        'Zero notes so far.',
        'Note list: empty.',
        'No notes to show.'
    ],
    noReminders: [
        'You have no reminders.',
        'No reminders yet.',
        'Reminders: none.',
        'Nothing coming up.',
        'Zero reminders set.',
        'Nothing on the timeline.',
        'No reminders waiting.',
        'No reminders lined up.',
        'Reminder list: empty.',
        'No reminders at all.'
    ],
    noEvents: [
        'No upcoming events.',
        'Nothing on the schedule.',
        'Schedule\'s empty.',
        'No events coming up.',
        'Nothing scheduled yet.',
        'No events listed yet.',
        'Nothing on the calendar.',
        'Schedule: empty.',
        'No events found.',
        'Nothing ahead.'
    ],
    // What the user asked for, when nothing matched. The noun is the answer, so
    // it stays in most lines; the two that drop it still read as "nothing".
    noPlaces: [
        'No {what} nearby.',
        'No {what} around here.',
        'Nothing nearby, sorry.',
        'Zero {what} nearby.',
        'Can\'t find {what} near.',
        'No {what} close by.',
        'No {what} within reach.',
        'Didn\'t find any {what}.',
        'No {what} in range.',
        'Sorry, no {what} nearby.'
    ],
    // Shown while a tool runs. Half name the task, half just say "hang on".
    progress: [
        '{verb}...',
        'Doing it now.',
        '{verb}... hold on.',
        'Just a sec.',
        'Working on it.',
        '{verb}... one moment.',
        'Hang tight.',
        '{verb} now...',
        'Almost there.',
        'Give me a sec.'
    ]
};

function fill(line, values) {
    return String(line).replace(/\{(\w+)\}/g, function(match, key) {
        return values[key] == null ? match : values[key];
    });
}

exports.pick = function(kind, at) {
    return pick.byTimestamp(LISTS[kind] || LISTS.done, at);
};

// Any list, for callers that keep their own copy (field questions).
exports.pickFrom = function(list, at) {
    return pick.byTimestamp(list, at);
};

exports.done = function(at) {
    return exports.pick('done', at);
};

exports.noted = function(at) {
    return exports.pick('noted', at);
};

exports.deleted = function(at) {
    return exports.pick('deleted', at);
};

exports.multi = function(at) {
    return exports.pick('multi', at);
};

exports.error = function(at) {
    return exports.pick('error', at);
};

exports.noTimers = function(at) {
    return exports.pick('noTimers', at);
};

exports.noAlarms = function(at) {
    return exports.pick('noAlarms', at);
};

exports.noNotes = function(at) {
    return exports.pick('noNotes', at);
};

exports.noReminders = function(at) {
    return exports.pick('noReminders', at);
};

exports.noEvents = function(at) {
    return exports.pick('noEvents', at);
};

exports.noPlaces = function(what, at) {
    return fill(exports.pick('noPlaces', at), { what: what });
};

exports.progress = function(verb, at) {
    return fill(exports.pick('progress', at), { verb: verb });
};

exports.lists = LISTS;
