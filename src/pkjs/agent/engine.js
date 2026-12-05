/**
 * The on-phone agent loop.
 *
 * Fast path: the router picks a tool, the extractor fills its arguments, the
 * phone runs the tool, and a deterministic template answers. The chat model is
 * used only for open-ended, ambiguous, or synthesis requests. Mixed-tool
 * requests fail fast with "One thing at a time please."
 */

var settings = require('./settings');
var history = require('./history');
var router = require('./router');
var extract = require('./extract');
var templates = require('./templates');
var tools = require('./tools');
var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var eventTime = require('./event-time');
var text = require('./text');
var timeWindow = require('./time-window');
var controller = require('./controller');
var pageextract = require('./tools/pageextract');
var resolver = require('./resolver');
var log = require('./log');
var location = require('../location');
var messages = require('../lib/messages');

var MAX_CHAT_ROUNDS = 10;
var MAX_TEXT = 700;
var MULTI_REPLY = 'One thing at a time please.';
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
    parts.push('When you save or update a note, reply only "Noted"; never say "Noted" unless you actually called save_note or update_note. When you delete a note, reply only "Deleted". Never read a note back unless the user asked to hear it.');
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

function cleanTime(value, zone) {
    var text = String(value || '').trim();
    var label = String(zone || '').trim();
    if (label) {
        var index = text.toLowerCase().indexOf(label.toLowerCase());
        if (index !== -1) {
            text = (text.slice(0, index) + text.slice(index + label.length)).trim();
        }
    }
    var open = text.indexOf('(');
    if (open !== -1) {
        var close = text.indexOf(')', open);
        if (close !== -1) {
            text = (text.slice(0, open) + text.slice(close + 1)).trim();
        }
    }
    return text;
}

function withoutOffset(text) {
    var value = String(text || '');
    var start = value.indexOf(' (');
    if (start === -1) {
        return value;
    }
    var end = value.indexOf(')', start);
    if (end === -1) {
        return value;
    }
    return value.slice(0, start) + value.slice(end + 1);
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
        if (round >= MAX_CHAT_ROUNDS) {
            callback(null, 'I couldn\'t finish that. Try asking in a simpler way.');
            return;
        }
        var toolChoice = options.timeFollowup && round === 0 ? 'required' : 'auto';
        cloudflare.chat(model, messages, schemas, {
            effort: 'low',
            toolChoice: toolChoice
        }, function(err, response) {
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
                        if (finalErr || !finalResponse || !finalResponse.text) {
                            callback(null, 'I could not find an answer.');
                            return;
                        }
                        callback(null, finalResponse.text);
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
                        callback(null, 'That is ' + withoutOffset(converted.text) + '.');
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
                tools.execute(call.name, args, ctx, function(result) {
                    if (options.allowEarlyFinish && result.ok && tool && !tool.alwaysSynthesis) {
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
                    callback(null, 'That is ' + withoutOffset(stored.local) + '.');
                    return;
                }
            }
            var text = response.text || '';
            if (!text && response.truncated) {
                log.warn('chat.truncated', {
                    finishReason: response.finishReason,
                    retried: response.retried
                });
            }
            if (!text) {
                text = 'I\'m not sure how to answer that.';
            }
            callback(null, text);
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

// Clef can point at the one result that states the answer. Synthesis then sees
// that result rather than the whole noisy set, so the answer, its subject, and
// its time cannot come from three different snippets.
function focusResult(result, index) {
    var data = result && result.data;
    var results = data && data.results;
    if (!results || !index || index < 1 || index > results.length) {
        return result;
    }
    var focused = {};
    for (var key in result) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            focused[key] = result[key];
        }
    }
    focused.data = {};
    for (var dataKey in data) {
        if (Object.prototype.hasOwnProperty.call(data, dataKey)) {
            focused.data[dataKey] = data[dataKey];
        }
    }
    focused.data.results = [results[index - 1]];
    return focused;
}

// The controller's explicit choice is the answer source, even when the
// probability list happens to rank another result higher. Put it first, then
// append the ranked remainder so the engine still has fallbacks.
function sourceCandidates(answerSource, answerSources) {
    if (!answerSource) {
        return [];
    }
    var out = [];
    var seen = {};
    var explicit = { index: answerSource, probability: 0 };
    var ranked = answerSources || [];
    for (var i = 0; i < ranked.length; i++) {
        if (ranked[i] && ranked[i].index === answerSource) {
            explicit.probability = ranked[i].probability;
            break;
        }
    }
    out.push(explicit);
    seen[answerSource] = true;
    for (var j = 0; j < ranked.length; j++) {
        var item = ranked[j];
        if (!item || seen[item.index]) {
            continue;
        }
        seen[item.index] = true;
        out.push(item);
    }
    return out;
}

function factResult(result, found, converted, outside) {
    var focused = {};
    for (var key in result) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            focused[key] = result[key];
        }
    }
    var parts = [];
    if (converted) {
        // The converted local time is authoritative. Do not include the raw
        // answer span when it carries the source date: a snippet that says
        // "Sunday, November 29" must not pull the answer back to yesterday.
        parts.push(converted.text + ' (' + converted.relative + ').');
        if (converted.timestamp < Date.now()) {
            parts.push('This time has already passed.');
        }
        if (outside) {
            parts.push('This time is outside the user\'s requested time window.');
        }
        if (found && found.time && found.zone) {
            parts.push('Source time: ' + cleanTime(found.time, found.zone) + ' ' + found.zone + '.');
        }
    } else if (found && found.answer) {
        parts.push(found.answer);
    }
    focused.data = {
        results: [{
            title: converted ? 'Time' : 'Answer',
            description: parts.join(' ')
        }]
    };
    focused.authoritative = true;
    return focused;
}

// The results the answer was read from. The snippet holding the time is often
// a bare fixture line ("Mon. Nov 30, 9:00 PM CST"), while a neighbouring
// result names the other side. Keeping the whole evidence set lets the next
// follow-up ("who are they playing?", "where is it?") be read from what the
// phone already fetched instead of searching for the same event again.
function eventResults(focused, source) {
    var results = [];
    var seen = {};
    function add(result) {
        var item = result || {};
        var title = text.clean(item.title || '');
        var description = text.clean(item.description || '');
        if (!description && !title) {
            return;
        }
        var key = (title + '\n' + description).toLowerCase();
        if (seen[key]) {
            return;
        }
        seen[key] = true;
        results.push({
            title: title,
            description: description.slice(0, 400)
        });
    }
    var focusList = focused && focused.data && focused.data.results;
    if (focusList) {
        add(focusList[0]);
    }
    var all = source && source.data && source.data.results;
    if (all) {
        for (var i = 0; i < all.length && results.length < 5; i++) {
            add(all[i]);
        }
    }
    return results;
}

function rememberEvent(ctx, focused, source, found, converted) {
    var facts = ctx.resolvedFacts || {};
    var results = eventResults(focused, source);
    if (!results.length || !facts.reference) {
        return;
    }
    var sourceData = source && source.data ? source.data : {};
    var sourceResults = sourceData.results || [];
    var firstSource = sourceResults[0] || {};
    var event = {
        reference: facts.reference,
        topic: facts.topic || '',
        question: ctx.resolvedPrompt || ctx.prompt || '',
        title: results[0].title,
        description: results[0].description,
        results: results,
        answer: found && found.answer ? String(found.answer).slice(0, 400) : '',
        time: found && found.time ? found.time : '',
        zone: found && found.zone ? found.zone : '',
        date: found && found.date ? found.date : '',
        timestamp: converted ? converted.timestamp : 0,
        local: converted ? converted.text : '',
        sourceKind: sourceData.source === 'page' ? 'page' : 'snippet',
        sourceUrl: firstSource.url || '',
        fetchedAt: Date.now()
    };
    history.setEventFact(event);
    log.info('event.remembered', {
        reference: event.reference,
        title: event.title,
        results: results.length,
        time: event.local || event.time,
        sourceKind: event.sourceKind
    });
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
            if (!dateInWindow(event.date, resolution.window)) {
                return null;
            }
        } else {
            return null;
        }
    }
    return event;
}

// The window's UTC dates are the source dates that can fall inside it. A
// date-only event is inside when its date lies between the first and last of
// those, which works for a one-day window and for an open-ended "next" one.
function dateInWindow(date, window) {
    if (!date || !window || !window.utcDates || !window.utcDates.length) {
        return false;
    }
    var value = String(date);
    return value >= window.utcDates[0] &&
        value <= window.utcDates[window.utcDates.length - 1];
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
        context += '\nEvent time: ' + withoutOffset(event.local);
    }
    controller.extractFacts({ results: results }, {
        text: question,
        context: context
    }, function(err, found) {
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
    var comparison = !!(ctx.resolvedFacts &&
        (ctx.resolvedFacts.compareTo || ctx.resolvedFacts.compare_to));
    var authoritative = !!result.authoritative && !comparison;
    var prior = authoritative || ctx.relevantContext ? [] : priorExchange();
    var usePrior = authoritative || ctx.relevantContext ? false : ctx.usePrior;
    var messages = synthesisMessages(ctx.resolvedPrompt || ctx.prompt, tool, localized, prior, usePrior,
        authoritative ? '' : ctx.relevantContext);
    if (authoritative) {
        messages[0].content += ' The tool result is the authoritative current answer. Ignore any earlier answer that contradicts it.';
    }
    if (ctx.timeWindow) {
        messages[0].content += ' Time window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ').';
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
    }
    if (note) {
        log.info('synthesis.absolute', { note: note });
        messages[messages.length - 1].content =
            note + '\n' + messages[messages.length - 1].content;
    }
    var questionIndex = messages.length - 1;
    function step(round, allowTools) {
        allowTools = allowTools !== false;
        var forceTool = round === 0 && !note && options.forceTool;
        var toolChoice = forceTool ? 'required' : 'auto';
        var schemas = allowTools ? [timeConvert.tool] : [];
        cloudflare.chat(settings.getModelId(), messages, schemas, {
            effort: 'low',
            toolChoice: toolChoice
        }, function(err, response) {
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

function finish(text, callback, attribution) {
    var clean = truncate(text);
    var credit = String(attribution || '').replace(/^\s+|\s+$/g, '');
    history.append('assistant', clean, credit);
    callback(null, clean, credit);
}

function warnAndDone(message, callback) {
    var clean = truncate(message);
    history.append('assistant', clean);
    callback(null, clean);
}

function usableResolvedQuery(ctx, query) {
    var value = String(query || '').replace(/^\s+|\s+$/g, '');
    if (!value) return '';
    if (value.split(/\s+/).length < 2) return '';
    var facts = ctx.resolvedFacts || {};
    var reference = String(facts.reference || '').replace(/^\s+|\s+$/g, '');
    if (reference && !/[a-zA-Z]/.test(reference)) {
        return '';
    }
    var compareTo = facts.compareTo || facts.compare_to || '';
    if (compareTo && value.toLowerCase().indexOf(String(compareTo).toLowerCase()) === -1) {
        return '';
    }
    return value;
}

function runFastPath(ctx, decision, state, callback) {
    var tool = tools.get(decision.tool);
    if (!tool) {
        runChat(ctx, { allowEarlyFinish: !decision.needsSynthesis }, function(err, text) {
            if (err) {
                warnAndDone(err.message || 'That tool is not available.', callback);
                return;
            }
            finish(text, callback);
        });
        return;
    }

    function execute(args) {
        tools.execute(tool.name, args, ctx, function(result) {
            if (!result.ok && tool.name === 'events') {
                // The structured page may be missing CORS or event data. That
                // is a reason to use the snippet search, not to end the turn.
                log.warn('events.fallback', { error: result.error });
                runFastPath(ctx, {
                    kind: 'tool',
                    tool: 'websearch',
                    needsSynthesis: decision.needsSynthesis,
                    reason: decision.reason,
                    usesPrior: decision.usesPrior
                }, state, callback);
                return;
            }
            if (!result.ok) {
                finish(templates.errorText(result), callback);
                return;
            }
            function synthesizeResult(synthResult, forceTool, usedArgs) {
                usedArgs = usedArgs || args;
                synthesize(ctx, tool, synthResult, function(synthErr, text) {
                    var template = templates.forTool(tool.name, usedArgs, synthResult, ctx);
                    if (synthErr || !text) {
                        if (synthErr) {
                            log.warn('synthesis.failed', synthErr);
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
                    finish(text, callback, synthResult && synthResult.data && synthResult.data.attribution);
                }, { forceTool: forceTool });
            }

            function answerFromChat() {
                runChat(ctx, { allowEarlyFinish: false }, function(chatErr, text) {
                    if (chatErr) {
                        warnAndDone(chatErr.message || 'The assistant failed.', callback);
                        return;
                    }
                    finish(text, callback);
                });
            }

            function answerResult(webResult, next, usedArgs, noFit) {
                // A "none" choice still returns a probability list. Those are
                // not candidates: the controller just said no result answered
                // it. Only an explicit choice is worth extracting. The
                // explicit choice comes first even if the probability list
                // ranks another result higher.
                var candidates = sourceCandidates(next.answerSource, next.answerSources);
                if (!candidates.length) {
                    if (noFit) {
                        noFit(webResult, null, next, usedArgs);
                        return;
                    }
                    if (next.noSource) {
                        // An explicit "none" must not hand the whole noisy
                        // result set to synthesis. Use the conversation.
                        answerFromChat();
                        return;
                    }
                    synthesizeResult(focusResult(webResult, next.answerSource), false, usedArgs);
                    return;
                }
                var limit = Math.min(candidates.length, 5);
                var lastOutside = null;

                function attempt(position) {
                    if (position >= limit) {
                        if (lastOutside) {
                            if (noFit) {
                                noFit(webResult, lastOutside, next, usedArgs);
                                return;
                            }
                            synthesizeResult(factResult(lastOutside.focused, lastOutside.found,
                                lastOutside.converted, true), false, usedArgs);
                            return;
                        }
                        if (noFit) {
                            noFit(webResult, null, next, usedArgs);
                            return;
                        }
                        synthesizeResult(focusResult(webResult, candidates[0].index), false, usedArgs);
                        return;
                    }
                    var focused = focusResult(webResult, candidates[position].index);
                    controller.extractFacts(synthesisPayload(tool, focused), ctx.resolvedPrompt || ctx.prompt,
                        function(extractErr, found) {
                        if (extractErr && extractErr.status === 429) {
                            warnAndDone(rateLimitReply(extractErr), callback);
                            return;
                        }
                        if (extractErr || !found) {
                            attempt(position + 1);
                            return;
                        }
                        var converted = null;
                        var localOffset = offsetLabel(new Date());
                        if (found.time && found.zone) {
                            converted = timeConvert.convert({
                                time: cleanTime(found.time, found.zone),
                                from: found.zone,
                                to: localOffset,
                                date: found.date || undefined
                            });
                            if (!converted.ok) {
                                log.warn('controller.extract.convert', { found: found, result: converted });
                                attempt(position + 1);
                                return;
                            }
                            if (ctx.timeWindow && !timeWindow.contains(ctx.timeWindow, converted.timestamp)) {
                                log.info('controller.outside-window', {
                                    window: ctx.timeWindow,
                                    converted: converted,
                                    position: position
                                });
                                lastOutside = { focused: focused, found: found, converted: converted };
                                attempt(position + 1);
                                return;
                            }
                            history.setTimeFact({
                                time: cleanTime(found.time, found.zone),
                                zone: found.zone,
                                date: found.date || '',
                                local: converted.text
                            });
                        }
                        if (converted || found.answer) {
                            rememberEvent(ctx, focused, webResult, found, converted);
                        }
                        if (converted) {
                            if (ctx.polar) {
                                var verb = converted.timestamp < Date.now() ?
                                    'happened on ' : 'is scheduled for ';
                                finish('Yes, it ' + verb + withoutOffset(converted.text) + '.', callback);
                                return;
                            }
                            if (ctx.targetKind === 'time') {
                                var tense = converted.timestamp < Date.now() ? 'It was ' : 'It is ';
                                finish(tense + withoutOffset(converted.text) + '.', callback);
                                return;
                            }
                        }
                        // "Did they play today?" needs only the event date when
                        // the snippet gives no kickoff time. A date inside the
                        // user's local-day window settles it; without this the
                        // model saw "Sunday" and answered "No" for a game that
                        // was Monday morning in the user's timezone.
                        if (!converted && ctx.polar && found.date && ctx.timeWindow &&
                            ctx.timeWindow.kind === 'today') {
                            var today = dateInWindow(found.date, ctx.timeWindow);
                            log.info('controller.polar-date', {
                                date: found.date,
                                today: today,
                                position: position
                            });
                            finish(today ? 'Yes, it happened today.' : 'No, it was not today.', callback);
                            return;
                        }
                        if (!found.answer && !converted) {
                            attempt(position + 1);
                            return;
                        }
                        log.info('controller.extracted', {
                            answer: found.answer || '',
                            time: found.time || '',
                            zone: found.zone || '',
                            date: found.date || '',
                            converted: converted ? converted.text : '',
                            position: position
                        });
                        synthesizeResult(factResult(focused, found, converted, false), false, usedArgs);
                    });
                }

                attempt(0);
            }

            // The snippet path has run out of dates and candidates. Before
            // giving up, read the single best result page. This is the
            // bounded counterpart to a search: one URL, one byte budget, no
            // crawl, and a normal fallback when the page blocks CORS.
            function pageCandidate(webResult, next) {
                var results = webResult && webResult.data && webResult.data.results;
                if (!results || !results.length) {
                    return null;
                }
                var index = next && next.answerSource ? next.answerSource : 0;
                if (!index && next && next.answerSources && next.answerSources.length &&
                    next.answerSources[0]) {
                    index = next.answerSources[0].index;
                }
                index = index || 1;
                var item = results[index - 1] || results[0];
                if (!item || !item.url || !pageextract.isSafeUrl(item.url)) {
                    return null;
                }
                return { index: index, item: item };
            }

            function escalateToPage(webResult, next, usedArgs, done) {
                if (ctx.pageTried) {
                    done();
                    return;
                }
                var candidate = pageCandidate(webResult, next);
                if (!candidate) {
                    done();
                    return;
                }
                ctx.pageTried = true;
                var url = candidate.item.url;
                log.info('websearch.page.try', { url: url });
                pageextract.extract(url, function(err, page) {
                    if (err || !page || !page.text) {
                        log.warn('websearch.page.failed', err || { code: 'page-empty' });
                        done();
                        return;
                    }
                    var pageResult = {
                        ok: true,
                        data: {
                            query: webResult && webResult.data ? webResult.data.query : '',
                            source: 'page',
                            results: [{
                                title: page.title || candidate.item.title || '',
                                description: page.text,
                                url: url
                            }]
                        },
                        text: page.text
                    };
                    log.info('websearch.page.result', {
                        url: url,
                        chars: page.text.length,
                        title: pageResult.data.results[0].title
                    });
                    var pageNext = {
                        answerSource: 1,
                        answerSources: [{ index: 1, probability: 1 }],
                        noSource: false,
                        next: 'answer',
                        probabilities: {},
                        confidence: 1
                    };
                    answerResult(pageResult, pageNext, usedArgs, function() {
                        log.info('websearch.page.no-answer', { url: url });
                        done();
                    });
                });
            }

            function finishInsufficient(webResult, lastOutside, next, usedArgs) {
                escalateToPage(webResult, next, usedArgs, function() {
                    if (lastOutside) {
                        synthesizeResult(factResult(lastOutside.focused, lastOutside.found,
                            lastOutside.converted, true), false, usedArgs);
                        return;
                    }
                    // An explicit "none" has no focused result to synthesise,
                    // so fall back to the conversation. A missing
                    // answer_source keeps the whole-result fallback for partial
                    // responses.
                    if (next && next.noSource) {
                        answerFromChat();
                        return;
                    }
                    synthesizeResult(webResult, false, usedArgs);
                });
            }

            function nextWindowQuery(webResult, lastOutside, next, usedArgs) {
                if (ctx.searchQueries && ctx.searchIndex < ctx.searchQueries.length) {
                    var query = usableResolvedQuery(ctx, ctx.searchQueries[ctx.searchIndex++]) || ctx.prompt;
                    log.info('websearch.window-next', { query: query });
                    tools.execute(tool.name, { query: query }, ctx, function(result) {
                        if (!result.ok) {
                            finishInsufficient(webResult, lastOutside, next, usedArgs);
                            return;
                        }
                        handleWebResult(result, { query: query });
                    });
                    return;
                }
                finishInsufficient(webResult, lastOutside, next, usedArgs);
            }

            function handleWebResult(webResult, usedArgs) {
                var payload = synthesisPayload(tool, webResult);
                controller.decide(ctx, tool, payload, function(controllerErr, next) {
                    if (controllerErr || !next) {
                        synthesizeResult(focusResult(webResult, 1), false, usedArgs);
                        return;
                    }
                    if (next.failed) {
                        // A rate limit is not "the result was insufficient":
                        // searching again only spends more of the quota. Stop
                        // and say so instead of digging a deeper hole.
                        if (next.error && next.error.status === 429) {
                            warnAndDone(rateLimitReply(next.error), callback);
                            return;
                        }
                        synthesizeResult(focusResult(webResult, 1), false, usedArgs);
                        return;
                    }
                    if (next.next === 'chat') {
                        answerFromChat();
                        return;
                    }
                    if (next.next === 'clarify' && !next.answerSource) {
                        finish('Could you clarify what you are asking about?', callback);
                        return;
                    }
                    if (next.next === 'clarify') {
                        log.info('controller.clarify-with-source', {
                            source: next.answerSource,
                            candidates: next.answerSources
                        });
                    }
                    // "search_again" means the current results do not answer
                    // it. Spend the next date query before extracting a span
                    // from a result Clef already rejected; otherwise a generic
                    // schedule page can be mistaken for the answer.
                    if (next.next === 'search_again' && ctx.searchQueries &&
                        ctx.searchIndex < ctx.searchQueries.length) {
                        log.info('controller.search-again', {
                            query: ctx.searchQueries[ctx.searchIndex]
                        });
                        nextWindowQuery(webResult, null, next, usedArgs);
                        return;
                    }
                    // The window fallback is a data problem, not a second
                    // opinion: every candidate was for the wrong date. Ask
                    // for the next date before giving up, even when Clef was
                    // confident about the first set.
                    answerResult(webResult, next, usedArgs, nextWindowQuery);
                });
            }

            var needsModel = !tool.noSynthesis && (decision.needsSynthesis || tool.alwaysSynthesis);
            if (needsModel) {
                if (tool.name === 'websearch') {
                    handleWebResult(result, args);
                    return;
                }
                synthesizeResult(result, false);
                return;
            }
            var reply = templates.forTool(tool.name, args, result, ctx);
            finish(reply.text, callback, reply.attribution);
        });
    }

    if (tool.fields && Object.keys(tool.fields).length) {
        if (tool.name === 'websearch' && ctx.searchQueries && ctx.searchQueries.length) {
            var resolvedQuery = '';
            for (var q = 0; q < ctx.searchQueries.length; q++) {
                resolvedQuery = usableResolvedQuery(ctx, ctx.searchQueries[q]);
                if (resolvedQuery) {
                    ctx.searchIndex = q + 1;
                    break;
                }
            }
            if (!resolvedQuery) {
                log.warn('websearch.query.insufficient', {
                    queries: ctx.searchQueries,
                    facts: ctx.resolvedFacts
                });
                runChat(ctx, { allowEarlyFinish: false }, function(chatErr, text) {
                    if (chatErr) {
                        warnAndDone(chatErr.message || 'The assistant failed.', callback);
                        return;
                    }
                    finish(text, callback);
                });
                return;
            }
            execute({ query: resolvedQuery });
            return;
        }
        // The resolver already extracted the subject. Asking Clairic for it
        // again is a second model pass that can take tens of seconds and add
        // nothing; use the resolved reference directly.
        if (tool.name === 'events' && ctx.resolvedFacts && ctx.resolvedFacts.reference) {
            execute({ subject: ctx.resolvedFacts.reference });
            return;
        }
        var extractState = decision.usesPrior ?
            (ctx.extractState || state) : (ctx.cleanState || state);
        extract.run(tool, extractState, function(err, extraction) {
            if (err) {
                log.warn('extract.failed', err);
                runChat(ctx, { allowEarlyFinish: !decision.needsSynthesis }, function(chatErr, text) {
                    if (chatErr) {
                        warnAndDone(chatErr.message || 'I couldn\'t work out the details.', callback);
                        return;
                    }
                    finish(text, callback);
                });
                return;
            }
            if (extraction.issues && extraction.issues.length) {
                if (tool.name === 'websearch' && extraction.issues.some(function(issue) { return issue.field === 'query'; })) {
                    execute({ query: ctx.prompt });
                    return;
                }
                finish(templates.clarification(tool, extraction.issues), callback);
                return;
            }
            execute(extraction.args);
        });
        return;
    }

    execute({});
}

exports.runTurn = function(opts) {
    var callback = opts.done || function() {};
    var prompt = String(opts.prompt || '');
    var ctx = {
        units: settings.getUnits(),
        language: settings.getLanguage(),
        prompt: prompt,
        notify: typeof opts.notify === 'function' ? opts.notify : function() {}
    };

    log.info('turn.start', { prompt: prompt });
    if (!settings.hasCloudflareCredentials()) {
        warnAndDone('Add your Cloudflare account ID and API token in the Pebble app settings.', callback);
        return;
    }

    function continueTurn(locationError) {
        ctx.locationError = locationError || null;
        history.begin(opts.threadId);
        var priorContext = history.recentContext();
        var recent = history.recentMessages(8, history.RESOLVER_CONTEXT_CHARS);
        // The wider fallback context is the same eight-turn window the
        // resolver sees, taken before the current prompt is appended. A chat
        // fallback that only reads the last four messages can lose the first
        // fact in a four- or five-turn chain.
        var fallbackContext = resolver.transcript(recent);
        history.append('user', prompt);

        // A message name can match more than one approved chat. The send tool
        // asks a short "Which one?" question and stores the candidates; answer
        // it before the router, or the reply ("SMS") would look like a new
        // request. A non-choice clears the pending question and continues.
        var pendingMessage = messages.pendingReply(prompt);
        if (pendingMessage && pendingMessage.chat) {
            var pendingArgs = {
                recipient: pendingMessage.recipient,
                text: pendingMessage.text,
                chat: pendingMessage.chat
            };
            tools.execute('send_message', pendingArgs, ctx, function(result) {
                if (!result.ok) {
                    finish(templates.errorText(result), callback);
                    return;
                }
                var reply = templates.forTool('send_message', pendingArgs, result, ctx);
                finish(reply.text, callback);
            });
            return;
        }
        if (pendingMessage && pendingMessage.question) {
            finish(pendingMessage.question, callback);
            return;
        }

        var criteria = tools.criteria();

        function proceed(question, routerContext, selectedContext, window, queries, facts, preflight) {
            ctx.resolvedPrompt = question;
            ctx.relevantContext = selectedContext || '';
            ctx.timeWindow = window || null;
            ctx.searchQueries = queries || [];
            ctx.resolvedFacts = facts || null;
            ctx.polar = facts ? !!facts.polar : !!(preflight && preflight.polar);
            ctx.targetKind = facts ? facts.targetKind || '' : '';
            var state = buildTurnState(question, routerContext, ctx);
            // The extractor may need the selected exchange for a genuine
            // follow-up, but it never needs the full recent window, and a
            // clean request needs no earlier turn at all.
            ctx.extractState = buildTurnState(question, routerContext, ctx);
            ctx.cleanState = buildTurnState(question, '', ctx);
            function applyDecision(decision) {
                ctx.usePrior = !!decision.usesPrior;
                // The resolution signal and the routing decision both answer
                // `polar`; keep the template's copy if the resolver failed.
                if (decision.polar) {
                    ctx.polar = true;
                }
                if (decision.kind === 'multi') {
                    warnAndDone(MULTI_REPLY, callback);
                    return;
                }
                if (decision.kind === 'tool' && decision.tool === 'time' && decision.usesPrior) {
                    // "What time is that in Taipei?" is not a request for the
                    // watch's clock. A referential time question belongs in chat,
                    // where the previous exchange and convert_time are available.
                    log.info('router.followup', { tool: 'time', to: 'chat' });
                    runChat(ctx, { allowEarlyFinish: false, timeFollowup: true }, function(chatErr, text) {
                        if (chatErr) {
                            warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        finish(text, callback);
                    });
                    return;
                }
                if (decision.kind === 'tool') {
                    runFastPath(ctx, decision, state, callback);
                    return;
                }
                runChat(ctx, {
                    allowEarlyFinish: decision.reason === 'low-confidence' && !decision.needsSynthesis
                }, function(chatErr, text) {
                    if (chatErr) {
                        warnAndDone(chatErr.message || 'The assistant failed.', callback);
                        return;
                    }
                    finish(text, callback);
                });
            }

            // A clean request already has its routing decision from the
            // resolver's combined Clef call. Only a request that needed facts
            // reaches the second router pass.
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
                if (err) {
                    log.warn('router.failed', err);
                    runChat(ctx, { allowEarlyFinish: false }, function(chatErr, text) {
                        if (chatErr) {
                            warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        finish(text, callback);
                    });
                    return;
                }
                applyDecision(decision);
            });
        }

        resolver.resolve(prompt, recent, function(resolveErr, resolution) {
            if (resolveErr) {
                log.warn('resolver.failed', resolveErr);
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
            var event = rememberedEvent(resolution);
            if (event) {
                log.info('event.recall.pending', {
                    question: prompt,
                    reference: event.reference,
                    title: event.title
                });
                recallEvent(event, prompt, function(answer, recallErr) {
                    if (answer) {
                        finish(answer, callback);
                        return;
                    }
                    if (recallErr && recallErr.status === 429) {
                        warnAndDone(rateLimitReply(recallErr), callback);
                        return;
                    }
                    proceed(resolution.prompt || prompt, routerContext, selected,
                        resolution.window, resolution.queries, resolution);
                });
                return;
            }
            proceed(resolution.prompt || prompt, routerContext, selected, resolution.window, resolution.queries, resolution);
        });
    }

    if (location.isReady()) {
        continueTurn(null);
        return;
    }
    location.request(function(error) {
        continueTurn(error || null);
    });
};

exports.MAX_CHAT_ROUNDS = MAX_CHAT_ROUNDS;
exports.MULTI_REPLY = MULTI_REPLY;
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
exports.sourceCandidates = sourceCandidates;
