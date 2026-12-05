/**
 * Workers AI REST client.
 *
 * All calls go straight from the phone to api.cloudflare.com using the account
 * ID and API token the user entered in Clay. No hosted code sits in between.
 */

var http = require('./http');
var settings = require('./settings');
var models = require('./models');
var log = require('./log');

var API_BASE = 'https://api.cloudflare.com/client/v4/accounts/';

function firstError(json) {
    if (json && json.errors && json.errors.length) {
        var error = json.errors[0] || {};
        if (error.message) {
            return String(error.message);
        }
    }
    if (json && typeof json.error === 'string') {
        return json.error;
    }
    return '';
}

function isPlanProblem(detail) {
    return /not available on the .*plan/i.test(detail) || /upgrade to access/i.test(detail);
}

// Workers AI puts its real reason in errors[0].code. The HTTP status alone
// cannot tell "the free daily allowance is gone" (3036, waiting a minute will
// never help) from "no GPU free right now" (3040, retrying will help).
function internalCode(json) {
    if (json && json.errors && json.errors.length) {
        var code = json.errors[0] && json.errors[0].code;
        if (typeof code === 'number') {
            return code;
        }
        if (typeof code === 'string' && code) {
            return Number(code) || code;
        }
    }
    return null;
}

function nextUtcMidnight(now) {
    var date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0);
}

// The platform API documents retry-after for REST rate limits. Workers AI's
// own 3036/3040 pages do not, so treat it as a bonus, not a contract.
function retryAfterSeconds(headers) {
    if (!headers) {
        return null;
    }
    var value = headers['retry-after'];
    if (!value) {
        return null;
    }
    var seconds = Number(value);
    if (!isNaN(seconds)) {
        return Math.max(0, Math.ceil(seconds));
    }
    var when = Date.parse(value);
    if (!isNaN(when)) {
        return Math.max(0, Math.ceil((when - Date.now()) / 1000));
    }
    return null;
}

function errorFromResponse(status, json, fallback, headers) {
    var detail = firstError(json);
    var message = detail || fallback;
    var inner = internalCode(json);
    var retryAfter = retryAfterSeconds(headers);
    if (status === 401) {
        message = 'Cloudflare rejected the API token (HTTP 401). Check the token and its Workers AI permission.';
    } else if (status === 403) {
        // A 403 is not always a bad token: paid models on a free account also
        // come back 403, so read the error body before blaming the token.
        message = isPlanProblem(detail) ?
            'That model needs the Workers Paid plan. Upgrade the account in the Cloudflare dashboard or choose a free-tier model in settings.' :
            'Cloudflare refused the request (HTTP 403). The token may be missing the Workers AI permission.';
    } else if (status === 429 && (inner === 3036 || /daily free allocation/i.test(detail))) {
        return {
            code: 'cloudflare-quota',
            status: 429,
            internalCode: inner,
            resetAt: nextUtcMidnight(Date.now()),
            message: 'The free Workers AI allowance is used up until 00:00 UTC.'
        };
    } else if (status === 429 && (inner === 3040 || /capacity temporarily exceeded/i.test(detail))) {
        return {
            code: 'cloudflare-capacity',
            status: 429,
            internalCode: inner,
            retryAfter: retryAfter || 2,
            message: 'Cloudflare is temporarily out of capacity.'
        };
    } else if (status === 429) {
        message = retryAfter ?
            'Cloudflare rate limit hit. Try again in ' + retryAfter + ' seconds.' :
            'Cloudflare rate limit hit. Wait a moment and try again.';
    } else if (status === 410) {
        message = 'That model was retired by Cloudflare (HTTP 410). Choose another model in settings.';
    } else if (status >= 500) {
        message = 'Cloudflare had a problem (HTTP ' + status + '). Try again shortly.';
    }
    return {
        code: 'cloudflare',
        status: status,
        internalCode: inner,
        retryAfter: retryAfter,
        message: message
    };
}

// A 429 that carries retry-after is an instruction: wait that long and try
// again. Keep the pause inside the turn so the user gets the answer instead of
// a "try later" message. A watch turn should not sit for longer than ten
// seconds; above that the engine reports the wait instead.
var MAX_CAPACITY_RETRIES = 2;
var MAX_HEADER_RETRIES = 1;
var MAX_PAUSE_MS = 10000;
var CAPACITY_PAUSE_MS = 2000;

function retryPause(failure, attempt) {
    if (failure.code === 'cloudflare-quota') {
        return 0;
    }
    var seconds = null;
    if (failure.code === 'cloudflare-capacity') {
        if (attempt >= MAX_CAPACITY_RETRIES) {
            return 0;
        }
        seconds = failure.retryAfter || CAPACITY_PAUSE_MS / 1000;
    } else if (failure.retryAfter) {
        if (attempt >= MAX_HEADER_RETRIES) {
            return 0;
        }
        seconds = failure.retryAfter;
    } else {
        return 0;
    }
    if (seconds * 1000 > MAX_PAUSE_MS) {
        return 0;
    }
    return Math.min(MAX_PAUSE_MS, seconds * 1000 + Math.floor(Math.random() * 250));
}

function runRaw(modelId, body, callback, attempt) {
    attempt = attempt || 0;
    var cf = settings.getCloudflare();
    if (!cf.accountId || !cf.token) {
        callback({
            code: 'missing-credentials',
            message: 'Add your Cloudflare account ID and API token in settings first.'
        });
        return;
    }
    var url = API_BASE + encodeURIComponent(cf.accountId) + '/ai/run/' + modelId;
    log.info('cf.request', { model: modelId, body: body });
    http.postJson(url, {
        'Authorization': 'Bearer ' + cf.token,
        'Content-Type': 'application/json'
    }, body, 30000, function(err, status, text, json, headers) {
        if (err) {
            log.error('cf.network', err);
            callback(err);
            return;
        }
        if (status !== 200 || (json && json.success === false)) {
            var failure = errorFromResponse(status, json, 'Cloudflare returned HTTP ' + status + '.', headers);
            log.error('cf.response', failure);
            // 3040 means no GPU was free for this request; it did not run and
            // it did not consume the daily allowance. A 429 with retry-after
            // says exactly how long to wait. Both are worth pausing for;
            // 3036 (daily allowance) is not, because the wait is until 00:00
            // UTC and retrying only wastes requests.
            var pause = retryPause(failure, attempt);
            if (pause) {
                log.warn('cf.retry.pause', {
                    code: failure.code,
                    internalCode: failure.internalCode,
                    retryAfter: failure.retryAfter,
                    waitMs: pause,
                    attempt: attempt + 1
                });
                setTimeout(function() {
                    runRaw(modelId, body, callback, attempt + 1);
                }, pause);
                return;
            }
            callback(failure);
            return;
        }
        var result = json && Object.prototype.hasOwnProperty.call(json, 'result') ? json.result : json;
        if (!result) {
            callback({ code: 'empty', status: status, message: 'Cloudflare returned an empty response.' });
            return;
        }
        // cf-ai-neurons is not in the public docs, but when present it is the
        // only per-call view of the daily allowance. Log it, do not depend on it.
        log.info('cf.response', {
            model: modelId,
            status: status,
            neurons: headers ? headers['cf-ai-neurons'] : undefined,
            result: result
        });
        callback(null, result);
    });
}

function normalizeToolCalls(result) {
    var raw = result && result.tool_calls;
    if (!raw && result && result.choices && result.choices[0] && result.choices[0].message) {
        raw = result.choices[0].message.tool_calls;
    }
    if (!raw || !raw.length) {
        return [];
    }
    var calls = [];
    for (var i = 0; i < raw.length; i++) {
        var call = raw[i] || {};
        var fn = call.function || call;
        var name = fn.name || '';
        var args = fn.arguments;
        if (typeof args === 'string') {
            try {
                args = JSON.parse(args);
            } catch (e) {
                args = {};
            }
        }
        if (name) {
            calls.push({ name: name, arguments: args || {} });
        }
    }
    return calls;
}

function responseText(result) {
    if (!result) {
        return '';
    }
    if (typeof result.response === 'string') {
        return result.response;
    }
    if (typeof result.text === 'string') {
        return result.text;
    }
    if (result.choices && result.choices[0] && result.choices[0].message) {
        return result.choices[0].message.content || '';
    }
    return '';
}

exports.isConfigured = function() {
    return settings.hasCloudflareCredentials();
};

function buildBody(model, messages, tools, effort, toolChoice) {
    var body = {
        messages: messages,
        stream: false,
        // max_tokens is deprecated in favour of max_completion_tokens.
        max_completion_tokens: model.maxCompletionTokens(effort),
        parallel_tool_calls: false
    };
    // Each model decides which reasoning controls it accepts and how the
    // app's effort levels map onto them. Nothing here switches on model ids.
    var reasoning = model.reasoning(effort);
    for (var key in reasoning) {
        if (Object.prototype.hasOwnProperty.call(reasoning, key)) {
            body[key] = reasoning[key];
        }
    }
    if (tools && tools.length) {
        body.tools = tools;
        if (toolChoice) {
            body.tool_choice = toolChoice;
        }
    }
    return body;
}

function parseResult(result) {
    var choice = result && result.choices && result.choices[0];
    var finishReason = choice ? choice.finish_reason : null;
    return {
        text: responseText(result),
        toolCalls: normalizeToolCalls(result),
        usage: (result && result.usage) || null,
        finishReason: finishReason,
        truncated: finishReason === 'length'
    };
}

exports.chat = function(modelId, messages, tools, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    options = options || {};
    var model = models.resolve(modelId);
    // The app no longer exposes a reasoning setting. Conversation and
    // synthesis both use the registry default; a caller may override it.
    var effort = models.normalizeEffort(options.effort || models.DEFAULT_EFFORT);

    function attempt(budget, retried) {
        var body = buildBody(model, messages, tools, effort, options.toolChoice);
        if (budget) {
            body.max_completion_tokens = budget;
        }
        log.info('cf.chat', {
            model: model.id,
            effort: effort,
            budget: body.max_completion_tokens,
            messages: messages,
            tools: tools || []
        });
        runRaw(model.id, body, function(err, result) {
            if (err) {
                callback(err);
                return;
            }
            var parsed = parseResult(result);
            // A reasoning model can spend the whole ceiling thinking and then
            // return no answer at all. One retry with a bigger ceiling is much
            // cheaper than falling back to a template.
            if (!retried && parsed.truncated && !parsed.text && body.max_completion_tokens < 4096) {
                var doubled = Math.min(body.max_completion_tokens * 2, 4096);
                log.warn('cf.truncated', {
                    model: model.id,
                    effort: effort,
                    from: body.max_completion_tokens,
                    to: doubled
                });
                attempt(doubled, true);
                return;
            }
            parsed.model = model.id;
            parsed.effort = effort;
            parsed.retried = !!retried;
            callback(null, parsed);
        });
    }

    attempt(null, false);
};

exports.buildBody = buildBody;
exports.errorFromResponse = errorFromResponse;
exports.isPlanProblem = isPlanProblem;

exports.clef = function(state, questions, callback) {
    runClef('@cf/cloudflare/clef', 'clef', state, questions, callback);
};

function runClef(modelId, modelName, state, questions, callback) {
    runRaw(modelId, {
        model: modelName,
        state: state,
        questions: questions
    }, function(err, result) {
        if (err) {
            callback(err);
            return;
        }
        if (!result.answers) {
            callback({ code: 'bad-clef', message: 'Clef returned no answers.' });
            return;
        }
        callback(null, result);
    });
}

// Fields can carry app-side extraction policy that Clairic does not know.
// Sending one makes the API reject the whole request as unknown options, so
// the request builder strips them. `question` is the clarification prompt the
// app asks when that field is missing; `questions` holds a few phrasings of
// that same prompt; `acceptGrounded` is the span policy.
var APP_ONLY_FIELD_KEYS = {
    acceptGrounded: true,
    question: true,
    questions: true
};

exports.clairic = function(state, fields, referenceDate, callback) {
    var clean = {};
    for (var name in fields) {
        if (!fields.hasOwnProperty(name)) {
            continue;
        }
        var spec = fields[name] || {};
        var copy = {};
        for (var key in spec) {
            if (spec.hasOwnProperty(key) && !APP_ONLY_FIELD_KEYS[key]) {
                copy[key] = spec[key];
            }
        }
        clean[name] = copy;
    }
    var body = {
        model: 'clairic',
        state: state,
        fields: clean
    };
    if (referenceDate) {
        body.reference_date = referenceDate;
    }
    runRaw('@cf/cloudflare/clairic', body, function(err, result) {
        if (err) {
            callback(err);
            return;
        }
        if (!result.answers) {
            callback({ code: 'bad-clairic', message: 'Clairic returned no answers.' });
            return;
        }
        callback(null, result);
    });
};
