/**
 * The open-ended chat loop.
 *
 * Used when no single tool answers the turn: the model may call tools over
 * several rounds, deterministic tools can finish early, and convert_time
 * calls are run locally. Synthesis (synthesis.js) is the narrower sibling:
 * one tool result rewritten into an answer, with convert_time as its only
 * tool. Both loops share the convert_time runner in time-convert.js.
 */

var settings = require('./settings');
var history = require('./history');
var templates = require('./templates');
var tools = require('./tools');
var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var text = require('./text');
var promptState = require('./prompt-state');
var turnContext = require('./turn-context');
var log = require('./log');

var MAX_CHAT_ROUNDS = 10;

function runChat(ctx, options, callback) {
    options = options || {};
    var prompt = promptState.systemPrompt(ctx);
    if (ctx.relevantContext) {
        prompt += ' Relevant previous conversation: ' + ctx.relevantContext;
    }
    if (ctx.resolvedPrompt && ctx.resolvedPrompt !== ctx.prompt) {
        prompt += ' Resolved request: ' + ctx.resolvedPrompt;
    }
    if (options.timeFollowup) {
        var offset = promptState.offsetLabel(new Date());
        prompt += ' This is a follow-up about a time you already gave. If the previous answer names a source time and timezone, convert from that source time. If it only gives a local time, that time is already in the user\'s local timezone (' + offset + '); if the named place is in the same timezone, repeat it unchanged. Never answer with the current clock time.';
    }
    var messages = [{ role: 'system', content: prompt }].concat(promptState.chatHistory(ctx));
    var schemas = tools.chatTools().concat([timeConvert.tool]);
    var model = settings.getModelId();
    // Every call signature seen this turn, not just the previous one: an
    // A->B->A loop never repeats back-to-back, so comparing only with the
    // last call let it run to the round cap. Argument keys are sorted so
    // the signature does not depend on the model's key order. Running the
    // same tool with the same arguments twice cannot add information, so
    // a repeat forces a final answer from the results already gathered.
    var seenCalls = {};

    function signatureOf(call) {
        var args = call.arguments || {};
        var keys = Object.keys(args).sort();
        var parts = [];
        for (var i = 0; i < keys.length; i++) {
            parts.push(keys[i] + '=' + JSON.stringify(args[keys[i]]));
        }
        return call.name + ' ' + parts.join(' ');
    }

    function forceFinalAnswer(round) {
        messages.push({
            role: 'user',
            content: 'Answer the question from the tool results already above. Do not call another tool.'
        });
        cloudflare.chat(model, messages, [], { effort: 'low' }, function(finalErr, finalResponse) {
            if (turnContext.cancelled(callback)) {
                return;
            }
            if (finalErr || !finalResponse || !finalResponse.text) {
                callback(null, 'I could not find an answer.');
                return;
            }
            var finalText = finalResponse.text;
            if (turnContext.looksLikeToolPayload(finalText)) {
                log.warn('chat.json-reply', { round: round });
                finalText = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
            }
            callback(null, finalText);
        });
    }

    // parallel_tool_calls is false, so a batch should not arrive; if a
    // model returns several calls anyway, run every one in order instead
    // of silently dropping all but the first. Early-finish templates and
    // the convert_time shortcut keep their single-call path below.
    function runCalls(calls, index, round) {
        if (turnContext.cancelled(callback)) {
            return;
        }
        if (index >= calls.length) {
            step(round + 1);
            return;
        }
        var call = calls[index];
        var args = call.arguments || {};
        log.info('chat.tool', { round: round, call: call });
        var convertOutcome = timeConvert.runCall(call, messages, {
            logEvent: 'chat.convert',
            before: options.timeFollowup ? function(convertArgs) {
                var fact = history.getTimeFact();
                if (fact && fact.time && fact.zone) {
                    convertArgs.time = fact.time;
                    convertArgs.from = fact.zone;
                    if (fact.date) {
                        convertArgs.date = fact.date;
                    }
                }
            } : null
        });
        if (convertOutcome) {
            runCalls(calls, index + 1, round);
            return;
        }
        messages.push({
            role: 'assistant',
            content: JSON.stringify({ name: call.name, arguments: args })
        });
        tools.execute(call.name, args, ctx, function(result) {
            if (turnContext.cancelled(callback)) {
                return;
            }
            var payload = result.ok ?
                (result.data || { text: result.text || '' }) :
                { error: result.error || 'Tool failed.' };
            messages.push({
                role: 'tool',
                content: JSON.stringify(payload)
            });
            runCalls(calls, index + 1, round);
        });
    }

    function step(round) {
        if (turnContext.cancelled(callback)) {
            return;
        }
        if (round >= MAX_CHAT_ROUNDS) {
            callback(null, 'I couldn\'t finish that. Try asking in a simpler way.');
            return;
        }
        var toolChoice = options.timeFollowup && round === 0 ? 'required' : 'auto';
        cloudflare.chat(model, messages, schemas, {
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
            if (response.toolCalls && response.toolCalls.length) {
                var calls = response.toolCalls;
                if (calls.length > 1) {
                    log.warn('chat.parallel-calls', { round: round, count: calls.length });
                }
                var repeat = null;
                var seenIndex;
                for (seenIndex = 0; seenIndex < calls.length; seenIndex++) {
                    if (seenCalls[signatureOf(calls[seenIndex])]) {
                        repeat = calls[seenIndex];
                        break;
                    }
                }
                if (repeat) {
                    log.warn('chat.repeat', { round: round, call: repeat });
                    forceFinalAnswer(round);
                    return;
                }
                for (seenIndex = 0; seenIndex < calls.length; seenIndex++) {
                    seenCalls[signatureOf(calls[seenIndex])] = true;
                }
                if (calls.length > 1) {
                    runCalls(calls, 0, round);
                    return;
                }
                var call = calls[0];
                var args = call.arguments || {};
                log.info('chat.tool', { round: round, call: call });
                var convertOutcome = timeConvert.runCall(call, messages, {
                    logEvent: 'chat.convert',
                    before: options.timeFollowup ? function(convertArgs) {
                        var fact = history.getTimeFact();
                        if (fact && fact.time && fact.zone) {
                            convertArgs.time = fact.time;
                            convertArgs.from = fact.zone;
                            if (fact.date) {
                                convertArgs.date = fact.date;
                            }
                        }
                    } : null,
                    after: function(converted) {
                        if (options.timeFollowup && converted.ok) {
                            // The conversion result is the answer to a referential
                            // time question. Returning it here is deterministic and
                            // avoids a second model pass that sometimes recomputes
                            // the wrong zone.
                            callback(null, 'That is ' + text.withoutOffset(converted.text) + '.');
                            return true;
                        }
                        return false;
                    }
                });
                if (convertOutcome === 'finished') {
                    return;
                }
                if (convertOutcome === 'continue') {
                    step(round + 1);
                    return;
                }
                messages.push({
                    role: 'assistant',
                    content: JSON.stringify({ name: call.name, arguments: args })
                });
                var tool = tools.get(call.name);
                if (turnContext.cancelled(callback)) {
                    return;
                }
                tools.execute(call.name, args, ctx, function(result) {
                    if (turnContext.cancelled(callback)) {
                        return;
                    }
                    // Some tools have a deterministic acknowledgement that is
                    // already the complete reply. Use it even when the router
                    // explicitly chose chat, instead of spending another model
                    // call to say "Noted" or "Deleted".
                    var earlyFinish = options.allowEarlyFinish ||
                        !!(tool && tool.earlyFinishOnSuccess);
                    if (earlyFinish && result.ok && tool && !tool.alwaysSynthesis) {
                        var reply = templates.forTool(call.name, args, result, ctx);
                        turnContext.finish(reply.text, callback, reply.attribution);
                        return;
                    }
                    var payload = result.ok ?
                        (result.data || { text: result.text || '' }) :
                        { error: result.error || 'Tool failed.' };
                    messages.push({
                        role: 'tool',
                        content: JSON.stringify(payload)
                    });
                    step(round + 1);
                });
                return;
            }
            if (options.timeFollowup) {
                var stored = history.getTimeFact();
                if (stored && stored.local) {
                    callback(null, 'That is ' + text.withoutOffset(stored.local) + '.');
                    return;
                }
            }
            var replyText = response.text || '';
            if (!replyText && response.truncated) {
                log.warn('chat.truncated', {
                    finishReason: response.finishReason,
                    retried: response.retried
                });
            }
            if (!replyText) {
                replyText = 'I\'m not sure how to answer that.';
            }
            if (turnContext.looksLikeToolPayload(replyText)) {
                log.warn('chat.json-reply', { round: round });
                replyText = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
            }
            callback(null, replyText);
        });
    }

    step(0);
}

exports.runChat = runChat;
exports.MAX_CHAT_ROUNDS = MAX_CHAT_ROUNDS;
