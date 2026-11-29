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
var log = require('./log');
var location = require('../location');

var MAX_CHAT_ROUNDS = 10;
var MAX_TEXT = 700;
var MULTI_REPLY = 'One thing at a time please.';

function truncate(text, limit) {
    var value = String(text || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (value.length > (limit || MAX_TEXT)) {
        value = value.substring(0, (limit || MAX_TEXT) - 3) + '...';
    }
    return value;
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
    parts.push('Preferred units: ' + (settings.getUnits() || 'automatic'));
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

function systemPrompt(ctx) {
    var parts = [];
    parts.push('You are Tiny, a helpful assistant running on a Pebble smartwatch.');
    parts.push('The user\'s text is transcribed from voice input.');
    parts.push('Be extremely brief: at most 60 words, no markdown, no lists.');
    parts.push('Use the provided tools when they are needed. Never claim to have set a timer, alarm, or reminder unless you called the relevant tool.');
    parts.push('When you save or update a note, reply only "Noted". When you delete a note, reply only "Deleted". Never read a note back unless the user asked to hear it.');
    parts.push('Alarms, timers, and reminders are different things; use the matching tool.');
    parts.push('Current local time: ' + nowSentence() + '.');
    parts.push('Preferred units: ' + (ctx.units || 'automatic') + '.');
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

var SYNTHESIS_PROMPT = 'You answer a question using the tool result provided. Use the previous exchange only when the current question clearly refers back to it. If the current question starts a new topic, ignore the previous exchange completely, including any earlier request to save or remember something. Do not offer to save a note unless the current question asks for one. Be brief: at most 50 words, no markdown. Do not mention JSON or tool names. If the result contains a clear value, lead with it. The user\'s local time is given above. Absolute times, when present, are already converted to the user\'s timezone. Always answer in the user\'s local time; do not mention UTC, GMT, ISO timestamps, or raw offsets. A result with a named timezone such as Pacific, Eastern, Central, Mountain, ET, CT, MT, or PT must be converted with convert_time before answering. Answer in the same language as the question.';

var PRIOR_REFERENCE = /\b(?:it|its|it's|this|that|these|those|they|them|their|theirs|he|him|his|she|her|hers|same|also|too|instead|both|either|neither|compare|compared|difference|taller|shorter|bigger|smaller|larger|older|newer|cheaper|faster|slower|higher|lower|longer|warmer|colder|better|worse)\b/i;
var PRIOR_TOPIC = /\bthe (?:company|movie|film|book|song|album|person|place|city|country|team|product|service|device|watch|phone|app|model|version)\b/i;
var PRIOR_OPENER = /^\s*(?:and|but|so|then|what about|how about|what if|same)\b/i;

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

function wordCount(text) {
    return String(text || '').split(/\s+/).filter(function(word) {
        return !!word;
    }).length;
}

// The previous exchange is useful for "is that taller?" but harmful for a
// new topic: a pending "what should the note say?" was leaking into unrelated
// answers and making Tiny offer to save them. Keep the context only when the
// current question refers back to it.
function needsPriorContext(prompt) {
    var text = String(prompt || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!text) {
        return false;
    }
    if (wordCount(text) <= 2) {
        return true;
    }
    return PRIOR_REFERENCE.test(text) || PRIOR_TOPIC.test(text) || PRIOR_OPENER.test(text);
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

function synthesisMessages(prompt, tool, result, prior) {
    var messages = [{ role: 'system', content: synthesisPrompt(tool, result) }];
    if (prior && prior.length && needsPriorContext(prompt)) {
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

function runChat(ctx, options, callback) {
    options = options || {};
    var messages = [{ role: 'system', content: systemPrompt(ctx) }].concat(history.recentMessages(4));
    var schemas = tools.chatTools().concat([timeConvert.tool]);
    var model = settings.getModelId();

    function step(round) {
        if (round >= MAX_CHAT_ROUNDS) {
            callback(null, 'I couldn\'t finish that. Try asking in a simpler way.');
            return;
        }
        cloudflare.chat(model, messages, schemas, function(err, response) {
            if (err) {
                callback(err);
                return;
            }
            if (response.toolCalls && response.toolCalls.length) {
                var call = response.toolCalls[0];
                var args = call.arguments || {};
                log.info('chat.tool', { round: round, call: call });
                messages.push({
                    role: 'assistant',
                    content: JSON.stringify({ name: call.name, arguments: args })
                });
                if (call.name === 'convert_time') {
                    var converted = timeConvert.convert(args);
                    log.info('chat.convert', { call: args, result: converted });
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
                        finish(reply.text, callback);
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

var CLOCK_TIME = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
var NAMED_ZONE = /\b(?:Pacific|Eastern|Central|Mountain|ET|CT|MT|PT|UTC|GMT)\b/i;

function needsTimeConversion(tool, result) {
    var payload = JSON.stringify(synthesisPayload(tool, result));
    return CLOCK_TIME.test(payload) && NAMED_ZONE.test(payload);
}

function synthesize(ctx, tool, result, callback) {
    // Synthesis rewrites a tool result, so it uses the same low effort as the
    // normal chat path. Timezone conversion is a generic tool; when the
    // evidence states a clock time and a named zone, force one conversion so
    // the model gets the user's local time instead of the source time.
    var offset = -(new Date()).getTimezoneOffset();
    var note = absoluteTimeNote(tool, result);
    var localized = localizeResult(tool, result, offset);
    var messages = synthesisMessages(ctx.prompt, tool, localized, priorExchange());
    if (note) {
        log.info('synthesis.absolute', { note: note });
        messages[messages.length - 1].content =
            note + '\n' + messages[messages.length - 1].content;
    }
    function step(round) {
        var forceTool = round === 0 && !note && needsTimeConversion(tool, result);
        var toolChoice = forceTool ? 'required' : 'auto';
        cloudflare.chat(settings.getModelId(), messages, [timeConvert.tool], {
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
            if (calls.length && round < 2 && calls[0].name === 'convert_time') {
                var call = calls[0];
                var converted = timeConvert.convert(call.arguments || {});
                log.info('synthesis.convert', {
                    call: call.arguments || {},
                    result: converted
                });
                messages.push({
                    role: 'assistant',
                    content: JSON.stringify({ name: call.name, arguments: call.arguments || {} })
                });
                messages.push({
                    role: 'tool',
                    content: JSON.stringify(converted)
                });
                step(round + 1);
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
    step(0);
}

function finish(text, callback) {
    var clean = truncate(text);
    history.append('assistant', clean);
    callback(null, clean);
}

function warnAndDone(message, callback) {
    var clean = truncate(message);
    history.append('assistant', clean);
    callback(null, clean);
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
            if (!result.ok) {
                finish(templates.errorText(result), callback);
                return;
            }
            var needsModel = !tool.noSynthesis && (decision.needsSynthesis || tool.alwaysSynthesis);
            if (needsModel) {
                synthesize(ctx, tool, result, function(synthErr, text) {
                    var template = templates.forTool(tool.name, args, result, ctx);
                    if (synthErr || !text) {
                        if (synthErr) {
                            log.warn('synthesis.failed', synthErr);
                        }
                        finish(template.text, callback);
                        return;
                    }
                    finish(text, callback);
                });
                return;
            }
            var reply = templates.forTool(tool.name, args, result, ctx);
            finish(reply.text, callback);
        });
    }

    if (tool.fields && Object.keys(tool.fields).length) {
        extract.run(tool, state, function(err, extraction) {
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
        var priorContext = history.recentContext();
        history.begin(opts.threadId);
        history.append('user', prompt);
        var state = buildState(prompt, priorContext, ctx.locationError);
        var criteria = tools.criteria();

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
        if (decision.kind === 'multi') {
            warnAndDone(MULTI_REPLY, callback);
            return;
        }
        if (decision.kind === 'tool' && decision.tool === 'time' && needsPriorContext(prompt)) {
            // "What time is that in Taipei?" is not a request for the watch's
            // clock. A referential time question belongs in chat, where the
            // previous exchange and convert_time are available.
            log.info('router.followup', { tool: 'time', to: 'chat' });
            runChat(ctx, { allowEarlyFinish: false }, function(chatErr, text) {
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
exports.truncate = truncate;
exports.nowSentence = nowSentence;
exports.formatLocalTime = formatLocalTime;
exports.synthesisMessages = synthesisMessages;
exports.synthesisContext = synthesisContext;
exports.synthesisPayload = synthesisPayload;
exports.priorExchange = priorExchange;
exports.needsPriorContext = needsPriorContext;
