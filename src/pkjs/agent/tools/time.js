/**
 * Local time tool. No network, no keys.
 */

var util = require('../util');

var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function formatTime(date) {
    var hours = date.getHours();
    var minutes = date.getMinutes();
    var suffix = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    if (hours === 0) {
        hours = 12;
    }
    return hours + ':' + util.pad(minutes) + ' ' + suffix;
}

function formatDate(date) {
    return DAYS[date.getDay()] + ', ' + MONTHS[date.getMonth()] + ' ' + date.getDate();
}

module.exports = {
    name: 'time',
    description: 'The current date and time on the watch.',
    criteria: 'The current clock time or date on the watch, or a follow-up asking for a time that was already discussed (for example "what time is that in Taipei?"). Use the current clock only when the user asks for the current time/date; use this for a referential time question too.',
    fields: null,
    required: [],
    requiresKeys: [],
    // A resolved place does not change what this tool answers, so a
    // preflight decision to use it cannot be reused for a place question.
    ignoresResolvedPlace: true,
    // "What time is that in Taipei?" is not a request for the watch's
    // clock: when the turn uses prior context, route it to chat instead,
    // where convert_time and the remembered time fact are available.
    chatWhenPrior: true,
    run: function(args, ctx, callback) {
        var now = new Date();
        callback({
            ok: true,
            text: 'It\'s ' + formatTime(now) + ' on ' + formatDate(now) + '.',
            data: {
                iso: now.toISOString(),
                time: formatTime(now),
                date: formatDate(now)
            }
        });
    },
    formatTime: formatTime,
    formatDate: formatDate
};