/**
 * Clef router.
 *
 * One full-Clef call per turn. Clef scores every tool plus chat and multi;
 * a confident tool takes the fast path, everything else goes to chat.
 */

var cloudflare = require('./cloudflare');
var log = require('./log');

var TOOL_THRESHOLD = 0.60;
var CHAT_MARGIN = 0.15;
// A large tool set spreads probability across many options. A tool that is
// clearly ahead of every other tool is still a good choice even when its
// absolute score is below 0.60. The lead over the runner-up keeps an ambiguous
// two-tool split on the chat path.
var TOOL_FLOOR = 0.30;
var TOOL_LEAD = 0.20;
// The resolver's thresholds. They live here because the router now answers the
// resolution questions in the same Clef call; a clean request therefore needs
// one Clef pass, not a resolver pass followed by a router pass.
var RESOLUTION_THRESHOLD = 0.4;
var CONTEXT_THRESHOLD = 0.5;

// These are the questions the pre-tool resolver used to ask on its own. They
// are deliberately part of the router's question set so the same answers can
// drive both routing and resolution. A missed window costs the whole
// date-scoped search, so `needs_resolution` accepts the lower side; a false
// positive only costs one extra Clairic extraction.
var RESOLUTION_QUESTIONS = {
    needs_resolution: {
        type: 'noul',
        instructions: 'Does the current request contain a relative or context-dependent phrase that must be resolved before choosing a tool? Answer yes for today, tomorrow, tonight, this week, next, here, that, it, or a named thing that depends on the previous turn. Answer no for a self-contained request with explicit dates, places, or names.'
    },
    needs_context: {
        type: 'noul',
        instructions: 'Does answering the current request require information from a previous turn? Answer yes for follow-ups, pronouns, "that", or a topic already discussed. Answer no for a new topic.'
    },
    target: {
        type: 'choice',
        instructions: 'What kind of value does the user need from the result?',
        criteria: {
            time: 'When something happens, whether it happens at a time, or when it starts.',
            value: 'A number, price, measurement, name, or other specific value.',
            news: 'News or an update about the thing.',
            other: 'Anything else.'
        }
    },
    polar: {
        type: 'noul',
        instructions: 'Is the current request a yes/no question? Answer yes for questions like "Did they have a game today?", "Is the store open?", or "Will it rain?". Answer no for questions that ask for a value, a time, or an explanation.'
    }
};

function resolutionQuestions() {
    var out = {};
    for (var key in RESOLUTION_QUESTIONS) {
        if (RESOLUTION_QUESTIONS.hasOwnProperty(key)) {
            out[key] = RESOLUTION_QUESTIONS[key];
        }
    }
    return out;
}

function evaluateResolution(answers) {
    answers = answers || {};
    var resolution = answers.needs_resolution || {};
    var context = answers.needs_context || {};
    var target = answers.target || {};
    var polar = answers.polar || {};
    var needsResolution = typeof resolution.noul === 'number' ?
        resolution.noul >= RESOLUTION_THRESHOLD : false;
    var needsContext = typeof context.noul === 'number' ?
        context.noul >= CONTEXT_THRESHOLD : false;
    return {
        needed: needsResolution || needsContext,
        needsResolution: needsResolution,
        needsContext: needsContext,
        target: target.choice || 'other',
        polar: typeof polar.noul === 'number' ? polar.noul >= 0.5 : false
    };
}

function chooseKind(choice, probabilities, confidence) {
    if (choice === 'chat' || choice === 'multi') {
        return { kind: choice, reason: 'model-choice' };
    }
    var top = probabilities[choice];
    if (typeof top === 'undefined') {
        top = confidence;
    }
    var chat = probabilities.chat;
    if (typeof chat === 'undefined') {
        chat = 0;
    }
    var margin = top - chat;
    var second = 0;
    for (var name in probabilities) {
        if (!probabilities.hasOwnProperty(name) || name === choice ||
            name === 'chat' || name === 'multi') {
            continue;
        }
        var value = Number(probabilities[name]);
        if (isFinite(value) && value > second) {
            second = value;
        }
    }
    var lead = top - second;
    var confident = top >= TOOL_THRESHOLD ||
        (top >= TOOL_FLOOR && lead >= TOOL_LEAD);
    if (!confident || margin < CHAT_MARGIN) {
        return {
            kind: 'chat',
            reason: 'low-confidence',
            topProbability: top,
            margin: margin,
            lead: lead
        };
    }
    return {
        kind: 'tool',
        reason: 'confident',
        topProbability: top,
        margin: margin,
        lead: lead
    };
}

function buildQuestions(toolCriteria) {
    var questions = {
        tool: {
            type: 'choice',
            instructions: 'Which option should handle the current user request? The current request is the last "User:" line in the state. Use earlier turns only to resolve references such as "that" or "six a"; do not let them change the task. Match the request against each option\'s criteria, not only its name. Choose chat when no tool\'s criteria fit the current request.',
            criteria: toolCriteria
        },
        needs_synthesis: {
            type: 'noul',
            instructions: 'Does the user want the result explained or interpreted, rather than just being told the value? Answer yes for questions like "should I bring an umbrella?" or "summarise this"; answer no for commands like "set a timer", "what time is it", or "weather in Paris".'
        },
        uses_prior: {
            type: 'noul',
            instructions: 'Does the current request depend on the previous exchange? Answer yes for follow-ups such as "what time is that in Taipei?", "is that taller?", or "what about tomorrow". Answer no for a new topic, even when earlier turns are visible.'
        }
    };
    var resolution = resolutionQuestions();
    for (var key in resolution) {
        if (resolution.hasOwnProperty(key)) {
            questions[key] = resolution[key];
        }
    }
    return questions;
}

function evaluate(result, toolCriteria) {
    var answers = result.answers || {};
    var toolAnswer = answers.tool || {};
    var probabilities = toolAnswer.probabilities || {};
    var choice = toolAnswer.choice || 'chat';
    var confidence = typeof toolAnswer.confidence === 'number' ? toolAnswer.confidence : 0;
    var decision = chooseKind(choice, probabilities, confidence);
    var synthesisAnswer = answers.needs_synthesis || {};
    var needsSynthesis = typeof synthesisAnswer.noul === 'number' ? synthesisAnswer.noul >= 0.5 : false;
    var priorAnswer = answers.uses_prior || {};
    var usesPrior = typeof priorAnswer.noul === 'number' ? priorAnswer.noul >= 0.5 : false;
    var resolution = evaluateResolution(answers);

    if (decision.kind === 'tool' && !toolCriteria[choice]) {
        decision = { kind: 'chat', reason: 'unknown-tool' };
    }

    decision.tool = choice;
    decision.probabilities = probabilities;
    decision.confidence = confidence;
    decision.needsSynthesis = needsSynthesis;
    decision.usesPrior = usesPrior;
    decision.needed = resolution.needed;
    decision.needsResolution = resolution.needsResolution;
    decision.needsContext = resolution.needsContext;
    decision.targetKind = resolution.target;
    decision.polar = resolution.polar;
    return decision;
}

exports.decide = function(state, toolCriteria, callback) {
    var questions = buildQuestions(toolCriteria);
    cloudflare.clef(state, questions, function(err, result) {
        if (err) {
            callback(err);
            return;
        }
        var decision = evaluate(result, toolCriteria);
        decision.via = 'clef';
        log.info('router.decision', decision);
        callback(null, decision);
    });
};

exports.TOOL_THRESHOLD = TOOL_THRESHOLD;
exports.CHAT_MARGIN = CHAT_MARGIN;
exports.TOOL_FLOOR = TOOL_FLOOR;
exports.TOOL_LEAD = TOOL_LEAD;
exports.RESOLUTION_THRESHOLD = RESOLUTION_THRESHOLD;
exports.CONTEXT_THRESHOLD = CONTEXT_THRESHOLD;
exports.chooseKind = chooseKind;
exports.resolutionQuestions = resolutionQuestions;
exports.evaluateResolution = evaluateResolution;
exports.buildQuestions = buildQuestions;
exports.evaluate = evaluate;
