/**
 * Deterministic timezone conversion for synthesis.
 *
 * The chat model is good at picking the time out of a snippet but unreliable
 * at doing the arithmetic. This tool converts a clock time from one timezone
 * to another using fixed offsets and the US daylight-saving rule.
 */

var log = require('./log');
var util = require('./util');

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];



function firstSunday(year, month) {
    var weekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return weekday === 0 ? 1 : 8 - weekday;
}

function secondSunday(year, month) {
    return firstSunday(year, month) + 7;
}

// US daylight saving: second Sunday in March through the first Sunday in
// November. Enough for the ET/CT/MT/PT abbreviations the model is likely to
// use; explicit EST/EDT/CST/CDT/etc. bypass this.
function isUsDst(date) {
    var year = date.getUTCFullYear();
    var month = date.getUTCMonth();
    var day = date.getUTCDate();
    if (month > 2 && month < 10) {
        return true;
    }
    if (month < 2 || month > 10) {
        return false;
    }
    if (month === 2) {
        return day >= secondSunday(year, month);
    }
    return day < firstSunday(year, month);
}

function parseOffset(value, date) {
    var text = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!text) {
        return null;
    }
    var fixed = {
        UTC: 0, GMT: 0, Z: 0,
        EST: -300, EDT: -240,
        CST: -360, CDT: -300,
        MST: -420, MDT: -360,
        PST: -480, PDT: -420
    };
    if (Object.prototype.hasOwnProperty.call(fixed, text)) {
        return fixed[text];
    }
    var named = {
        ET: -300, EASTERN: -300, EASTERNTIME: -300,
        CT: -360, CENTRAL: -360, CENTRALTIME: -360,
        MT: -420, MOUNTAIN: -420, MOUNTAINTIME: -420,
        PT: -480, PACIFIC: -480, PACIFICTIME: -480
    };
    if (Object.prototype.hasOwnProperty.call(named, text)) {
        return named[text] + (isUsDst(date) ? 60 : 0);
    }
    var match = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(text);
    if (match) {
        var minutes = Number(match[2]) * 60 + Number(match[3] || 0);
        return match[1] === '-' ? -minutes : minutes;
    }
    return null;
}

function parseDate(value) {
    var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) {
        return null;
    }
    return {
        year: Number(match[1]),
        month: Number(match[2]) - 1,
        day: Number(match[3])
    };
}

function parseTime(value) {
    var match = /^\s*(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*$/i.exec(String(value || ''));
    if (!match) {
        return null;
    }
    var hours = Number(match[1]);
    var minutes = Number(match[2] || 0);
    var suffix = String(match[4] || '').toLowerCase().replace(/\./g, '');
    if (suffix === 'pm' && hours < 12) {
        hours += 12;
    } else if (suffix === 'am' && hours === 12) {
        hours = 0;
    }
    if (hours > 23 || minutes > 59) {
        return null;
    }
    return { hours: hours, minutes: minutes };
}



function convert(args) {
    args = args || {};
    var time = parseTime(args.time);
    if (!time) {
        return { ok: false, error: 'Could not read the time. Use a value like "1:00 PM".' };
    }
    var now = new Date();
    var date = parseDate(args.date);
    var reference = date ?
        new Date(Date.UTC(date.year, date.month, date.day, 12)) :
        now;
    var sourceOffset = parseOffset(args.from, reference);
    if (sourceOffset === null) {
        return { ok: false, error: 'Unknown source timezone. Use ET, CT, MT, PT, UTC or an offset like -05:00.' };
    }
    if (!date) {
        var sourceNow = util.localParts(now.getTime(), sourceOffset);
        date = { year: sourceNow.year, month: sourceNow.month, day: sourceNow.day };
    }
    var targetValue = args.to;
    var targetOffset = targetValue && !/your time|local/i.test(String(targetValue)) ?
        parseOffset(targetValue, reference) : -now.getTimezoneOffset();
    if (targetOffset === null) {
        return { ok: false, error: 'Unknown target timezone. Use ET, CT, MT, PT, UTC or an offset like +08:00.' };
    }
    var utcMs = Date.UTC(date.year, date.month, date.day, time.hours, time.minutes) -
        sourceOffset * 60000;
    var target = util.localParts(utcMs, targetOffset);
    var text = DAYS[target.weekday] + ', ' + MONTHS[target.month] + ' ' + target.day +
        ' at ' + util.clockLabel(target.hours, target.minutes) + ' (' + util.offsetLabel(targetOffset) + ')';
    var targetNow = util.localParts(now.getTime(), targetOffset);
    var difference = Math.round((Date.UTC(target.year, target.month, target.day) -
        Date.UTC(targetNow.year, targetNow.month, targetNow.day)) / 86400000);
    var relative = difference === 0 ? 'today' :
        difference === 1 ? 'tomorrow' :
        difference === -1 ? 'yesterday' :
        difference > 1 ? 'in ' + difference + ' days' :
        Math.abs(difference) + ' days ago';
    return {
        ok: true,
        timestamp: utcMs,
        time: util.pad(target.hours) + ':' + util.pad(target.minutes),
        date: target.year + '-' + util.pad(target.month + 1) + '-' + util.pad(target.day),
        offset: util.offsetLabel(targetOffset),
        relative: relative,
        isToday: difference === 0,
        text: text
    };
}

// Run one convert_time tool call inside a model loop (chat or synthesis).
// The loops differ only in policy around the conversion, so the conversion
// itself, its log line, and the assistant/tool messages it adds to the
// conversation live here once. `hooks.before(args)` may rewrite the
// arguments in place (the time-followup fact override); `hooks.after(
// converted, args)` returning true means the caller has already replied
// and the loop must stop instead of stepping. Returns 'finished',
// 'continue', or null when `call` is not a convert_time call.
function runCall(call, messages, hooks) {
    if (!call || call.name !== 'convert_time') {
        return null;
    }
    hooks = hooks || {};
    var args = call.arguments || {};
    if (hooks.before) {
        hooks.before(args);
    }
    var converted = convert(args);
    log.info(hooks.logEvent || 'convert_time', { call: args, result: converted });
    if (hooks.after && hooks.after(converted, args)) {
        return 'finished';
    }
    messages.push({
        role: 'assistant',
        content: JSON.stringify({ name: call.name, arguments: args })
    });
    messages.push({
        role: 'tool',
        content: JSON.stringify(converted)
    });
    return 'continue';
}

function localNow() {
    var now = new Date();
    var offset = -now.getTimezoneOffset();
    var parts = util.localParts(now.getTime(), offset);
    return DAYS[parts.weekday] + ', ' + MONTHS[parts.month] + ' ' + parts.day +
        ' at ' + util.clockLabel(parts.hours, parts.minutes) + ' (' + util.offsetLabel(offset) + ')';
}

exports.convert = convert;
exports.runCall = runCall;
exports.localNow = localNow;
exports.tool = {
    type: 'function',
    function: {
        name: 'convert_time',
        description: 'Convert a clock time from one timezone to another. Use this instead of doing timezone math yourself.',
        parameters: {
            type: 'object',
            properties: {
                time: {
                    type: 'string',
                    description: 'Clock time, for example "1:00 PM".'
                },
                from: {
                    type: 'string',
                    description: 'Source timezone: ET, CT, MT, PT, Pacific, Eastern, Central, Mountain, UTC, or an offset like -05:00.'
                },
                to: {
                    type: 'string',
                    description: 'Target timezone: ET, CT, MT, PT, Pacific, Eastern, Central, Mountain, UTC, or an offset like +08:00.'
                }
            },
            required: ['time', 'from', 'to']
        }
    }
};
