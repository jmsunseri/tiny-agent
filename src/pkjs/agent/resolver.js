/**
 * Pre-tool disambiguation.
 *
 * The router chooses a tool after this step. Clef decides whether the current
 * request contains a relative phrase (today, tomorrow, here) or a reference
 * (that, it, the game) that needs context. Clairic extracts the grounded
 * date, place, and reference. The chat model then writes a precise request,
 * a search query, and the previous turns that are actually needed.
 */

var cloudflare = require('./cloudflare');
var settings = require('./settings');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var extract = require('./extract');
var location = require('../location');
var log = require('./log');

var FACTS = {
    window: {
        type: 'text',
        instructions: 'Which relative time window does the user mean? Reply with one of: today, tomorrow, yesterday, tonight, this_week, now, none. Use today for "today" or an unspecified current day. Use tonight for this evening. Use none when there is no relative time.'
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
        instructions: 'The person, thing, or event the user refers to with words like that, it, the game, or the company, using the previous conversation. Leave empty if there is no reference.'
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
            instructions: 'Does the current request contain a relative or context-dependent phrase that must be resolved before choosing a tool? Answer yes for today, tomorrow, tonight, this week, here, that, it, or a named thing that depends on the previous turn. Answer no for a self-contained request with explicit dates, places, or names.'
        },
        needs_context: {
            type: 'noul',
            instructions: 'Does answering the current request require information from a previous turn? Answer yes for follow-ups, pronouns, "that", or a topic already discussed. Answer no for a new topic.'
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
        callback(null, {
            needed: needsResolution || needsContext,
            needsResolution: needsResolution,
            needsContext: needsContext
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
            window: timeWindow.build(kind, date, Date.now(), offset)
        });
    });
}

function section(text, name) {
    var marker = name + ':';
    var start = text.indexOf(marker);
    if (start === -1) {
        return '';
    }
    start += marker.length;
    var names = ['REQUEST:', 'QUERY:', 'CONTEXT:'];
    var end = text.length;
    for (var i = 0; i < names.length; i++) {
        if (names[i] === marker) {
            continue;
        }
        var index = text.indexOf('\n' + names[i], start);
        if (index !== -1 && index < end) {
            end = index;
        }
    }
    return text.slice(start, end).trim();
}

function rewrite(prompt, context, values, callback) {
    var system = [
        'You prepare a request before an agent chooses a tool.',
        'Read the recent conversation, the current local time and timezone, the user\'s location, and the resolved facts.',
        'Resolve relative or ambiguous language in the current request: today, tomorrow, tonight, this week become a time window; the window is a range of absolute instants, not one date. Here becomes the user\'s location; that, it, and the game become the specific thing from the conversation.',
        'Decide which previous turns are needed to understand the current request. Quote only those turns verbatim under CONTEXT. If none are needed, write NONE.',
        'Write the current request as one precise sentence under REQUEST. Mention the time window, not a single date.',
        'Write one web search query under QUERY. Include the window\'s dates, place, names, and qualifiers. If the window spans two dates, include both. If the request does not need a web search, write NONE.',
        'Do not answer the request. Do not add facts you cannot infer.',
        'Reply in exactly this format:',
        'REQUEST: <one sentence>',
        'QUERY: <search query or NONE>',
        'CONTEXT: <relevant previous turns or NONE>'
    ].join(' ');
    var factLines = [];
    if (values.window) {
        factLines.push('Resolved time window: ' + values.window.label + '.');
        factLines.push('Absolute window: ' + timeWindow.rangeText(values.window) + '.');
        factLines.push('Dates to search: ' + values.window.utcDates.join(' and ') + '.');
    }
    if (values.place) {
        factLines.push('Resolved place: ' + values.place);
    }
    if (values.reference) {
        factLines.push('Resolved reference: ' + values.reference);
    }
    var user = contextState(context, prompt) + (factLines.length ? '\n' + factLines.join('\n') : '');
    var messages = [{
        role: 'system',
        content: system
    }, {
        role: 'user',
        content: user
    }];
    cloudflare.chat(settings.getModelId(), messages, [], { effort: 'none' }, function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        var raw = String(response.text || '');
        var request = section(raw, 'REQUEST') || prompt;
        var query = section(raw, 'QUERY');
        var selected = section(raw, 'CONTEXT');
        if (query.toUpperCase() === 'NONE') {
            query = '';
        }
        if (selected.toUpperCase() === 'NONE') {
            selected = '';
        }
        callback(null, {
            prompt: request,
            query: query,
            context: selected,
            window: values.window || null
        });
    });
}

exports.resolve = function(prompt, recentMessages, callback) {
    var context = transcript(recentMessages || []);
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
            rewrite(prompt, context, values || {}, function(rewriteErr, resolved) {
                if (rewriteErr) {
                    callback(rewriteErr);
                    return;
                }
                resolved.needed = true;
                resolved.needsContext = signal.needsContext;
                log.info('resolver.result', resolved);
                callback(null, resolved);
            });
        });
    });
};

exports.detect = detect;
exports.facts = facts;
exports.rewrite = rewrite;
exports.section = section;
exports.transcript = transcript;
exports.contextState = contextState;
