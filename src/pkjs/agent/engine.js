/**
 * The on-phone agent loop: one turn, from prompt to reply.
 *
 * This module orchestrates a turn only. The pieces it delegates to:
 * prompt/state builders (prompt-state.js), the per-turn context and
 * cancellation plumbing (turn-context.js), the open-ended chat loop
 * (chat-loop.js), synthesis of a single tool result (synthesis.js), and
 * the fast path for a router-chosen tool (fast-path.js).
 *
 * Fast path: the router picks a tool, the extractor fills its arguments, the
 * phone runs the tool, and a deterministic template answers. The chat model is
 * used only for open-ended, ambiguous, or synthesis requests. Mixed-tool
 * requests fail fast with a short refusal.
 */

var settings = require('./settings');
var history = require('./history');
var router = require('./router');
var tools = require('./tools');
var timeWindow = require('./time-window');
var controller = require('./controller');
var factCheck = require('./fact-check');
var webResult = require('./web-result');
var resolver = require('./resolver');
var replies = require('./replies');
var text = require('./text');
var promptState = require('./prompt-state');
var turnContext = require('./turn-context');
var chatLoop = require('./chat-loop');
var fastPath = require('./fast-path');
var log = require('./log');
var location = require('../location');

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
        if (turnContext.cancelled(callback)) {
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
    if (decision.kind === 'tool' && resolution.place && !decision.usesPrior) {
        var decisionTool = tools.find(decision.tool);
        if (decisionTool && decisionTool.ignoresResolvedPlace) {
            return false;
        }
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
    var ctx = turnContext.createTurnContext({
        prompt: prompt,
        notify: opts.notify,
        ask: ask,
        isCancelled: function() {
            return cancelledTurn;
        }
    });

    log.info('turn.start', { prompt: prompt });
    if (!settings.hasCloudflareCredentials()) {
        turnContext.warnAndDone('Add your Cloudflare account ID and API token in the Pebble app settings.', callback);
        return { cancel: cancel };
    }

    function continueTurn() {
        if (turnContext.cancelled(callback)) {
            return;
        }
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
            if (turnContext.cancelled(callback)) {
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
            var state = promptState.buildTurnState(question, routerContext, ctx);
            // The extractor may need the selected exchange for a genuine
            // follow-up, but it never needs the full recent window, and a
            // clean request needs no earlier turn at all.
            ctx.extractState = state;
            ctx.cleanState = promptState.buildTurnState(question, '', ctx);
            function applyDecision(decision) {
                if (turnContext.cancelled(callback)) {
                    return;
                }
                ctx.usePrior = !!decision.usesPrior;
                // The resolution signal and the routing decision both answer
                // `polar`; keep the template's copy if the resolver failed.
                if (decision.polar) {
                    ctx.polar = true;
                }
                if (decision.kind === 'multi') {
                    turnContext.warnAndDone(replies.multi(), callback);
                    return;
                }
                var decisionTool = decision.kind === 'tool' ? tools.find(decision.tool) : null;
                if (decisionTool && decisionTool.chatWhenPrior && decision.usesPrior) {
                    // "What time is that in Taipei?" is not a request for the
                    // watch's clock. A referential time question belongs in chat,
                    // where the previous exchange and convert_time are available.
                    log.info('router.followup', { tool: decision.tool, to: 'chat' });
                    chatLoop.runChat(ctx, { allowEarlyFinish: false, timeFollowup: true }, turnContext.linkCancelled(callback, function(chatErr, text) {
                        if (chatErr) {
                            turnContext.warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        turnContext.finish(text, callback);
                    }));
                    return;
                }
                if (decision.kind === 'tool') {
                    fastPath.runFastPath(ctx, decision, state, callback);
                    return;
                }
                chatLoop.runChat(ctx, {
                    allowEarlyFinish: decision.reason === 'low-confidence' && !decision.needsSynthesis
                }, turnContext.linkCancelled(callback, function(chatErr, text) {
                    if (chatErr) {
                        turnContext.warnAndDone(chatErr.message || 'The assistant failed.', callback);
                        return;
                    }
                    turnContext.finish(text, callback);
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
                if (turnContext.cancelled(callback)) {
                    return;
                }
                if (err) {
                    log.warn('router.failed', err);
                    if (turnContext.isDeadline(err)) {
                        turnContext.warnAndDone(err.message, callback);
                        return;
                    }
                    chatLoop.runChat(ctx, { allowEarlyFinish: false }, turnContext.linkCancelled(callback, function(chatErr, text) {
                        if (chatErr) {
                            turnContext.warnAndDone(chatErr.message || 'The assistant failed.', callback);
                            return;
                        }
                        turnContext.finish(text, callback);
                    }));
                    return;
                }
                applyDecision(decision);
            });
        }

        resolver.resolve(prompt, recent, function(resolveErr, resolution) {
            if (turnContext.cancelled(callback)) {
                return;
            }
            if (resolveErr) {
                log.warn('resolver.failed', resolveErr);
                if (turnContext.isDeadline(resolveErr)) {
                    turnContext.warnAndDone(resolveErr.message, callback);
                    return;
                }
                if (resolveErr.status === 429) {
                    turnContext.warnAndDone(promptState.rateLimitReply(resolveErr), callback);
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
                recallEvent(event, prompt, turnContext.linkCancelled(callback, function(answer, recallErr) {
                    if (answer) {
                        turnContext.finish(answer, callback);
                        return;
                    }
                    if (recallErr && recallErr.status === 429) {
                        turnContext.warnAndDone(promptState.rateLimitReply(recallErr), callback);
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
        var snapshot = location.getPos();
        if (snapshot && typeof snapshot.lat === 'number' &&
            typeof snapshot.lon === 'number') {
            ctx.position = { lat: snapshot.lat, lon: snapshot.lon };
        }
        continueTurn();
        return { cancel: cancel };
    }

    // No usable position yet: start the GPS fix now and run the turn
    // around it. The resolver/router passes take seconds a timer should
    // never spend waiting behind a fix (up to twelve). A tool that needs
    // a position joins through ctx.whenPosition (util.withPosition) and
    // waits only for the remainder of the fix; ctx.locationError is set
    // when the fix settles, for the prompt builders that read it.
    ctx.locationPending = true;
    var waiters = [];
    var settled = false;
    var settledError = null;
    var settledPos = null;
    ctx.whenPosition = function(joinCallback) {
        if (settled) {
            joinCallback(settledError, settledPos);
            return;
        }
        waiters.push(joinCallback);
    };
    location.request(function(error, pos) {
        settled = true;
        settledError = error || null;
        settledPos = null;
        ctx.locationPending = false;
        ctx.locationError = settledError;
        if (pos && typeof pos.lat === 'number' && typeof pos.lon === 'number') {
            settledPos = { lat: pos.lat, lon: pos.lon };
            ctx.position = settledPos;
        }
        var flushing = waiters;
        waiters = [];
        for (var i = 0; i < flushing.length; i++) {
            flushing[i](settledError, settledPos);
        }
    });
    continueTurn();
    return { cancel: cancel };
};

exports.MAX_CHAT_ROUNDS = chatLoop.MAX_CHAT_ROUNDS;
exports.buildState = promptState.buildState;
exports.buildTurnState = promptState.buildTurnState;
exports.chatHistory = promptState.chatHistory;
exports.truncate = promptState.truncate;
exports.nowSentence = promptState.nowSentence;
exports.formatLocalTime = promptState.formatLocalTime;
exports.synthesisMessages = promptState.synthesisMessages;
exports.synthesisContext = promptState.synthesisContext;
exports.synthesisPayload = promptState.synthesisPayload;
exports.priorExchange = promptState.priorExchange;
exports.preflightStands = preflightStands;
exports.sourceCandidates = webResult.sourceCandidates;
