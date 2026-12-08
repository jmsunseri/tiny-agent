/**
 * Clef post-tool controller.
 *
 * The router decides which tool to use. This second decision happens after
 * the tool returns: does the result answer the question, which result should
 * be read, and what should the agent do next? The extraction is generic: an
 * answer span plus optional time facts. There is no sport- or event-specific
 * schema here.
 */

var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var extract = require('./extract');
var factCheck = require('./fact-check');
var log = require('./log');

var ACTIONS = {
    answer: 'The result contains the answer; send it to synthesis.',
    search_again: 'The result does not contain the requested value; search again with a better query.',
    chat: 'The result does not answer the question; use the previous conversation to answer.',
    clarify: 'The request is ambiguous; ask the user for clarification.'
};

// Ten results at this length plus the state stay under 3,000 characters.
var MAX_RESULT_LABEL = 190;

function resultCriteria(payload) {
    var criteria = {};
    var results = (payload && payload.results) || [];
    for (var i = 0; i < results.length; i++) {
        var label = (results[i].title || '') + '. ' + (results[i].description || '');
        criteria['r' + (i + 1)] = label.length > MAX_RESULT_LABEL ?
            label.substring(0, MAX_RESULT_LABEL) : label;
    }
    criteria.none = 'None of the results answers the question.';
    return criteria;
}

function buildQuestions(payload, ctx) {
    // `answer_source` already carries the sufficiency signal: an explicit
    // result choice is an answer, and `none` is not. A separate `sufficient`
    // noul was computed but never read by the engine, so it only lengthened
    // the prompt and competed for the model's attention.
    var answerInstructions = 'Which result directly answers the user\'s question? Choose the result that states the requested value (a time, date, number, price, name, or a clear yes/no), not background or a page about the topic. Choose none when no result answers it.';
    var plan = ctx && (ctx.factPlan || factCheck.buildPlan('', ctx.resolvedFacts, ctx));
    if (plan && plan.needs.length > 1) {
        // One answer needs more than one fact. A ratio title can look like an
        // answer while carrying only one measurement, so ask for the result
        // that states every side.
        var wanted = plan.needs.map(function(item) {
            return item.subject + (item.property ? ' (' + item.property + ')' : '');
        }).join(' and ');
        answerInstructions += ' This answer needs values for more than one thing: ' +
            wanted + '. Choose the result that states the values for all of them, not a result that gives only a ratio or one value.';
    }
    return {
        answer_source: {
            type: 'choice',
            instructions: answerInstructions,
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
    var sourceAnswer = answers.answer_source || {};
    var nextAnswer = answers.next || {};
    var probabilities = nextAnswer.probabilities || {};
    var next = nextAnswer.choice || 'answer';
    var answerSource = sourceIndex(sourceAnswer);
    if (!ACTIONS[next]) {
        next = 'answer';
    }
    // An explicit "none" source means no result answered, even if Clef also
    // chose "answer". Sending the whole result set to synthesis is exactly the
    // noise the focused-result path exists to avoid, so treat it as a request
    // for another query. The engine falls back to chat when the resolved
    // window has no dates left. A missing answer_source is left alone for
    // compatibility with older or partial responses.
    var sourceChoice = sourceAnswer && sourceAnswer.choice ?
        String(sourceAnswer.choice) : '';
    if (next === 'answer' && answerSource === null && sourceChoice === 'none') {
        next = 'search_again';
    }
    return {
        answerSource: answerSource,
        answerSources: sourceList(sourceAnswer),
        noSource: sourceChoice === 'none',
        next: next,
        probabilities: probabilities,
        confidence: typeof nextAnswer.confidence === 'number' ? nextAnswer.confidence : 0
    };
}

function stateFor(ctx, tool, result) {
    var state = 'Current local time: ' + timeConvert.localNow() +
        '\nQuestion: ' + String(ctx.resolvedPrompt || ctx.prompt || '');
    // The source choice for a comparison needs the other entity and the
    // property being compared. Without them the controller can prefer a
    // ratio-shaped title over the result that states both values.
    var facts = ctx.resolvedFacts || {};
    if (facts.reference) {
        state += '\nResolved reference: ' + facts.reference + '.';
    }
    if (facts.attribute) {
        state += '\nResolved attribute: ' + facts.attribute + '.';
    }
    if (facts.compareTo) {
        state += '\nCompared with: ' + facts.compareTo + '.';
    }
    if (facts.priorValue) {
        state += '\nPrevious value: ' + facts.priorValue + '.';
    }
    if (facts.place) {
        state += '\nResolved place: ' + facts.place + '.';
    }
    if (ctx.timeWindow) {
        state += '\nTime window: ' + ctx.timeWindow.label +
            ' (' + timeWindow.rangeText(ctx.timeWindow) + ')';
    }
    state += '\nTool: ' + tool.name + '\n';
    var results = result && result.results;
    if (results && typeof results.length === 'number') {
        // The result text is already in the answer_source choice criteria.
        // Repeating it here doubled the controller payload for no new signal.
        state += 'Result: ' + results.length +
            ' candidate results are listed in the choice options.';
        return state;
    }
    return state + 'Result: ' + JSON.stringify(result);
}

exports.decide = function(ctx, tool, result, callback) {
    var questions = buildQuestions(result, ctx);
    cloudflare.clef(stateFor(ctx, tool, result), questions, function(err, response) {
        if (err) {
            log.warn('controller.failed', err);
            // Mark this as a failure rather than a "no answer" decision. The
            // engine must not treat a 429 as evidence that it needs to search
            // again, which is what made one rate limit cost a second query.
            callback(null, {
                failed: true,
                error: err,
                answerSource: null,
                answerSources: [],
                next: 'answer',
                probabilities: {},
                confidence: 0
            });
            return;
        }
        var decision = evaluate(response);
        log.info('controller.decision', decision);
        callback(null, decision);
    });
};

var FACT_FIELDS = {
    answer: {
        type: 'text',
        instructions: 'The sentence or clause in these results that directly answers the user\'s question. For a yes/no question, it must contain yes or no, or the value that settles it. For a time question, it must contain a time. For a who, what, or where question, it must contain the name or place asked for, even when the sentence is just that name. Never answer with the subject itself or with a bare result title; the answer is the other thing the question asks for. If the results only describe the topic or give background, leave empty. Quote it exactly.'
    },
    time: {
        type: 'text',
        instructions: 'The start time exactly as written, for example 6:00 PM. Do not convert it. If several equivalent times are given, use the first one. Leave empty when no clock time is relevant or the result does not answer the question.'
    },
    zone: {
        type: 'text',
        instructions: 'The timezone abbreviation or name given with the time, for example CST or ET. Leave empty when no timezone is given.'
    },
    date: {
        type: 'date',
        instructions: 'The date the result gives for the thing the user asks about.'
    }
};

// Clairic reports how likely a field is null. A low-confidence span is how a
// "Saints Home" blurb became "against the Cincinnati Bengals in Week 12" even
// though that game had already been played. Reject the span and let the engine
// search the next date instead of answering from a result the controller had
// already marked insufficient.
// A wrong answer span is the costly one, so `answer` is strict. A structured
// clock time is worth keeping at a looser score: the Pelicans kickoff came back
// as "10 p.m. ET" with p_null 0.095, and rejecting it threw away a correct
// conversion.
var MAX_NULL_ANSWER = 0.03;
var MAX_NULL_TIME = 0.15;
var MIN_CONFIDENCE = 0.10;

function usable(field, maxNull) {
    if (!field || field.value === null || field.value === undefined || field.value === '') {
        return false;
    }
    if (typeof field.p_null === 'number') {
        return field.p_null <= maxNull;
    }
    if (typeof field.confidence === 'number') {
        return field.confidence >= MIN_CONFIDENCE;
    }
    return true;
}

exports.extractFacts = function(payload, question, callback) {
    // Accept the older (payload, callback) form too. The question matters:
    // without it Clairic cannot tell which clause answers the request, so a
    // "who are they playing?" lookup returned the schedule's own title.
    if (typeof question === 'function') {
        callback = question;
        question = '';
    }
    var questionText = typeof question === 'string' ?
        question : (question && question.text) || '';
    var context = typeof question === 'object' && question ? question.context || '' : '';
    questionText = String(questionText).replace(/^\s+|\s+$/g, '');
    var results = (payload && payload.results) || [];
    var lines = [];
    for (var i = 0; i < results.length; i++) {
        lines.push((results[i].title || '') + ': ' + (results[i].description || ''));
    }
    var state = '';
    if (questionText) {
        state += 'Question: ' + questionText + '\n';
    }
    if (context) {
        state += String(context).replace(/^\s+|\s+$/g, '') + '\n';
    }
    state += lines.join('\n');
    cloudflare.clairic(state, FACT_FIELDS, extract.referenceDate(), function(err, result) {
        if (err) {
            callback(err);
            return;
        }
        var answers = result.answers || {};
        var answer = usable(answers.answer, MAX_NULL_ANSWER) ? answers.answer.value : '';
        var time = usable(answers.time, MAX_NULL_TIME) ? answers.time.value : '';
        if (!answer && !time) {
            callback(null, null);
            return;
        }
        var dateField = answers.date;
        var date = dateField && dateField.value &&
            (typeof dateField.confidence !== 'number' || dateField.confidence >= MIN_CONFIDENCE) ?
            String(dateField.value) : '';
        callback(null, {
            answer: answer ? String(answer) : '',
            time: time ? String(time) : '',
            zone: answers.zone && answers.zone.value ? String(answers.zone.value) : '',
            date: date
        });
    });
};

exports.buildQuestions = buildQuestions;
exports.evaluate = evaluate;
exports.stateFor = stateFor;
exports.ACTIONS = ACTIONS;
exports.MAX_RESULT_LABEL = MAX_RESULT_LABEL;
