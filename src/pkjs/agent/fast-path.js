/**
 * The fast path: run the one tool the router picked, then finish with its
 * template, its own result flow, or a synthesis pass over its result.
 */

var extract = require('./extract');
var templates = require('./templates');
var tools = require('./tools');
var promptState = require('./prompt-state');
var turnContext = require('./turn-context');
var chatLoop = require('./chat-loop');
var synthesisModule = require('./synthesis');
var log = require('./log');

function runFastPath(ctx, decision, state, callback) {
    if (turnContext.cancelled(callback)) {
        return;
    }
    var tool = tools.get(decision.tool);
    if (!tool) {
        chatLoop.runChat(ctx, { allowEarlyFinish: !decision.needsSynthesis }, turnContext.linkCancelled(callback, function(err, text) {
            if (err) {
                turnContext.warnAndDone(err.message || 'That tool is not available.', callback);
                return;
            }
            turnContext.finish(text, callback);
        }));
        return;
    }

    function chatFallback(allowEarlyFinish, failureText) {
        chatLoop.runChat(ctx, { allowEarlyFinish: allowEarlyFinish }, turnContext.linkCancelled(callback, function(err, text) {
            if (err) {
                turnContext.warnAndDone(failureText || err.message || 'The assistant failed.', callback);
                return;
            }
            turnContext.finish(text, callback);
        }));
    }

    function execute(args) {
        if (turnContext.cancelled(callback)) {
            return;
        }
        tools.execute(tool.name, args, ctx, function(result) {
            if (turnContext.cancelled(callback)) {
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
                turnContext.finish(templates.errorText(result), callback);
                return;
            }

            function synthesizeResult(synthResult, forceTool, usedArgs) {
                usedArgs = usedArgs || args;
                synthesisModule.synthesize(ctx, tool, synthResult, turnContext.linkCancelled(callback, function(synthErr, text) {
                    var template = templates.forTool(tool, usedArgs, synthResult, ctx);
                    if (synthErr || !text) {
                        if (synthErr) {
                            log.warn('synthesis.failed', synthErr);
                        }
                        // A slow model is the turn's failure, not a reason to
                        // hand over a raw snippet: the same words the watch
                        // uses when it gives up.
                        if (turnContext.isDeadline(synthErr)) {
                            turnContext.warnAndDone(synthErr.message, callback);
                            return;
                        }
                        // A raw snippet is not a better answer than a plain
                        // "try again" when the model never ran.
                        if (synthErr && synthErr.status === 429) {
                            turnContext.warnAndDone(promptState.rateLimitReply(synthErr), callback);
                            return;
                        }
                        turnContext.finish(template.text, callback, template.attribution);
                        return;
                    }
                    if (turnContext.looksLikeToolPayload(text)) {
                        log.warn('synthesis.json-reply', { tool: tool.name });
                        text = template.text;
                    }
                    turnContext.finish(text, callback, synthResult && synthResult.data && synthResult.data.attribution);
                }), { forceTool: forceTool });
            }

            function answerFromChat() {
                chatFallback(false);
            }

            function finishReply(text, attribution) {
                turnContext.finish(text, callback, attribution);
            }

            var needsModel = !tool.noSynthesis && (decision.needsSynthesis || tool.alwaysSynthesis);
            if (needsModel) {
                // A tool that owns its result flow gets the pipeline operations
                // it needs. The engine does not know which tool this is.
                if (typeof tool.resultFlow === 'function') {
                    tool.resultFlow(ctx, tool, result, args, {
                        execute: function(name, toolArgs, toolCtx, next) {
                            if (turnContext.cancelled(callback)) {
                                return;
                            }
                            tools.execute(name, toolArgs, toolCtx, function(value) {
                                if (turnContext.cancelled(callback)) {
                                    return;
                                }
                                next(value);
                            });
                        },
                        synthesizeResult: synthesizeResult,
                        answerFromChat: answerFromChat,
                        synthesisPayload: promptState.synthesisPayload,
                        finish: finishReply,
                        warnAndDone: function(message) {
                            turnContext.warnAndDone(message, callback);
                        },
                        rateLimitReply: promptState.rateLimitReply,
                        offsetLabel: promptState.offsetLabel
                    });
                    return;
                }
                synthesizeResult(result, false);
                return;
            }
            var reply = templates.forTool(tool, args, result, ctx);
            turnContext.finish(reply.text, callback, reply.attribution);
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
            if (turnContext.cancelled(callback)) {
                return;
            }
            if (err) {
                log.warn('extract.failed', err);
                if (turnContext.isDeadline(err)) {
                    turnContext.warnAndDone(err.message, callback);
                    return;
                }
                chatFallback(!decision.needsSynthesis, 'I couldn\'t work out the details.');
                return;
            }
            if (extraction.issues && extraction.issues.length) {
                if (typeof tool.onExtractIssue === 'function') {
                    var recovered = tool.onExtractIssue(extraction.issues, ctx);
                    if (recovered && recovered.args) {
                        if (typeof tool.onArgsResolved === 'function') {
                            tool.onArgsResolved(recovered.args, ctx);
                        }
                        execute(recovered.args);
                        return;
                    }
                }
                turnContext.finish(templates.clarification(tool, extraction.issues), callback);
                return;
            }
            if (typeof tool.onArgsResolved === 'function') {
                tool.onArgsResolved(extraction.args, ctx);
            }
            execute(extraction.args);
        });
        return;
    }

    execute({});
}

exports.runFastPath = runFastPath;
