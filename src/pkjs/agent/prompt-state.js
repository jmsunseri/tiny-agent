/**
 * Turn prompt and state builders for the on-phone agent loop.
 *
 * Everything here is a pure function of the turn context, settings, history,
 * and location snapshot: it builds the strings the router, extractor, chat
 * loop, and synthesis passes are allowed to see. It performs no I/O and runs
 * no tools, which keeps it unit-testable without the turn machinery.
 */

var settings = require('./settings');
var history = require('./history');
var timeWindow = require('./time-window');
var text = require('./text');
var location = require('../location');
var util = require('./util');

var MAX_TEXT = 700;

function clockText(date) {
    var hours = date.getHours();
    var minutes = date.getMinutes();
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (hour === 0) {
        hour = 12;
    }
    return hour + ':' + util.pad(minutes) + ' ' + suffix;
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
    return util.ellipsize(text.clean(value), limit || MAX_TEXT);
}


function offsetLabel(date) {
    return util.offsetLabel(-date.getTimezoneOffset());
}

// ISO-style local time with the offset in +HH:MM notation at the end, so the
// model can tell both what time it is for the user and how far they are from
// UTC without a separate minutes-east-of-UTC value.
function formatLocalTime(date) {
    return date.getFullYear() + '-' + util.pad(date.getMonth() + 1) + '-' + util.pad(date.getDate()) +
        'T' + util.pad(date.getHours()) + ':' + util.pad(date.getMinutes()) + ':' + util.pad(date.getSeconds()) +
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
    } else if (location.isPending()) {
        parts.push('Location available: pending');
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
    if (location.isReady() || ctx.position) {
        parts.push('The user has shared their location.');
    } else if (ctx.locationPending || location.isPending()) {
        parts.push('The user\'s location is being fetched.');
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
    parts.push(util.locationLine());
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

exports.rateLimitReply = rateLimitReply;
exports.truncate = truncate;
exports.offsetLabel = offsetLabel;
exports.formatLocalTime = formatLocalTime;
exports.nowSentence = nowSentence;
exports.buildState = buildState;
exports.buildTurnState = buildTurnState;
exports.systemPrompt = systemPrompt;
exports.synthesisPayload = synthesisPayload;
exports.priorExchange = priorExchange;
exports.synthesisContext = synthesisContext;
exports.synthesisMessages = synthesisMessages;
exports.chatHistory = chatHistory;
