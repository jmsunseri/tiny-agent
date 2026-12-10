/**
 * Synthesis: rewrite one tool result into the answer the watch reads.
 *
 * The narrower sibling of the chat loop (chat-loop.js): a single result is
 * put to the model with convert_time as its only tool, absolute times are
 * localised before the model sees them, and a successful conversion
 * replaces the source snippet so the final pass cannot be pulled back to
 * the source date.
 */

var settings = require('./settings');
var history = require('./history');
var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var eventTime = require('./event-time');
var timeWindow = require('./time-window');
var promptState = require('./prompt-state');
var turnContext = require('./turn-context');
var log = require('./log');

// Snippets that contain an unambiguous instant can be compared with the
// user's local day without parsing any relative word. The model gets the
// result as a fact; it never does the arithmetic.
function absoluteTimeNote(tool, result) {
    var payload = JSON.stringify(promptState.synthesisPayload(tool, result));
    var times = eventTime.findAbsoluteTimes(payload);
    if (!times.length) {
        return '';
    }
    var now = Date.now();
    var offset = -(new Date()).getTimezoneOffset();
    var lines = [];
    for (var i = 0; i < times.length && lines.length < 4; i++) {
        var local = eventTime.formatLocal(times[i].timestamp, offset);
        var relative = eventTime.isSameLocalDay(times[i].timestamp, now, offset) ? 'today' : 'not today';
        lines.push('- ' + local + ', ' + relative);
    }
    return 'Absolute times:\n' + lines.join('\n');
}

function localizeResult(tool, result, offset) {
    var payload = promptState.synthesisPayload(tool, result);
    if (!payload || !payload.results) {
        return result;
    }
    var results = [];
    for (var i = 0; i < payload.results.length; i++) {
        var item = payload.results[i] || {};
        results.push({
            title: item.title || '',
            description: eventTime.localize(item.description || '', offset),
            url: item.url || '',
            extra_snippets: []
        });
    }
    var localized = {
        ok: result.ok,
        authoritative: result.authoritative,
        data: {},
        text: eventTime.localize(result.text || '', offset)
    };
    var data = result.data || {};
    for (var key in data) {
        if (Object.prototype.hasOwnProperty.call(data, key)) {
            localized.data[key] = data[key];
        }
    }
    localized.data.results = results;
    return localized;
}

function synthesize(ctx, tool, result, callback, options) {
    // Synthesis rewrites a tool result, so it uses the same low effort as the
    // normal chat path. Timezone conversion is a generic tool; the controller
    // decides whether to force it for this result.
    options = options || {};
    var offset = -(new Date()).getTimezoneOffset();
    var note = absoluteTimeNote(tool, result);
    var localized = localizeResult(tool, result, offset);
    var multiNeed = !!(ctx.factPlan && ctx.factPlan.needs.length > 1);
    var authoritative = !!result.authoritative && !multiNeed;
    var prior = authoritative || ctx.relevantContext ? [] : promptState.priorExchange();
    var usePrior = authoritative || ctx.relevantContext ? false : ctx.usePrior;
    var messages = promptState.synthesisMessages(ctx.resolvedPrompt || ctx.prompt, tool, localized, prior, usePrior,
        authoritative ? '' : ctx.relevantContext);
    if (authoritative) {
        messages[0].content += ' The tool result is the authoritative current answer. Ignore any earlier answer that contradicts it.';
    }
    // Event mode travels on the tool result that detected it; the ctx read
    // is a legacy fallback for callers that still set it there.
    var eventMode = !!(result && result.data && result.data.eventMode) || !!ctx.eventMode;
    if (ctx.timeWindow && !(eventMode && ctx.timeWindow.kind === 'next')) {
        messages[0].content += ' Time window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ').';
    } else if (eventMode && ctx.timeWindow && ctx.timeWindow.kind === 'next') {
        messages[0].content += ' This is the next upcoming event; it may be more than 30 days away.';
    }
    if (ctx.resolvedFacts) {
        if (ctx.resolvedFacts.reference) {
            messages[0].content += ' Resolved reference: ' + ctx.resolvedFacts.reference + '.';
        }
        if (ctx.resolvedFacts.topic) {
            messages[0].content += ' Resolved topic: ' + ctx.resolvedFacts.topic + '.';
        }
        if (ctx.resolvedFacts.attribute) {
            messages[0].content += ' Resolved attribute: ' + ctx.resolvedFacts.attribute + '.';
        }
        if (ctx.resolvedFacts.compareTo) {
            messages[0].content += ' Compared with: ' + ctx.resolvedFacts.compareTo + '.';
        }
        if (ctx.resolvedFacts.priorValue) {
            messages[0].content += ' Previous value: ' + ctx.resolvedFacts.priorValue + '.';
        }
        if (multiNeed) {
            messages[0].content += ' This answer needs more than one fact. State the value for each side, and the difference or ratio when the values are numeric.';
        }
    }
    if (note) {
        log.info('synthesis.absolute', { note: note });
        messages[messages.length - 1].content =
            note + '\n' + messages[messages.length - 1].content;
    }
    var questionIndex = messages.length - 1;
    function step(round, allowTools) {
        if (turnContext.cancelled(callback)) {
            return;
        }
        allowTools = allowTools !== false;
        var forceTool = round === 0 && !note && options.forceTool;
        var toolChoice = forceTool ? 'required' : 'auto';
        var schemas = allowTools ? [timeConvert.tool] : [];
        cloudflare.chat(settings.getModelId(), messages, schemas, {
            effort: 'low',
            toolChoice: toolChoice
        }, function(err, response) {
            if (turnContext.cancelled(callback)) {
                return;
            }
            if (err) {
                callback(err);
                return;
            }
            var calls = response.toolCalls || [];
            log.info('synthesis.response', {
                round: round,
                text: response.text || '',
                toolCalls: calls
            });
            if (calls.length && allowTools && round < 2) {
                // convert_time conversions are synchronous and independent,
                // so run every call returned instead of dropping extras.
                var convertOutcome = null;
                for (var callIndex = 0; callIndex < calls.length; callIndex++) {
                    var outcome = timeConvert.runCall(calls[callIndex], messages, {
                    logEvent: 'synthesis.convert',
                    after: function(converted, convertArgs) {
                        if (converted.ok && convertArgs.time && convertArgs.from) {
                            history.setTimeFact({
                                time: convertArgs.time,
                                zone: convertArgs.from,
                                local: converted.text
                            });
                        }
                        if (converted.ok) {
                            // The converted local date and time are now authoritative.
                            // Present them as the tool result for the final pass and
                            // drop the source snippet: its source date ("Sunday,
                            // November 29th") is the main thing that makes a small
                            // model answer "yesterday" after converting the same event
                            // to today in the user's timezone.
                            messages[questionIndex].content =
                                'Question: ' + (ctx.resolvedPrompt || ctx.prompt) +
                                '\nTool: ' + tool.name +
                                '\nResult: ' + JSON.stringify({
                                    results: [{
                                        title: 'Event start time',
                                        description: converted.text + ' (' + converted.relative + '). The event starts at this local time.'
                                    }]
                                });
                        }
                        return false;
                    }
                    });
                    if (outcome) {
                        convertOutcome = outcome;
                    }
                    if (outcome === 'finished') {
                        break;
                    }
                }
                if (convertOutcome === 'finished') {
                    return;
                }
                if (convertOutcome === 'continue') {
                    step(round + 1, false);
                    return;
                }
            }
            if (response.truncated) {
                log.warn('synthesis.truncated', {
                    tool: tool.name,
                    finishReason: response.finishReason,
                    retried: response.retried
                });
            }
            callback(null, eventTime.localize(response.text || '', offset));
        });
    }
    step(0, true);
}

exports.synthesize = synthesize;
