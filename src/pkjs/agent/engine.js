/**
 * The on-phone agent loop.
 *
 * Fast path: the router picks a tool, the extractor fills its arguments, the
 * phone runs the tool, and a deterministic template answers. The chat model is
 * used only for open-ended, ambiguous, or synthesis requests. Mixed-tool
 * requests fail fast with a short refusal.
 */

var settings = require('./settings');
var history = require('./history');
var router = require('./router');
var extract = require('./extract');
var templates = require('./templates');
var replies = require('./replies');
var tools = require('./tools');
var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var eventTime = require('./event-time');
var text = require('./text');
var timeWindow = require('./time-window');
var controller = require('./controller');
var factCheck = require('./fact-check');
var webResult = require('./web-result');
var resolver = require('./resolver');
var log = require('./log');
var location = require('../location');

var MAX_CHAT_ROUNDS = 10;
var MAX_TEXT = 700;
// Workers AI has two different 429s. 3036 is the daily allowance: it resets
// at 00:00 UTC and retrying before then cannot work. 3040 is a temporary lack
// of GPU capacity, where a retry can work. The old single message told the
// user to "wait a moment" for both, which is wrong for the daily allowance.
function clockText(date) {
    var hours = date.getHours();
    var minutes = date.getMinutes();
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (hour === 0) {
        hour = 12;
    }
    return hour + ':' + pad(minutes) + ' ' + suffix;
}

function untilText(resetAt) {
    var minutes = Math.max(0, Math.ceil((resetAt - Date.now()) / 60000));
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    if (hours && rest) {
        return hours + 'h ' + rest + 'm';
    }
    if (hours) {
        return hours + 'h';
    }
    return rest + 'm';
}

function rateLimitReply(err) {
    if (err && err.code === 'cloudflare-quota') {
        var resetAt = err.resetAt || Date.now();
        return 'Today\'s free Workers AI allowance is used up. It resets at ' +
            clockText(new Date(resetAt)) + ' (in ' + untilText(resetAt) + ').';
    }
    if (err && err.code === 'cloudflare-capacity') {
        return 'Cloudflare is briefly out of capacity. Try again in a few seconds.';
    }
    if (err && err.retryAfter) {
        return 'Cloudflare is rate limiting me. Try again in ' + err.retryAfter + ' seconds.';
    }
    return 'Cloudflare is rate limiting me. Try again in a minute.';
}

function truncate(value, limit) {
    var cleaned = text.clean(value);
    if (cleaned.length > (limit || MAX_TEXT)) {
        cleaned = cleaned.substring(0, (limit || MAX_TEXT) - 3) + '...';
    }
    return cleaned;
}

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function offsetLabel(date) {
    var offset = -date.getTimezoneOffset();
    var sign = offset >= 0 ? '+' : '-';
    var absolute = Math.abs(offset);
    return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

// ISO-style local time with the offset in +HH:MM notation at the end, so the
// model can tell both what time it is for the user and how far they are from
// UTC without a separate minutes-east-of-UTC value.
function formatLocalTime(date) {
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) +
        offsetLabel(date);
}

function nowSentence() {
    return formatLocalTime(new Date());
}

function buildState(prompt, priorContext, locationError) {
    var parts = [];
    if (priorContext) {
        parts.push('Previous conversation:');
        parts.push(priorContext);
        parts.push('');
    }
    parts.push('Current local time: ' + nowSentence());
    parts.push('Preferred units: ' + (settings.getUnits() || 'not specified'));
    if (location.isReady()) {
        parts.push('Location available: yes');
    } else if (locationError) {
        parts.push('The phone could not provide a position: ' + (locationError.message || locationError));
    } else {
        parts.push('Location available: no');
    }
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

// The router, extractor and synthesis all need the same resolved facts, but
// they do not all need the same conversation. Build the state with the
// context each stage is allowed to see.
function buildTurnState(prompt, priorContext, ctx) {
    var state = buildState(prompt, priorContext, ctx.locationError);
    if (ctx.timeWindow) {
        state += '\nTime window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ').';
    }
    if (ctx.resolvedFacts) {
        if (ctx.resolvedFacts.reference) {
            state += '\nResolved reference: ' + ctx.resolvedFacts.reference + '.';
        }
        if (ctx.resolvedFacts.topic) {
            state += '\nResolved topic: ' + ctx.resolvedFacts.topic + '.';
        }
        if (ctx.resolvedFacts.attribute) {
            state += '\nResolved attribute: ' + ctx.resolvedFacts.attribute + '.';
        }
        if (ctx.resolvedFacts.compareTo) {
            state += '\nCompared with: ' + ctx.resolvedFacts.compareTo + '.';
        }
        if (ctx.resolvedFacts.priorValue) {
            state += '\nPrevious value: ' + ctx.resolvedFacts.priorValue + '.';
        }
        if (ctx.resolvedFacts.place) {
            state += '\nResolved place: ' + ctx.resolvedFacts.place + '.';
        }
    }
    return state;
}

function systemPrompt(ctx) {
    var parts = [];
    parts.push('You are Tiny, a helpful assistant running on a Pebble smartwatch.');
    parts.push('The user\'s text is transcribed from voice input.');
    parts.push('Be extremely brief: at most 60 words, no markdown, no lists.');
    parts.push('Use the provided tools when they are needed. Never claim to have set a timer, alarm, or reminder unless you called the relevant tool.');
    parts.push('A bare place name or a short follow-up naming a place continues the current topic; do not call the weather tool unless the user asks about weather, current conditions, temperature, rain, or what to wear.');
    parts.push('Never say "Noted" unless the save_note or update_note tool actually ran; the app sends the acknowledgement itself. Never say "Deleted" unless the delete_note tool actually ran. Never read a note back unless the user asked to hear it.');
    parts.push('Alarms, timers, and reminders are different things; use the matching tool.');
    parts.push('Current local time: ' + nowSentence() + '.');
    parts.push('Times you gave earlier are already in the user\'s local timezone. A question about an earlier time refers to that time, not to the current clock. If the user names a place in the user\'s timezone, the time does not change.');
    parts.push('Preferred units: ' + (ctx.units || 'not specified') + '.');
    if (ctx.language) {
        parts.push('Respond in the language for the locale ' + ctx.language + '.');
    } else {
        parts.push('Respond in the user\'s language.');
    }
    if (location.isReady()) {
        parts.push('The user has shared their location.');
    } else if (ctx.locationError) {
        parts.push('The phone could not get a position: ' + (ctx.locationError.message || ctx.locationError) + '.');
    } else {
        parts.push('No position is available yet.');
    }
    return parts.join(' ');
}

var SYNTHESIS_PROMPT = 'You answer a question using the tool result provided. Use the previous exchange only when the current question clearly refers back to it. If the current question starts a new topic, ignore the previous exchange completely, including any earlier request to save or remember something. Do not offer to save a note unless the current question asks for one. Be brief: at most 50 words, no markdown, and do not repeat the question or the same fact twice. Do not mention JSON or tool names. If the result contains a clear value, lead with it; the tool result is the current source of truth, so use it even if an earlier answer contradicts it. The user\'s local time is given above. Absolute times, when present, are already converted to the user\'s timezone. Always answer in the user\'s local time; do not mention UTC, GMT, ISO timestamps, or raw offsets. If the event time is earlier than the current local time, use the past tense. A result with a named timezone such as Pacific, Eastern, Central, Mountain, ET, CT, MT, or PT must be converted with convert_time before answering. Answer in the same language as the question.';

function synthesisPayload(tool, result) {
    // A tool may narrow what the synthesis model sees. The raw tool result is
    // still logged and used by templates; only the LLM gets the projection.
    if (tool.synthesisData) {
        return tool.synthesisData(result);
    }
    return result.data || result.text || result;
}

// The fast path used to answer follow-ups with no conversation at all, so
// "is that taller than Denali?" had no referent. The router sends three of
// five such follow-ups here, so the previous exchange is now included. The
// current user prompt was appended at the start of the turn, hence the pop.
function priorExchange() {
    var recent = history.recentMessages(3);
    while (recent.length && recent[recent.length - 1].role === 'user') {
        recent.pop();
    }
    if (recent.length >= 2) {
        var pair = recent.slice(-2);
        if (pair[0].role === 'user' && pair[1].role === 'assistant') {
            return pair;
        }
    }
    return [];
}

// Synthesis gets the user's current local time, timezone offset and position.
// The generic convert_time tool is available to the model for timezone math.
function synthesisContext() {
    var parts = [];
    parts.push('Current local time: ' + nowSentence() + '.');
    parts.push('User timezone offset: ' + offsetLabel(new Date()) + '.');
    if (location.isReady()) {
        var pos = location.getPos();
        if (pos && typeof pos.lat === 'number' && typeof pos.lon === 'number') {
            parts.push('User location (latitude, longitude): ' + pos.lat.toFixed(4) + ', ' + pos.lon.toFixed(4) + '.');
        } else {
            parts.push('User location: unavailable.');
        }
    } else {
        parts.push('User location: unavailable.');
    }
    return parts.join(' ');
}

function synthesisPrompt(tool, result) {
    var prompt = SYNTHESIS_PROMPT + ' ' + synthesisContext();
    if (tool.synthesisNote) {
        var note = typeof tool.synthesisNote === 'function' ? tool.synthesisNote(result) : tool.synthesisNote;
        if (note) {
            prompt += ' ' + note;
        }
    }
    return prompt;
}

function synthesisMessages(prompt, tool, result, prior, usePrior, priorText) {
    var system = synthesisPrompt(tool, result);
    if (priorText) {
        system += ' Relevant previous conversation: ' + priorText;
    }
    var messages = [{ role: 'system', content: system }];
    if (usePrior && prior && prior.length) {
        for (var i = 0; i < prior.length; i++) {
            messages.push(prior[i]);
        }
    }
    messages.push({
        role: 'user',
        content: 'Question: ' + prompt + '\nTool: ' + tool.name + '\nResult: ' + JSON.stringify(synthesisPayload(tool, result))
    });
    return messages;
}

// The chat fallback needs the current prompt, but the system prompt may
// already carry the selected exchange. Do not send the same lines twice, and
// do not replay earlier turns when the router said this is not a follow-up.
function chatHistory(ctx) {
    var recent = history.recentMessages(4);
    if (ctx.usePrior === false) {
        recent = recent.filter(function(message) {
            return message.role === 'user' && message.content === ctx.prompt;
        });
    }
    if (ctx.relevantContext) {
        recent = recent.filter(function(message) {
            var line = (message.role === 'user' ? 'User: ' : 'Assistant: ') +
                message.content;
            return ctx.relevantContext.indexOf(line) === -1;
        });
    }
    return recent;
}

function runChat(ctx, options, callback) {
    options = options || {};
    var prompt = systemPrompt(ctx);
    if (ctx.relevantContext) {
        prompt += ' Relevant previous conversation: ' + ctx.relevantContext;
    }
    if (ctx.resolvedPrompt && ctx.resolvedPrompt !== ctx.prompt) {
        prompt += ' Resolved request: ' + ctx.resolvedPrompt;
    }
    if (options.timeFollowup) {
        var offset = offsetLabel(new Date());
        prompt += ' This is a follow-up about a time you already gave. If the previous answer names a source time and timezone, convert from that source time. If it only gives a local time, that time is already in the user\'s local timezone (' + offset + '); if the named place is in the same timezone, repeat it unchanged. Never answer with the current clock time.';
    }
    var messages = [{ role: 'system', content: prompt }].concat(chatHistory(ctx));
    var schemas = tools.chatTools().concat([timeConvert.tool]);
    var model = settings.getModelId();
    var lastCall = '';

    function step(round) {
        if (cancelled(callback)) {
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
            if (cancelled(callback)) {
                return;
            }
            if (err) {
                callback(err);
                return;
            }
            if (response.toolCalls && response.toolCalls.length) {
                var call = response.toolCalls[0];
                var args = call.arguments || {};
                var signature = call.name + ' ' + JSON.stringify(args);
                if (signature === lastCall) {
                    // The model asked for the same tool and arguments again.
                    // Running it a second time cannot add information; answer
                    // from what is already in the conversation instead of
                    // spending the rest of the round budget.
                    log.warn('chat.repeat', { round: round, call: call });
                    messages.push({
                        role: 'user',
                        content: 'Answer the question from the tool results already above. Do not call another tool.'
                    });
                    cloudflare.chat(model, messages, [], { effort: 'low' }, function(finalErr, finalResponse) {
                        if (cancelled(callback)) {
                            return;
                        }
                        if (finalErr || !finalResponse || !finalResponse.text) {
                            callback(null, 'I could not find an answer.');
                            return;
                        }
                        var finalText = finalResponse.text;
                        if (looksLikeToolPayload(finalText)) {
                            log.warn('chat.json-reply', { round: round });
                            finalText = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
                        }
                        callback(null, finalText);
                    });
                    return;
                }
                lastCall = signature;
                log.info('chat.tool', { round: round, call: call });
                messages.push({
                    role: 'assistant',
                    content: JSON.stringify({ name: call.name, arguments: args })
                });
                if (call.name === 'convert_time') {
                    if (options.timeFollowup) {
                        var fact = history.getTimeFact();
                        if (fact && fact.time && fact.zone) {
                            args.time = fact.time;
                            args.from = fact.zone;
                            if (fact.date) {
                                args.date = fact.date;
                            }
                        }
                    }
                    var converted = timeConvert.convert(args);
                    log.info('chat.convert', { call: args, result: converted });
                    if (options.timeFollowup && converted.ok) {
                        // The conversion result is the answer to a referential
                        // time question. Returning it here is deterministic and
                        // avoids a second model pass that sometimes recomputes
                        // the wrong zone.
                        callback(null, 'That is ' + text.withoutOffset(converted.text) + '.');
                        return;
                    }
                    messages.push({
                        role: 'tool',
                        content: JSON.stringify(converted)
                    });
                    step(round + 1);
                    return;
                }
                var tool = tools.get(call.name);
                if (cancelled(callback)) {
                    return;
                }
                tools.execute(call.name, args, ctx, function(result) {
                    if (cancelled(callback)) {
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
                        finish(reply.text, callback, reply.attribution);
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
            if (looksLikeToolPayload(replyText)) {
                log.warn('chat.json-reply', { round: round });
                replyText = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
            }
            callback(null, replyText);
        });
    }

    step(0);
}

// Snippets that contain an unambiguous instant can be compared with the
// user's local day without parsing any relative word. The model gets the
// result as a fact; it never does the arithmetic.
function absoluteTimeNote(tool, result) {
    var payload = JSON.stringify(synthesisPayload(tool, result));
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

// A follow-up about the event that was just answered ("who are they playing?",
// "where is it?") can be read from the remembered snippet. That costs one
// extraction instead of a search, a controller decision and a synthesis pass,
// and it cannot return a different event from the one the user is asking about.
function rememberedEvent(resolution) {
    if (!resolution || !resolution.needsContext || resolution.polar) {
        return null;
    }
    if (resolution.targetKind === 'time') {
        return null;
    }
    var event = history.getEventFact();
    if (!event || !event.description) {
        return null;
    }
    if (!mentionsEvent(event, resolution.reference)) {
        return null;
    }
    // Recall only when the remembered event belongs to the resolved window.
    // This is the same test for every window kind, so "next" is not a special
    // case: a past event fails "next", and a today event passes "today".
    if (resolution.window) {
        if (event.timestamp) {
            if (!timeWindow.contains(resolution.window, event.timestamp)) {
                return null;
            }
        } else if (event.date) {
            if (!timeWindow.dateInWindow(event.date, resolution.window)) {
                return null;
            }
        } else {
            return null;
        }
    }
    return event;
}

// The follow-up may name the subject ("the Pelicans") or the detail that was
// just answered ("Sacramento Kings"). Both point at the same remembered event,
// so match against the event title as well as its reference.
function mentionsEvent(event, value) {
    if (!value) {
        return false;
    }
    if (resolver.overlaps(event.reference, value)) {
        return true;
    }
    if (resolver.overlaps(event.title, value)) {
        return true;
    }
    var results = event.results || [];
    for (var i = 0; i < results.length; i++) {
        if (resolver.overlaps(results[i].title, value)) {
            return true;
        }
    }
    return false;
}

function recallEvent(event, question, callback) {
    var results = event.results && event.results.length ?
        event.results :
        [{ title: event.title || '', description: event.description }];
    var context = 'Subject: ' + event.reference;
    if (event.local) {
        context += '\nEvent time: ' + text.withoutOffset(event.local);
    }
    controller.extractFacts({ results: results }, {
        text: question,
        context: context
    }, function(err, found) {
        if (cancelled(callback)) {
            return;
        }
        if (err) {
            callback('', err);
            return;
        }
        if (!found || !found.answer) {
            callback('');
            return;
        }
        var answer = text.clean(found.answer);
        if (!answer || answer.length > 200) {
            callback('');
            return;
        }
        log.info('event.recall', { question: question, answer: answer });
        callback(answer);
    });
}

function localizeResult(tool, result, offset) {
    var payload = synthesisPayload(tool, result);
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
    var prior = authoritative || ctx.relevantContext ? [] : priorExchange();
    var usePrior = authoritative || ctx.relevantContext ? false : ctx.usePrior;
    var messages = synthesisMessages(ctx.resolvedPrompt || ctx.prompt, tool, localized, prior, usePrior,
        authoritative ? '' : ctx.relevantContext);
    if (authoritative) {
        messages[0].content += ' The tool result is the authoritative current answer. Ignore any earlier answer that contradicts it.';
    }
    if (ctx.timeWindow && !(ctx.eventMode && ctx.timeWindow.kind === 'next')) {
        messages[0].content += ' Time window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ').';
    } else if (ctx.eventMode && ctx.timeWindow && ctx.timeWindow.kind === 'next') {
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
        if (cancelled(callback)) {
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
            if (cancelled(callback)) {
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
            if (calls.length && allowTools && round < 2 && calls[0].name === 'convert_time') {
                var call = calls[0];
                var converted = timeConvert.convert(call.arguments || {});
                log.info('synthesis.convert', {
                    call: call.arguments || {},
                    result: converted
                });
                if (converted.ok && call.arguments && call.arguments.time && call.arguments.from) {
                    history.setTimeFact({
                        time: call.arguments.time,
                        zone: call.arguments.from,
                        local: converted.text
                    });
                }
                messages.push({
                    role: 'assistant',
                    content: JSON.stringify({ name: call.name, arguments: call.arguments || {} })
                });
                messages.push({
                    role: 'tool',
                    content: JSON.stringify(converted)
                });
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
                step(round + 1, false);
                return;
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

// A small model can occasionally echo the tool payload instead of answering.
// The watch must never read raw JSON, so a final reply that looks like our
// result envelope is replaced with a short readable fallback.
function looksLikeToolPayload(value) {
    var text = String(value || '').replace(/^\s+|\s+$/g, '');
    if (!text || (text.charAt(0) !== '{' && text.charAt(0) !== '[')) {
        return false;
    }
    return /"(?:results|evidence|error|query|description|title)"\s*:/.test(text);
}

// A cancelled turn keeps running only until the request it already started
// returns, but it must not append a late answer or run another tool. The
// guarded callback that runTurn hands every stage carries the flag.
function cancelled(callback) {
    return !!(callback && typeof callback.cancelled === 'function' && callback.cancelled());
}

// Internal stages often hand their result to a small wrapper instead of the
// guarded callback. The wrapper must carry the same cancellation flag or the
// stage would keep going after the watch cancels.
function linkCancelled(callback, wrapper) {
    if (callback && typeof callback.cancelled === 'function') {
        wrapper.cancelled = callback.cancelled;
    }
    return wrapper;
}

function finish(text, callback, attribution) {
    if (cancelled(callback)) {
        return;
    }
    var clean = truncate(text);
    if (looksLikeToolPayload(clean)) {
        log.warn('reply.json', { length: clean.length });
        clean = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
    }
    var credit = String(attribution || '').replace(/^\s+|\s+$/g, '');
    history.append('assistant', clean, credit);
    callback(null, clean, credit);
}

function warnAndDone(message, callback) {
    if (cancelled(callback)) {
        return;
    }
    var clean = truncate(message);
    history.append('assistant', clean);
    callback(null, clean);
}

// A system call that missed its deadline has already spent far more than the
// turn can afford. The chat fallback would start another model call with its
// own thirty-second request timeout, so a timeout ends the turn instead of
// being retried somewhere else.
function isDeadline(err) {
    return !!(err && err.code === 'deadline');
}

// A clean web turn did not go through the resolver, so the same Clairic call
// that builds the search query also supplies the subject and property. Merge
// those with any resolver facts and keep the resulting plan for the next turn.
function upgradePlanFromExtraction(ctx, args) {
    if (!args || (!args.subject && !args.property)) {
        return;
    }
    var facts = ctx.resolvedFacts || {};
    var against = facts.compareTo || args.against || '';
    var reference = facts.reference || args.subject || '';
    if (against && String(against).toLowerCase() === String(reference).toLowerCase()) {
        against = '';
    }
    var planFacts = {
        reference: reference,
        attribute: facts.attribute || args.property || '',
        topic: facts.topic || args.subject || '',
        compareTo: against,
        priorValue: facts.priorValue || '',
        priorSubject: facts.priorSubject || '',
        place: facts.place || '',
        relation: facts.relation || ''
    };
    ctx.factPlan = factCheck.buildPlan(ctx.resolvedPrompt || ctx.prompt, planFacts, ctx);
    history.setFactPlan(ctx.factPlan);
}

function runFastPath(ctx, decision, state, callback) {
    if (cancelled(callback)) {
        return;
    }
    var tool = tools.get(decision.tool);
    if (!tool) {
        runChat(ctx, { allowEarlyFinish: !decision.needsSynthesis }, linkCancelled(callback, function(err, text) {
            if (err) {
                warnAndDone(err.message || 'That tool is not available.', callback);
                return;
            }
            finish(text, callback);
        }));
        return;
    }

    function chatFallback(allowEarlyFinish, failureText) {
        runChat(ctx, { allowEarlyFinish: allowEarlyFinish }, linkCancelled(callback, function(err, text) {
            if (err) {
                warnAndDone(failureText || err.message || 'The assistant failed.', callback);
                return;
            }
            finish(text, callback);
        }));
    }

    function execute(args) {
        if (cancelled(callback)) {
            return;
        }
        tools.execute(tool.name, args, ctx, function(result) {
            if (cancelled(callback)) {
                return;
            }
            if (!result.ok && typeof tool.onFailure === 'function') {
                var fallback = tool.onFailure(result, ctx, args);
                if (fallback && fallback.tool) {
                    log.warn('tool.fallback', {
                        tool: tool.name,
                        to: fallback.tool,
                        error: result.error
                    });
                    runFastPath(ctx, {
                        kind: 'tool',
                        tool: fallback.tool,
                        needsSynthesis: decision.needsSynthesis,
                        reason: decision.reason,
                        usesPrior: decision.usesPrior
                    }, state, callback);
                    return;
                }
            }
            if (!result.ok) {
                finish(templates.errorText(result), callback);
                return;
            }

            function synthesizeResult(synthResult, forceTool, usedArgs) {
                usedArgs = usedArgs || args;
                synthesize(ctx, tool, synthResult, linkCancelled(callback, function(synthErr, text) {
                    var template = templates.forTool(tool, usedArgs, synthResult, ctx);
                    if (synthErr || !text) {
                        if (synthErr) {
                            log.warn('synthesis.failed', synthErr);
                        }
                        // A slow model is the turn's failure, not a reason to
                        // hand over a raw snippet: the same words the watch
                        // uses when it gives up.
                        if (isDeadline(synthErr)) {
                            warnAndDone(synthErr.message, callback);
                            return;
                        }
                        // A raw snippet is not a better answer than a plain
                        // "try again" when the model never ran.
                        if (synthErr && synthErr.status === 429) {
                            warnAndDone(rateLimitReply(synthErr), callback);
                            return;
                        }
                        finish(template.text, callback, template.attribution);
                        return;
                    }
                    if (looksLikeToolPayload(text)) {
                        log.warn('synthesis.json-reply', { tool: tool.name });
                        text = template.text;
                    }
                    finish(text, callback, synthResult && synthResult.data && synthResult.data.attribution);
                }), { forceTool: forceTool });
            }

            function answerFromChat() {
                chatFallback(false);
            }

            function finishReply(text, attribution) {
                finish(text, callback, attribution);
            }

            var needsModel = !tool.noSynthesis && (decision.needsSynthesis || tool.alwaysSynthesis);
            if (needsModel) {
                // A tool that owns its result flow gets the pipeline operations
                // it needs. The engine does not know which tool this is.
                if (typeof tool.resultFlow === 'function') {
                    tool.resultFlow(ctx, tool, result, args, {
                        execute: function(name, toolArgs, toolCtx, next) {
                            if (cancelled(callback)) {
                                return;
                            }
                            tools.execute(name, toolArgs, toolCtx, function(value) {
                                if (cancelled(callback)) {
                                    return;
                                }
                                next(value);
                            });
                        },
                        synthesizeResult: synthesizeResult,
                        answerFromChat: answerFromChat,
                        synthesisPayload: synthesisPayload,
                        finish: finishReply,
                        warnAndDone: function(message) {
                            warnAndDone(message, callback);
                        },
                        rateLimitReply: rateLimitReply,
                        offsetLabel: offsetLabel
                    });
                    return;
                }
                synthesizeResult(result, false);
                return;
            }
            var reply = templates.forTool(tool, args, result, ctx);
            finish(reply.text, callback, reply.attribution);
        });
    }

    if (tool.fields && Object.keys(tool.fields).length) {
        // A tool can build its arguments from already-resolved facts. That
        // avoids a second extraction pass for a subject or query the resolver
        // already produced.
        if (typeof tool.resolveArgs === 'function') {
            var prepared = tool.resolveArgs(ctx);
            if (prepared && prepared.args) {
                execute(prepared.args);
                return;
            }
            if (prepared && prepared.chat) {
                chatFallback(false);
                return;
            }
        }
        var extractState = decision.usesPrior ?
            (ctx.extractState || state) : (ctx.cleanState || state);
        extract.run(tool, extractState, function(err, extraction) {
            if (cancelled(callback)) {
                return;
            }
            if (err) {
                log.warn('extract.failed', err);
                if (isDeadline(err)) {
                    warnAndDone(err.message, callback);
                    return;
                }
                chatFallback(!decision.needsSynthesis, 'I couldn\'t work out the details.');
                return;
            }
            if (extraction.issues && extraction.issues.length) {
                if (typeof tool.onExtractIssue === 'function') {
                    var recovered = tool.onExtractIssue(extraction.issues, ctx);
                    if (recovered && recovered.args) {
                        if (tool.name === 'websearch') {
                            upgradePlanFromExtraction(ctx, recovered.args);
                        }
                        execute(recovered.args);
                        return;
                    }
                }
                finish(templates.clarification(tool, extraction.issues), callback);
                return;
            }
            if (tool.name === 'websearch') {
                upgradePlanFromExtraction(ctx, extraction.args);
            }
            execute(extraction.args);
        });
        return;
    }

    execute({});
}

// The resolver's combined Clef call already answered the routing questions
// with the full recent conversation in state, so a resolved turn normally
// reuses that decision instead of paying for a second router Clef. Reuse is
// refused only when the resolved facts contradict the decision:
// - a low-confidence (or unknown-tool) chat verdict is not a decision at all;
//   the resolved reference/window is exactly what could settle the tool choice.
// - the resolver says the turn needs prior context but the router said it does
//   not use prior turns, so extraction/synthesis context could be wrong.
// - the clock tool ignores places, so a resolved place with no prior use means
//   this is a referential time question the second pass may divert to chat.
// A missing decision (resolver error fallback, stubbed resolutions) also falls
// through to the second pass, as before.
function preflightStands(decision, resolution) {
    if (!decision || !resolution) {
        return false;
    }
    if (decision.kind === 'chat' &&
        (decision.reason === 'low-confidence' || decision.reason === 'unknown-tool')) {
        return false;
    }
    if (decision.kind === 'tool' && decision.usesPrior === false && resolution.needsContext) {
        return false;
    }
    if (decision.kind === 'tool' && decision.tool === 'time' &&
        resolution.place && !decision.usesPrior) {
        return false;
    }
    return true;
}

exports.runTurn = function(opts) {
    var done = opts.done || function() {};
    var prompt = String(opts.prompt || '');
    var cancelledTurn = false;
    var completed = false;
    var userAppended = false;
    var factsBefore = null;

    // Every stage gets this guarded callback. Cancelling flips the flag, so a
    // late reply is dropped and no later stage can append a turn or run a tool.
    function callback(err, text, attribution) {
        if (cancelledTurn || completed) {
            return;
        }
        completed = true;
        done(err, text, attribution);
    }
    callback.cancelled = function() {
        return cancelledTurn;
    };

    function cancel() {
        if (cancelledTurn || completed) {
            return;
        }
        cancelledTurn = true;
        if (userAppended) {
            try {
                history.removeUser(prompt);
            } catch (error) {}
        }
        try {
            history.restoreFacts(factsBefore);
        } catch (error) {}
    }

    var ask = typeof opts.ask === 'function' ? opts.ask : null;
    var ctx = {
        units: settings.getUnits(),
        language: settings.getLanguage(),
        prompt: prompt,
        notify: typeof opts.notify === 'function' ? opts.notify : function() {},
        // Optional watch dialog. Tools check for it, so a headless caller (the
        // evals, unit tests) keeps the no-dialog behaviour. A cancelled turn
        // answers its own question as declined instead of opening one.
        ask: ask ? function(action, reply) {
            if (cancelled(callback)) {
                reply({ key: 'cancel' });
                return;
            }
            ask(action, reply);
        } : null,
        // Stages that write remembered facts can check this before finishing
        // late, so a stopped turn never leaves facts behind for the next one.
        cancelled: function() {
            return cancelled(callback);
        }
    };

    log.info('turn.start', { prompt: prompt });
    if (!settings.hasCloudflareCredentials()) {
        warnAndDone('Add your Cloudflare account ID and API token in the Pebble app settings.', callback);
        return { cancel: cancel };
    }

    function continueTurn(locationError) {
        if (cancelled(callback)) {
            return;
        }
        ctx.locationError = locationError || null;
        history.begin(opts.threadId);
        factsBefore = history.snapshotFacts();
        var priorContext = history.recentContext();
        var recent = history.recentMessages(8, history.RESOLVER_CONTEXT_CHARS);
        // The wider fallback context is the same eight-turn window the
        // resolver sees, taken before the current prompt is appended. A chat
        // fallback that only reads the last four messages can lose the first
        // fact in a four- or five-turn chain.
        var fallbackContext = resolver.transcript(recent);
        history.append('user', prompt);
        userAppended = true;
        var criteria = tools.criteria();

        function proceed(question, routerContext, selectedContext, window, queries, facts, preflight) {
            if (cancelled(callback)) {
                return;
            }
            ctx.resolvedPrompt = question;
            ctx.relevantContext = selectedContext || '';
            ctx.timeWindow = window || null;
            ctx.searchQueries = queries || [];
            ctx.resolvedFacts = facts || null;
            ctx.polar = facts ? !!facts.polar : !!(preflight && preflight.polar);
            // A clean time question never goes through the resolver, so its
            // target only exists on the preflight decision. Keep it; otherwise
            // the web flow treats "When was X released?" as a prose answer and
            // skips the date/time extraction.
            ctx.targetKind = facts ? facts.targetKind || '' :
                (preflight && preflight.targetKind) || '';
            ctx.previousPlan = history.getFactPlan();
            ctx.factPlan = factCheck.buildPlan(question, ctx.resolvedFacts, ctx);
            // Keep the plan for the next follow-up. A turn with no needs does
            // not erase the last web plan.
            history.setFactPlan(ctx.factPlan);
            var state = buildTurnState(question, routerContext, ctx);
            // The extractor may need the selected exchange for a genuine
            // follow-up, but it never needs the full recent window, and a
            // clean request needs no earlier turn at all.
            ctx.extractState = buildTurnState(question, routerContext, ctx);
            ctx.cleanState = buildTurnState(question, '', ctx);
            function applyDecision(decision) {
                if (cancelled(callback)) {
                    return;
                }
                ctx.usePrior = !!decision.usesPrior;
                // The resolution signal and the routing decision both answer
                // `polar`; keep the template's copy if the resolver failed.
                if (decision.polar) {
                    ctx.polar = true;
                }
                if (decision.kind === 'multi') {
                    warnAndDone(replies.multi(), callback);
                    return;
                }
                if (decision.kind === 'tool' && decision.tool === 'time' && decision.usesPrior) {
                    // "What time is that in Taipei?" is not a request for the
                    // watch's clock. A referential time question belongs in chat,
                    // where the previous exchange and convert_time are available.
                    log.info('router.followup', { tool: 'time', to: 'chat' });
                    runChat(ctx, { allowEarlyFinish: false, timeFollowup: true }, linkCancelled(callback, function(chatErr, text) {
                        if (chatErr) {
                            warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        finish(text, callback);
                    }));
                    return;
                }
                if (decision.kind === 'tool') {
                    runFastPath(ctx, decision, state, callback);
                    return;
                }
                runChat(ctx, {
                    allowEarlyFinish: decision.reason === 'low-confidence' && !decision.needsSynthesis
                }, linkCancelled(callback, function(chatErr, text) {
                    if (chatErr) {
                        warnAndDone(chatErr.message || 'The assistant failed.', callback);
                        return;
                    }
                    finish(text, callback);
                }));
            }

            // A clean request already has its routing decision from the
            // resolver's combined Clef call. A resolved request carries that
            // same decision through proceed() unless the facts contradicted
            // it (see preflightStands), so the second Clef pass is the rarity.
            if (preflight) {
                log.info('router.preflight', {
                    kind: preflight.kind,
                    tool: preflight.tool,
                    needsSynthesis: preflight.needsSynthesis,
                    usesPrior: preflight.usesPrior
                });
                applyDecision(preflight);
                return;
            }
            router.decide(state, criteria, function(err, decision) {
                if (cancelled(callback)) {
                    return;
                }
                if (err) {
                    log.warn('router.failed', err);
                    if (isDeadline(err)) {
                        warnAndDone(err.message, callback);
                        return;
                    }
                    runChat(ctx, { allowEarlyFinish: false }, linkCancelled(callback, function(chatErr, text) {
                        if (chatErr) {
                            warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        finish(text, callback);
                    }));
                    return;
                }
                applyDecision(decision);
            });
        }

        resolver.resolve(prompt, recent, function(resolveErr, resolution) {
            if (cancelled(callback)) {
                return;
            }
            if (resolveErr) {
                log.warn('resolver.failed', resolveErr);
                if (isDeadline(resolveErr)) {
                    warnAndDone(resolveErr.message, callback);
                    return;
                }
                if (resolveErr.status === 429) {
                    warnAndDone(rateLimitReply(resolveErr), callback);
                    return;
                }
                proceed(prompt, '', '', null, [], null);
                return;
            }
            if (!resolution || !resolution.needed) {
                // The resolver's combined Clef call already chose the tool
                // when the request was self-contained. Reuse that decision
                // instead of spending a second router call on the same turn.
                proceed(prompt, '', '', null, [], null,
                    resolution ? resolution.decision : null);
                return;
            }
            log.info('resolver.applied', {
                prompt: resolution.prompt,
                queries: resolution.queries,
                context: resolution.context,
                window: resolution.window
            });
            if (resolution.inconsistent) {
                // A comparison with no distinct second entity cannot be
                // searched safely. Keep the preflight decision (often chat)
                // and give it the recent history instead of a query built
                // from a collapsed reference.
                log.info('resolver.inconsistent', {
                    prompt: resolution.prompt,
                    reference: resolution.reference,
                    compareTo: resolution.compareTo,
                    relation: resolution.relation
                });
                proceed(prompt, fallbackContext, fallbackContext,
                    null, [], null, resolution.decision);
                return;
            }
            var routerContext = resolution.context ||
                (resolution.needsContext ? priorContext : '');
            var selected = routerContext;
            var preflight = preflightStands(resolution.decision, resolution) ?
                resolution.decision : null;
            if (resolution.decision && !preflight) {
                log.info('resolver.reroute', {
                    kind: resolution.decision.kind,
                    tool: resolution.decision.tool,
                    reason: resolution.decision.reason,
                    needsContext: !!resolution.needsContext,
                    place: resolution.place || ''
                });
            }
            var event = rememberedEvent(resolution);
            if (event) {
                log.info('event.recall.pending', {
                    question: prompt,
                    reference: event.reference,
                    title: event.title
                });
                recallEvent(event, prompt, linkCancelled(callback, function(answer, recallErr) {
                    if (answer) {
                        finish(answer, callback);
                        return;
                    }
                    if (recallErr && recallErr.status === 429) {
                        warnAndDone(rateLimitReply(recallErr), callback);
                        return;
                    }
                    proceed(resolution.prompt || prompt, routerContext, selected,
                        resolution.window, resolution.queries, resolution, preflight);
                }));
                return;
            }
            proceed(resolution.prompt || prompt, routerContext, selected, resolution.window, resolution.queries, resolution, preflight);
        });
    }

    if (location.isReady()) {
        continueTurn(null);
        return { cancel: cancel };
    }
    location.request(function(error) {
        continueTurn(error || null);
    });
    return { cancel: cancel };
};

exports.MAX_CHAT_ROUNDS = MAX_CHAT_ROUNDS;
exports.buildState = buildState;
exports.buildTurnState = buildTurnState;
exports.chatHistory = chatHistory;
exports.truncate = truncate;
exports.nowSentence = nowSentence;
exports.formatLocalTime = formatLocalTime;
exports.synthesisMessages = synthesisMessages;
exports.synthesisContext = synthesisContext;
exports.synthesisPayload = synthesisPayload;
exports.priorExchange = priorExchange;
exports.preflightStands = preflightStands;
exports.sourceCandidates = webResult.sourceCandidates;
