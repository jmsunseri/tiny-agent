/**
 * Short canned replies, picked from a list by the millisecond clock.
 *
 * Each list is written to fit a watch screen: the longest line is 25
 * characters, so it wraps at most once on Emery. All five lists hold ten
 * entries, which means a reply lands on the timestamp's last digit, but the
 * picker works with any length (see pick.js).
 *
 * Style rules that the lists follow:
 * - Success replies may be warm ("All set!", "Nailed it."); failures never are.
 *   A cheerful line after a broken turn reads as mocking.
 * - The mistake is always Tiny's ("Something broke"), never the user's.
 * - Only "Got it, boss." assumes a relationship; the rest stay neutral for
 *   strangers.
 */

var pick = require('./pick');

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
    ]
};

exports.pick = function(kind, at) {
    return pick.byTimestamp(LISTS[kind] || LISTS.done, at);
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

exports.lists = LISTS;
