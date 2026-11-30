/**
 * Clef post-tool controller.
 *
 * The router decides which tool to use. This second decision happens after
 * the tool returns: does the result answer the question, which result states
 * the event time and its timezone, and what should the agent do next? All of
 * these are Clef decisions; there are no date, time, or network-name patterns
 * here.
 */

var cloudflare = require('./cloudflare');
var settings = require('./settings');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var log = require('./log');

var ACTIONS = {
    answer: 'The result contains the answer and is already usable; send it to synthesis.',
    convert_time: 'The result states a clock time in another timezone; convert it before answering.',
    search_again: 'The result does not contain the requested value; search again with a better query.',
    chat: 'The result does not answer the question; use the previous conversation to answer.',
    clarify: 'The request is ambiguous; ask the user for clarification.'
};

function resultCriteria(payload) {
    var criteria = {};
    var results = (payload && payload.results) || [];
    for (var i = 0; i < results.length; i++) {
        var label = (results[i].title || '') + '. ' + (results[i].description || '');
        criteria['r' + (i + 1)] = label.length > 280 ? label.substring(0, 280) : label;
    }
    criteria.none = 'None of the results states a clock time in another timezone.';
    return criteria;
}

function buildQuestions(payload) {
    return {
        sufficient: {
            type: 'noul',
            instructions: 'Does the tool result contain the exact value the user asked for? Answer no if it is only a generic page, a different event, or it does not state the requested value.'
        },
        time_source: {
            type: 'choice',
            instructions: 'Which result states the start time of the event the user is asking about, inside the time window shown in the state? Choose the result that gives both the event and its time. Choose none when no result gives a time inside that window.',
            criteria: resultCriteria(payload)
        },
        next: {
            type: 'choice',
            instructions: 'What should the agent do next?',
            criteria: ACTIONS
        }
    };
}

function sourceIndex(answer) {
    var choice = answer && answer.choice ? String(answer.choice) : 'none';
    if (choice.charAt(0) !== 'r') {
        return null;
    }
    var index = Number(choice.slice(1));
    return index >= 1 ? index : null;
}

function sourceList(answer) {
    var probabilities = (answer && answer.probabilities) || {};
    var list = [];
    for (var key in probabilities) {
        if (Object.prototype.hasOwnProperty.call(probabilities, key) && key.charAt(0) === 'r') {
            var index = Number(key.slice(1));
            if (index >= 1 && probabilities[key] > 0) {
                list.push({ index: index, probability: probabilities[key] });
            }
        }
    }
    list.sort(function(a, b) {
        return b.probability - a.probability;
    });
    return list;
}

function evaluate(result) {
    var answers = result.answers || {};
    var sufficientAnswer = answers.sufficient || {};
    var sourceAnswer = answers.time_source || {};
    var nextAnswer = answers.next || {};
    var probabilities = nextAnswer.probabilities || {};
    var next = nextAnswer.choice || 'answer';
    var sufficient = typeof sufficientAnswer.noul === 'number' ? sufficientAnswer.noul >= 0.5 : next === 'answer';
    var timeSource = sourceIndex(sourceAnswer);
    if (!ACTIONS[next]) {
        next = 'answer';
    }
    return {
        sufficient: sufficient,
        timeSource: timeSource,
        timeSources: sourceList(sourceAnswer),
        forceConvert: timeSource !== null || next === 'convert_time',
        next: next,
        probabilities: probabilities,
        confidence: typeof nextAnswer.confidence === 'number' ? nextAnswer.confidence : 0
    };
}

function stateFor(ctx, tool, result) {
    var state = 'Current local time: ' + timeConvert.localNow() +
        '\nQuestion: ' + String(ctx.resolvedPrompt || ctx.prompt || '');
    if (ctx.timeWindow) {
        state += '\nTime window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ')';
    }
    state += '\nTool: ' + tool.name + '\nResult:';
    var results = result && result.results;
    if (results && typeof results.length === 'number') {
        for (var i = 0; i < results.length; i++) {
            state += '\n' + (i + 1) + '. ' + (results[i].title || '') + ': ' +
                String(results[i].description || '').slice(0, 300);
        }
        return state;
    }
    return state + ' ' + JSON.stringify(result);
}

exports.decide = function(ctx, tool, result, callback) {
    var questions = buildQuestions(result);
    cloudflare.clef(stateFor(ctx, tool, result), questions, function(err, response) {
        if (err) {
            log.warn('controller.failed', err);
            callback(null, { sufficient: false, timeSource: null, forceConvert: false, next: 'answer', probabilities: {}, confidence: 0 });
            return;
        }
        var decision = evaluate(response);
        log.info('controller.decision', decision);
        callback(null, decision);
    });
};

// Let the chat model write the next query from the question and the result
// titles. The engine never rewrites the query itself.
exports.refineQuery = function(ctx, payload, callback) {
    var results = (payload && payload.results) || [];
    var lines = [];
    for (var i = 0; i < results.length && i < 8; i++) {
        lines.push('- ' + (results[i].title || '') + ': ' + (results[i].description || ''));
    }
    var messages = [{
        role: 'system',
        content: 'Write one web search query that will find the start time of the event the user is asking about. ' +
            'The user\'s current local time is ' + timeConvert.localNow() + '. ' +
            'The event may be in a timezone where the local date is different from the user\'s date; use the event\'s local date. ' +
            'For an event with a start time, include the event or team name and the words "start time". ' +
            'Reply with the query only, no quotes.'
    }, {
        role: 'user',
        content: 'Question: ' + String(ctx.resolvedPrompt || ctx.prompt || '') + '\nResults:\n' + lines.join('\n')
    }];
    cloudflare.chat(settings.getModelId(), messages, [], { effort: 'none' }, function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        var query = String(response.text || '').trim();
        if (!query) {
            callback({ code: 'empty-query', message: 'No refined query.' });
            return;
        }
        callback(null, query);
    });
};

// Let the chat model read the one result Clef pointed at and name the event
// start time and its timezone. The engine does the arithmetic, so the model
// never has to guess an offset or a year.
exports.extractTime = function(payload, callback) {
    var results = (payload && payload.results) || [];
    var lines = [];
    for (var i = 0; i < results.length; i++) {
        lines.push((results[i].title || '') + ': ' + (results[i].description || ''));
    }
    var messages = [{
        role: 'system',
        content: 'Extract the start time, timezone, and date of the event from the result. Reply with only JSON like {"time":"3:00 PM","zone":"Pacific","date":"2026-11-29"}. The current year is ' + (new Date()).getFullYear() + '. If the result has no start time, reply NONE. Do not convert the time. Do not add commentary.'
    }, {
        role: 'user',
        content: lines.join('\n')
    }];
    cloudflare.chat(settings.getModelId(), messages, [], { effort: 'none' }, function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        var raw = String(response.text || '').trim();
        if (!raw || raw.slice(0, 4).toUpperCase() === 'NONE') {
            callback(null, null);
            return;
        }
        if (raw.slice(0, 3) === '```') {
            raw = raw.slice(3);
            if (raw.slice(0, 4).toLowerCase() === 'json') {
                raw = raw.slice(4);
            }
            if (raw.slice(-3) === '```') {
                raw = raw.slice(0, -3);
            }
            raw = raw.trim();
        }
        var parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            callback(null, null);
            return;
        }
        if (!parsed || !parsed.time || !parsed.zone) {
            callback(null, null);
            return;
        }
        callback(null, {
            time: String(parsed.time),
            zone: String(parsed.zone),
            date: parsed.date ? String(parsed.date) : ''
        });
    });
};

exports.buildQuestions = buildQuestions;
exports.evaluate = evaluate;
exports.stateFor = stateFor;
exports.ACTIONS = ACTIONS;
