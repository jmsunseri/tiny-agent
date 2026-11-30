/**
 * Pre-tool disambiguation without a generation call.
 *
 * Clef decides whether the request needs a resolved window or prior context.
 * Clairic extracts the grounded window, date, place, reference and topic.
 * time-window.js turns the window into absolute UTC instants. The engine
 * builds date-specific search queries from the reference and topic, so no
 * chat model is needed before the tool runs.
 */

var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var extract = require('./extract');
var location = require('../location');
var log = require('./log');

var FACTS = {
    window: {
        type: 'text',
        instructions: 'Which relative time window does the user mean? Reply with one of: today, tomorrow, yesterday, tonight, this_week, next, now, none. Use today for "today" or an unspecified current day. Use next for "the next ..." or "the next event"; it means the first event after now. Use none when there is no relative time.'
    },
    date: {
        type: 'date',
        instructions: 'An explicit date the user names, if any. Leave empty when the date comes from a relative word like today or tomorrow.'
    },
    place: {
        type: 'text',
        instructions: 'The place the user means, resolving "here" using the user location. Leave empty if no place is needed.'
    },
    reference: {
        type: 'text',
        instructions: 'The person, thing, or event the user refers to, using the previous conversation. Leave empty if there is no reference.'
    },
    topic: {
        type: 'text',
        instructions: 'The key noun or object the user asks about, using a word from the request.'
    }
};

function transcript(messages) {
    var lines = [];
    for (var i = 0; i < messages.length; i++) {
        var message = messages[i];
        lines.push((message.role === 'user' ? 'User' : 'Assistant') + ': ' + message.content);
    }
    return lines.join('\n');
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

function contextState(context, prompt) {
    var parts = [];
    if (context) {
        parts.push('Recent conversation:');
        parts.push(context);
        parts.push('');
    }
    parts.push('Current local time: ' + timeConvert.localNow() + '.');
    parts.push(locationLine());
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

function detect(prompt, context, callback) {
    var questions = {
        needs_resolution: {
            type: 'noul',
            instructions: 'Does the current request contain a relative or context-dependent phrase that must be resolved before choosing a tool? Answer yes for today, tomorrow, tonight, this week, next, here, that, it, or a named thing that depends on the previous turn. Answer no for a self-contained request with explicit dates, places, or names.'
        },
        needs_context: {
            type: 'noul',
            instructions: 'Does answering the current request require information from a previous turn? Answer yes for follow-ups, pronouns, "that", or a topic already discussed. Answer no for a new topic.'
        },
        target: {
            type: 'choice',
            instructions: 'What kind of value does the user need from the result?',
            criteria: {
                time: 'When something happens, whether it happens at a time, or when it starts.',
                value: 'A number, price, measurement, name, or other specific value.',
                news: 'News or an update about the thing.',
                other: 'Anything else.'
            }
        },
        polar: {
            type: 'noul',
            instructions: 'Is the current request a yes/no question? Answer yes for questions like "Did they have a game today?", "Is the store open?", or "Will it rain?". Answer no for questions that ask for a value, a time, or an explanation.'
        }
    };
    cloudflare.clef(contextState(context, prompt), questions, function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        var answers = response.answers || {};
        var resolution = answers.needs_resolution || {};
        var contextAnswer = answers.needs_context || {};
        var needsResolution = typeof resolution.noul === 'number' ? resolution.noul >= 0.5 : false;
        var needsContext = typeof contextAnswer.noul === 'number' ? contextAnswer.noul >= 0.5 : false;
        var targetAnswer = answers.target || {};
        var polarAnswer = answers.polar || {};
        callback(null, {
            needed: needsResolution || needsContext,
            needsResolution: needsResolution,
            needsContext: needsContext,
            target: targetAnswer.choice || 'other',
            polar: typeof polarAnswer.noul === 'number' ? polarAnswer.noul >= 0.5 : false
        });
    });
}

function facts(prompt, context, callback) {
    cloudflare.clairic(contextState(context, prompt), FACTS, extract.referenceDate(), function(err, result) {
        if (err) {
            callback(null, {});
            return;
        }
        var answers = result.answers || {};
        var offset = -(new Date()).getTimezoneOffset();
        var date = answers.date && answers.date.value;
        var kind = answers.window && answers.window.value;
        callback(null, {
            date: date,
            place: answers.place && answers.place.value,
            reference: answers.reference && answers.reference.value,
            topic: answers.topic && answers.topic.value,
            window: timeWindow.build(kind, date, Date.now(), offset)
        });
    });
}

function queryBase(values, prompt, target) {
    var base = '';
    if (values.reference) {
        base = values.reference;
    }
    if (values.topic && String(values.topic).toLowerCase() !== String(values.reference || '').toLowerCase()) {
        base += (base ? ' ' : '') + values.topic;
    }
    if (!base) {
        base = prompt;
    }
    if (target === 'time' && values.reference) {
        base += ' start time';
    }
    return base;
}

function selectContext(reference, messages) {
    var needle = String(reference || '').toLowerCase();
    if (needle) {
        for (var i = messages.length - 1; i >= 0; i--) {
            var text = String(messages[i].content || '').toLowerCase();
            if (text.indexOf(needle) !== -1) {
                var start = Math.max(0, i - 1);
                return transcript(messages.slice(start, i + 1));
            }
        }
    }
    return transcript(messages.slice(-2));
}

exports.resolve = function(prompt, recentMessages, callback) {
    var messages = recentMessages || [];
    var context = transcript(messages);
    detect(prompt, context, function(err, signal) {
        if (err) {
            callback(err);
            return;
        }
        if (!signal.needed) {
            callback(null, { needed: false, needsContext: false });
            return;
        }
        facts(prompt, context, function(factErr, values) {
            var base = queryBase(values || {}, prompt, signal.target);
            var selected = signal.needsContext ? selectContext(values.reference, messages) : '';
            var result = {
                needed: true,
                needsContext: signal.needsContext,
                prompt: prompt,
                queryBase: base,
                queries: timeWindow.queries(base, values.window),
                window: values.window || null,
                context: selected,
                reference: values.reference || '',
                topic: values.topic || '',
                place: values.place || '',
                targetKind: signal.target,
                polar: signal.polar
            };
            log.info('resolver.result', result);
            callback(null, result);
        });
    });
};

exports.detect = detect;
exports.facts = facts;
exports.queryBase = queryBase;
exports.selectContext = selectContext;
exports.transcript = transcript;
exports.contextState = contextState;
