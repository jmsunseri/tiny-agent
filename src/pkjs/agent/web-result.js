/**
 * The web search result flow.
 *
 * A search result is not an answer yet: the controller picks the result that
 * should answer it, Clairic extracts the fact, a time is converted, and a
 * failed date window is searched again. That policy belongs to web search, so
 * it lives here instead of in the agent loop. The engine supplies the few
 * pipeline operations this flow needs (run a tool, synthesise, finish).
 */

var controller = require('./controller');
var pageextract = require('./tools/pageextract');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var history = require('./history');
var eventTime = require('./event-time');
var eventLookup = require('./event-lookup');
var factCheck = require('./fact-check');
var text = require('./text');
var log = require('./log');
var replies = require('./replies');

function cancelled(ctx) {
    return !!(ctx && typeof ctx.cancelled === 'function' && ctx.cancelled());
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
// append the ranked remainder so the flow still has fallbacks.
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

// A comparison needs both sides. Clef's source choice can be a ratio-shaped
// title that names the cities but gives only one measurement ("Tokyo vs Osaka:
// 9.8x Bigger"), while another result states both values ("Tokyo: 13.18
// million; Osaka: 2.6 million"). Prefer that result when one exists. For other
// questions keep the focused result and add the next ranked candidate, so a
// close runner-up can supply an answer the chosen snippet only implies.
var EVIDENCE_RESULTS = 3;

// Serial fact extraction is the expensive way to walk candidates: each
// attempt is a Clairic call, and a turn can run several search cycles (the
// next date query, a missing-fact search, then the page read). Bound both
// levels. Per cycle only the controller's top two candidates are attempted -
// the explicit choice and its runner-up; past that the existing fallbacks
// (next date query, page read, synthesis from the focused/whole result set,
// which still contains every candidate) take over. Across the whole turn at
// most four extractions run, page included, so a failing search cannot spend
// five Clairic calls per cycle indefinitely. The common case is untouched:
// the first acceptable candidate still ends the loop after one call.
var MAX_CANDIDATE_ATTEMPTS = 2;
var MAX_FACT_EXTRACTIONS = 4;

function factExtractionAffordable(ctx) {
    return ((ctx && ctx.factExtractAttempts) || 0) < MAX_FACT_EXTRACTIONS;
}

function copyResult(result, results) {
    var evidence = {};
    for (var key in result) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            evidence[key] = result[key];
        }
    }
    var data = result.data || {};
    evidence.data = {};
    for (var dataKey in data) {
        if (Object.prototype.hasOwnProperty.call(data, dataKey)) {
            evidence.data[dataKey] = data[dataKey];
        }
    }
    evidence.data.results = results;
    return evidence;
}

function itemOrder(all, next) {
    var order = [];
    function add(index) {
        var item = all[index - 1];
        if (item && order.indexOf(item) === -1) {
            order.push(item);
        }
    }
    if (next && next.answerSource) {
        add(next.answerSource);
    }
    var ranked = (next && next.answerSources) || [];
    for (var i = 0; i < ranked.length; i++) {
        add(ranked[i] && ranked[i].index);
    }
    for (var j = 0; j < all.length; j++) {
        if (order.indexOf(all[j]) === -1) {
            order.push(all[j]);
        }
    }
    return order;
}

function coversAll(item, needs) {
    // The snippet must name each side and state a value for it. A title can
    // name both cities while its description gives only one measurement.
    var values = factCheck.valuesFor(item, needs);
    for (var i = 0; i < values.length; i++) {
        if (!values[i]) {
            return false;
        }
    }
    return true;
}

// A need is missing when no result even names its subject. A named subject
// without a readable value is ambiguous, not missing, and is left to
// synthesis rather than spending another search.
// A multi-need result can carry a compact evidence list into synthesis. The
// raw title and description stay in the payload; this only restates the values
// the generic extractor found for the plan's needles.
function attachEvidence(result, plan) {
    if (!result || !result.data || !plan || plan.needs.length < 2) {
        return result;
    }
    var items = factCheck.evidenceFromResult(result, plan);
    var evidence = [];
    var seen = {};
    for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (!item.subject || !item.value) {
            continue;
        }
        var key = item.subject.toLowerCase() + '\n' +
            (item.property || '').toLowerCase() + '\n' + item.value.toLowerCase();
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        evidence.push({
            subject: item.subject,
            property: item.property,
            value: item.value
        });
    }
    var complete = plan.needs.length > 0;
    for (var n = 0; n < plan.needs.length && complete; n++) {
        var need = plan.needs[n];
        var found = false;
        for (var e = 0; e < evidence.length; e++) {
            if (evidence[e].subject === need.subject &&
                evidence[e].property === need.property) {
                found = true;
                break;
            }
        }
        complete = found;
    }
    if (complete) {
        result.data.evidence = evidence;
    }
    return result;
}

function missingNeeds(plan, webResult) {
    var needs = (plan && plan.needs) || [];
    var results = (webResult && webResult.data && webResult.data.results) || [];
    var missing = [];
    for (var i = 0; i < needs.length; i++) {
        if (!needs[i].subject) {
            continue;
        }
        var named = false;
        for (var j = 0; j < results.length && !named; j++) {
            var text = (results[j].title || '') + ' ' + (results[j].description || '');
            named = factCheck.subjectPresent(text, needs[i].subject);
        }
        if (!named) {
            missing.push(needs[i]);
        }
    }
    return missing;
}

function missingQuery(needs) {
    var parts = [];
    for (var i = 0; i < needs.length; i++) {
        var part = needs[i].subject;
        if (needs[i].property && needs[i].property !== needs[i].subject) {
            part += ' ' + needs[i].property;
        }
        if (part) {
            parts.push(part);
        }
    }
    return parts.join(' ');
}

// A multi-need question (a comparison, a multi-hop follow-up) prefers a result
// whose description states every side. If none does, the controller's focused
// result and its next-ranked candidates are still the evidence set. A single
// need keeps the focused result and up to two runner-ups, so a result that
// states the outcome is not left out because a profile page ranked higher.
function evidenceResult(webResult, focused, next, plan) {
    var chosen = focused && focused.data && focused.data.results;
    if (!chosen || !chosen.length) {
        return focused;
    }
    var all = (webResult && webResult.data && webResult.data.results) || [];
    var needs = (plan && plan.needs) || [];
    var order = itemOrder(all, next);
    if (needs.length > 1) {
        var comprehensive = [];
        for (var i = 0; i < order.length && comprehensive.length < EVIDENCE_RESULTS; i++) {
            if (coversAll(order[i], needs)) {
                comprehensive.push(order[i]);
            }
        }
        if (comprehensive.length) {
            return copyResult(focused, comprehensive);
        }
    }
    var results = [chosen[0]];
    for (var j = 0; j < order.length && results.length < EVIDENCE_RESULTS; j++) {
        if (results.indexOf(order[j]) === -1) {
            results.push(order[j]);
        }
    }
    if (results.length < 2) {
        return focused;
    }
    return copyResult(focused, results);
}

function localDay(ms) {
    var date = new Date(ms);
    var month = date.getMonth() + 1;
    var day = date.getDate();
    return date.getFullYear() + '-' + (month < 10 ? '0' : '') + month +
        '-' + (day < 10 ? '0' : '') + day;
}

function eventDatePassed(date) {
    // A source date can be one local day behind the wearer (a US evening game
    // is already tomorrow in Taipei). Keep that grace day; a date from last
    // week is still clearly past.
    return !!date && String(date) < localDay(Date.now() - 86400000);
}

// An event answer needs the source's name/venue and the converted local time
// in the same payload. factResult() deliberately replaces the source with the
// answer span, which is right for a value question but drops the opponent on
// "who do they play next?".
function eventFactResult(focused, found, converted) {
    var source = focused && focused.data && focused.data.results && focused.data.results[0];
    var results = [];
    if (source) {
        results.push(source);
    }
    var parts = [];
    if (converted) {
        parts.push(converted.text + ' (' + converted.relative + ').');
    }
    if (found && found.answer) {
        parts.push(found.answer);
    }
    if (parts.length) {
        results.push({ title: 'Event', description: parts.join(' ') });
    }
    if (!results.length) {
        return focused;
    }
    var out = copyResult(focused, results);
    out.authoritative = true;
    out.data.eventMode = true;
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
            parts.push('Source time: ' + text.cleanTime(found.time, found.zone) + ' ' + found.zone + '.');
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
    if (cancelled(ctx)) {
        return;
    }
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

function usableResolvedQuery(ctx, query) {
    var value = String(query || '').replace(/^\s+|\s+$/g, '');
    if (!value) return '';
    if (value.split(/\s+/).length < 2) return '';
    var facts = ctx.resolvedFacts || {};
    var reference = String(facts.reference || '').replace(/^\s+|\s+$/g, '');
    if (reference && !text.hasLetter(reference)) {
        return '';
    }
    var compareTo = facts.compareTo || facts.compare_to || '';
    if (compareTo && value.toLowerCase().indexOf(String(compareTo).toLowerCase()) === -1) {
        return '';
    }
    return value;
}

function resolveQuery(ctx) {
    var queries = ctx.searchQueries || [];
    for (var i = 0; i < queries.length; i++) {
        var query = usableResolvedQuery(ctx, queries[i]);
        if (query) {
            return query;
        }
    }
    return '';
}

// Arguments a web search can build without another extraction pass. Returning
// null means the normal extractor should run; returning `{ chat: true }` means
// the turn cannot be searched safely and should use the conversation.
function resolveArgs(ctx) {
    if (!ctx.searchQueries || !ctx.searchQueries.length) {
        return null;
    }
    var query = resolveQuery(ctx);
    if (query) {
        return { args: { query: query } };
    }
    log.warn('websearch.query.insufficient', {
        queries: ctx.searchQueries,
        facts: ctx.resolvedFacts
    });
    return { chat: true };
}

// Only questions about a time need Clairic's structured time facts. For any
// other web answer the synthesis model reads the focused result in full: a
// single extracted span loses the subject and, on a comparison, the other
// operand. Polar window questions keep the structured path because the engine
// answers those from a converted date/time without synthesis.
function needsTimeFacts(flow) {
    return !!(flow.eventMode || flow.ctx.targetKind === 'time' ||
        (flow.ctx.polar && !!flow.ctx.timeWindow));
}

// Shadow measurement for docs/fact-coverage.md. It only logs; the answer path
// above is unchanged.
function traceFacts(ctx, result, found) {
    try {
        log.info('facts.shadow', factCheck.summarize(
            ctx.resolvedPrompt || ctx.prompt,
            ctx.resolvedFacts,
            ctx,
            result,
            found
        ));
    } catch (error) {
        log.warn('facts.shadow.failed', error);
    }
}

function onExtractIssue(issues, ctx) {
    for (var i = 0; i < issues.length; i++) {
        if (issues[i].field === 'query') {
            return { args: { query: ctx.prompt } };
        }
    }
    return null;
}

// A clean web turn did not go through the resolver, so the same Clairic call
// that builds the search query also supplies the subject and property. Merge
// those with any resolver facts and keep the resulting plan for the next
// turn. The engine calls this through the tool's `onArgsResolved` hook; it
// does not know which tool this is.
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

// Per-invocation state for one handle() call: the turn context and deps,
// plus the web flow's own progress (search cursor, extraction budget, page
// and missing-fact retries, event mode). None of it is written back to the
// shared turn ctx - event mode travels onward on the tool result instead.
function createFlow(ctx, tool, result, usedArgs, deps) {
    return {
        ctx: ctx,
        tool: tool,
        deps: deps,
        usedArgs: usedArgs,
        eventMode: !!ctx.eventMode ||
            !!(result && result.data && result.data.eventMode),
        searchIndex: initialSearchIndex(ctx, usedArgs),
        factExtractAttempts: ctx.factExtractAttempts || 0,
        pageTried: false,
        missingSearchTried: false
    };
}

// The cursor starts after the query that produced this result: the first
// usable resolved query (resolveArgs), or wherever a caller seeded it.
function initialSearchIndex(ctx, usedArgs) {
    if (typeof ctx.searchIndex === 'number') {
        return ctx.searchIndex;
    }
    var queries = ctx.searchQueries || [];
    var query = usedArgs && usedArgs.query;
    for (var i = 0; i < queries.length; i++) {
        if (queries[i] === query) {
            return i + 1;
        }
    }
    return 0;
}

function synthesizeWith(flow, synthResult, forceTool, args) {
    flow.deps.synthesizeResult(synthResult, forceTool, args || flow.usedArgs);
}


function answerResult(flow, webResult, next, args, noFit) {
    // A "none" choice still returns a probability list. Those are not
    // candidates: the controller just said no result answered it. Only an
    // explicit choice is worth extracting. The explicit choice comes first
    // even if the probability list ranks another result higher.
    var candidates = sourceCandidates(next.answerSource, next.answerSources);
    if (!candidates.length) {
        if (noFit) {
            noFit(webResult, null, next, args);
            return;
        }
        if (next.noSource) {
            // An explicit "none" must not hand the whole noisy result set
            // to synthesis. Use the conversation.
            flow.deps.answerFromChat();
            return;
        }
        synthesizeWith(flow, focusResult(webResult, next.answerSource), false, args);
        return;
    }
    // A value, news or comparison answer is prose the chat model should
    // read. Send it the focused result, not a span extracted from it. The
    // controller already decided which result answers; the full title and
    // description keep the subject and any second operand attached.
    if (!needsTimeFacts(flow)) {
        var focusedAnswer = evidenceResult(
            webResult,
            focusResult(webResult, next.answerSource),
            next,
            flow.ctx.factPlan || factCheck.buildPlan(flow.ctx.resolvedPrompt || flow.ctx.prompt,
                flow.ctx.resolvedFacts, flow.ctx));
        attachEvidence(focusedAnswer, flow.ctx.factPlan);
        if (flow.ctx.resolvedFacts && flow.ctx.resolvedFacts.reference) {
            rememberEvent(flow.ctx, focusedAnswer, webResult, null, null);
        }
        traceFacts(flow.ctx, focusedAnswer, null);
        synthesizeWith(flow, focusedAnswer, false, args);
        return;
    }

    attemptCandidates(flow, webResult, next, args, noFit, candidates);
}

function attemptCandidates(flow, webResult, next, args, noFit, candidates) {
    var limit = Math.min(candidates.length, MAX_CANDIDATE_ATTEMPTS);
    var lastOutside = null;
    var lastPast = null;
    // "Next" is a future rule, not a 30-day window. A resolver window of
    // tomorrow still applies; a resolver window of "next" must not hide a
    // concert six weeks out.
    var eventNext = !!flow.eventMode &&
        (!flow.ctx.timeWindow || flow.ctx.timeWindow.kind === 'next');

    // Every candidate worth attempting was rejected, or the turn's
    // extraction budget is spent. The recorded outside/past candidates
    // and the noFit hook (next date query, then the page) still apply;
    // with neither, synthesis reads the best focused result.
    function finishAttempts() {
        if (lastPast) {
            flow.deps.finish(replies.noEvents());
            return;
        }
        if (lastOutside) {
            if (noFit) {
                noFit(webResult, lastOutside, next, args);
                return;
            }
            synthesizeWith(flow, factResult(lastOutside.focused, lastOutside.found,
                lastOutside.converted, true), false, args);
            return;
        }
        if (noFit) {
            noFit(webResult, null, next, args);
            return;
        }
        synthesizeWith(flow, focusResult(webResult, candidates[0].index), false, args);
    }

    function attempt(position) {
        if (position >= limit) {
            finishAttempts();
            return;
        }
        if (flow.factExtractAttempts >= MAX_FACT_EXTRACTIONS) {
            log.info('controller.extract.budget', {
                attempts: flow.factExtractAttempts || 0,
                position: position
            });
            finishAttempts();
            return;
        }
        flow.factExtractAttempts = (flow.factExtractAttempts || 0) + 1;
        var focused = focusResult(webResult, candidates[position].index);
        controller.extractFacts(flow.deps.synthesisPayload(flow.tool, focused), flow.ctx.resolvedPrompt || flow.ctx.prompt,
            function(extractErr, found) {
            // A system call that missed its deadline will miss the next one
            // too, so stop instead of spending the rest of the turn on the
            // remaining candidates.
            if (extractErr && extractErr.code === 'deadline') {
                flow.deps.warnAndDone(extractErr.message);
                return;
            }
            if (extractErr && extractErr.status === 429) {
                flow.deps.warnAndDone(flow.deps.rateLimitReply(extractErr));
                return;
            }
            if (extractErr || !found) {
                attempt(position + 1);
                return;
            }
            var converted = null;
            var localOffset = flow.deps.offsetLabel(new Date());
            if (found.time && found.zone) {
                converted = timeConvert.convert({
                    time: text.cleanTime(found.time, found.zone),
                    from: found.zone,
                    to: localOffset,
                    date: found.date || undefined
                });
                if (!converted.ok) {
                    log.warn('controller.extract.convert', { found: found, result: converted });
                    attempt(position + 1);
                    return;
                }
                if (flow.ctx.timeWindow && !eventNext &&
                    !timeWindow.contains(flow.ctx.timeWindow, converted.timestamp)) {
                    log.info('controller.outside-window', {
                        window: flow.ctx.timeWindow,
                        converted: converted,
                        position: position
                    });
                    lastOutside = { focused: focused, found: found, converted: converted };
                    attempt(position + 1);
                    return;
                }
                if (eventNext && converted.timestamp <= Date.now()) {
                    log.info('controller.event-past', {
                        converted: converted,
                        position: position
                    });
                    lastPast = { focused: focused, found: found, converted: converted };
                    attempt(position + 1);
                    return;
                }
                if (!cancelled(flow.ctx)) {
                    history.setTimeFact({
                        time: text.cleanTime(found.time, found.zone),
                        zone: found.zone,
                        date: found.date || '',
                        local: converted.text
                    });
                }
            }
            if (converted || found.answer) {
                rememberEvent(flow.ctx, focused, webResult, found, converted);
            }
            if (converted) {
                if (flow.ctx.polar) {
                    var verb = converted.timestamp < Date.now() ?
                        'happened on ' : 'is scheduled for ';
                    flow.deps.finish('Yes, it ' + verb + text.withoutOffset(converted.text) + '.');
                    return;
                }
                if (flow.ctx.targetKind === 'time') {
                    var tense = converted.timestamp < Date.now() ? 'It was ' : 'It is ';
                    flow.deps.finish(tense + text.withoutOffset(converted.text) + '.');
                    return;
                }
            }
            if (eventNext && !converted && eventDatePassed(found.date)) {
                log.info('controller.event-date-past', {
                    date: found.date,
                    position: position
                });
                lastPast = { focused: focused, found: found, converted: null };
                attempt(position + 1);
                return;
            }
            // "Did they play today?" needs only the event date when the
            // snippet gives no kickoff time. A date inside the user's
            // local-day window settles it; without this the model saw
            // "Sunday" and answered "No" for a game that was Monday
            // morning in the user's timezone.
            if (!converted && flow.ctx.polar && found.date && flow.ctx.timeWindow &&
                flow.ctx.timeWindow.kind === 'today') {
                var today = timeWindow.dateInWindow(found.date, flow.ctx.timeWindow);
                log.info('controller.polar-date', {
                    date: found.date,
                    today: today,
                    position: position
                });
                flow.deps.finish(today ? 'Yes, it happened today.' : 'No, it was not today.');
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
            var answer = flow.eventMode ?
                eventFactResult(focused, found, converted) :
                factResult(focused, found, converted, false);
            traceFacts(flow.ctx, answer, found);
            synthesizeWith(flow, answer, false, args);
        });
    }

    attempt(0);
}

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

// The snippet path has run out of dates and candidates. Before giving up,
// read the single best result page. This is the bounded counterpart to a
// search: one URL, one byte budget, no crawl, and a normal fallback when
// the page blocks CORS.
function escalateToPage(flow, webResult, next, args, done) {
    if (flow.pageTried) {
        done();
        return;
    }
    // The page read ends in its own extraction; do not fetch a page the
    // turn can no longer afford to read.
    if (flow.factExtractAttempts >= MAX_FACT_EXTRACTIONS) {
        log.info('websearch.page.budget', { attempts: flow.factExtractAttempts || 0 });
        done();
        return;
    }
    var candidate = pageCandidate(webResult, next);
    if (!candidate) {
        done();
        return;
    }
    flow.pageTried = true;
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
        answerResult(flow, pageResult, pageNext, args, function() {
            log.info('websearch.page.no-answer', { url: url });
            done();
        });
    });
}

function finishInsufficient(flow, webResult, lastOutside, next, args) {
    escalateToPage(flow, webResult, next, args, function() {
        if (lastOutside) {
            synthesizeWith(flow, factResult(lastOutside.focused, lastOutside.found,
                lastOutside.converted, true), false, args);
            return;
        }
        // An explicit "none" has no focused result to synthesise, so fall
        // back to the conversation. A missing answer_source keeps the
        // whole-result fallback for partial responses.
        if (next && next.noSource) {
            flow.deps.answerFromChat();
            return;
        }
        synthesizeWith(flow, webResult, false, args);
    });
}

function nextWindowQuery(flow, webResult, lastOutside, next, args) {
    if (flow.ctx.searchQueries && flow.searchIndex < flow.ctx.searchQueries.length) {
        var query = usableResolvedQuery(flow.ctx, flow.ctx.searchQueries[flow.searchIndex++]) || flow.ctx.prompt;
        log.info('websearch.window-next', { query: query });
        flow.deps.execute(flow.tool.name, { query: query }, flow.ctx, function(nextResult) {
            if (!nextResult.ok) {
                finishInsufficient(flow, webResult, lastOutside, next, args);
                return;
            }
            handleWebResult(flow, nextResult, { query: query });
        });
        return;
    }
    finishInsufficient(flow, webResult, lastOutside, next, args);
}

function handleWebResult(flow, webResult, args) {
    var payload = flow.deps.synthesisPayload(flow.tool, webResult);
    controller.decide(flow.ctx, flow.tool, payload, function(controllerErr, next) {
        if (controllerErr || !next) {
            synthesizeWith(flow, focusResult(webResult, 1), false, args);
            return;
        }
        // If the current result set already states every side of a
        // multi-need question, coverage beats the controller's next
        // action. This is the "search only missing facts" rule; it keeps a
        // complete comparison on the fast path instead of searching again
        // or handing the turn to the chat loop.
        if ((next.next === 'chat' || next.next === 'search_again') &&
            !flow.ctx.timeWindow && flow.ctx.factPlan && flow.ctx.factPlan.needs.length > 1) {
            var covered = evidenceResult(
                webResult,
                focusResult(webResult, next.answerSource || 1),
                next,
                flow.ctx.factPlan
            );
            var coveredResults = (covered && covered.data && covered.data.results) || [];
            var complete = coveredResults.length > 0;
            for (var c = 0; c < coveredResults.length && complete; c++) {
                complete = coversAll(coveredResults[c], flow.ctx.factPlan.needs);
            }
            if (complete) {
                attachEvidence(covered, flow.ctx.factPlan);
                traceFacts(flow.ctx, covered, null);
                synthesizeWith(flow, covered, false, args);
                return;
            }
        }
        var missing = missingNeeds(flow.ctx.factPlan, webResult);
        if (missing.length && !flow.missingSearchTried && !flow.ctx.timeWindow &&
            flow.ctx.factPlan && flow.ctx.factPlan.relation !== 'time' &&
            next.next !== 'clarify' && !next.failed) {
            flow.missingSearchTried = true;
            var query = missingQuery(missing);
            log.info('websearch.missing', {
                subjects: missing.map(function(item) { return item.subject; }),
                query: query
            });
            flow.deps.execute(flow.tool.name, { query: query }, flow.ctx, function(nextResult) {
                if (!nextResult.ok) {
                    log.warn('websearch.missing.failed', nextResult.error);
                    decideNext();
                    return;
                }
                handleWebResult(flow, nextResult, { query: query });
            });
            return;
        }

        function decideNext() {
            if (next.failed) {
                // A slow system call is not "the result was insufficient":
                // synthesising it would start another model call with its own
                // thirty-second timeout. End the turn with the timeout text.
                if (next.error && next.error.code === 'deadline') {
                    flow.deps.warnAndDone(next.error.message);
                    return;
                }
                // A rate limit is not "the result was insufficient": searching
                // again only spends more of the quota. Stop and say so instead
                // of digging a deeper hole.
                if (next.error && next.error.status === 429) {
                    flow.deps.warnAndDone(flow.deps.rateLimitReply(next.error));
                    return;
                }
                synthesizeWith(flow, focusResult(webResult, 1), false, args);
                return;
            }
            if (next.next === 'chat') {
                flow.deps.answerFromChat();
                return;
            }
            if (next.next === 'clarify' && !next.answerSource) {
                flow.deps.finish('Could you clarify what you are asking about?');
                return;
            }
            // "search_again" means the current results do not answer it. Spend
            // the next date query before extracting a span from a result Clef
            // already rejected; otherwise a generic schedule page can be
            // mistaken for the answer.
            if (next.next === 'search_again' && flow.ctx.searchQueries &&
                flow.searchIndex < flow.ctx.searchQueries.length) {
                log.info('controller.search-again', {
                    query: flow.ctx.searchQueries[flow.searchIndex]
                });
                nextWindowQuery(flow, webResult, null, next, args);
                return;
            }
            // The window fallback is a data problem, not a second opinion:
            // every candidate was for the wrong date. Ask for the next date
            // before giving up, even when Clef was confident about the first
            // set.
            answerResult(flow, webResult, next, args, function(wr, lastOutside, nx, ag) {
                nextWindowQuery(flow, wr, lastOutside, nx, ag);
            });
        }
        decideNext();
    });
}

function handle(ctx, tool, result, usedArgs, deps) {
    // A structured schedule page already gave the one answer this flow would
    // otherwise spend a controller call and a synthesis pass to read. The
    // event was remembered in websearch.run, so follow-ups can use it too.
    if (result && result.data && result.data.event) {
        deps.finish(result.text || eventLookup.eventText(result.data.event));
        return;
    }
    var flow = createFlow(ctx, tool, result, usedArgs, deps);
    handleWebResult(flow, result, usedArgs);
}

exports.handle = handle;
exports.resolveArgs = resolveArgs;
exports.onExtractIssue = onExtractIssue;
exports.focusResult = focusResult;
exports.sourceCandidates = sourceCandidates;
exports.evidenceResult = evidenceResult;
exports.attachEvidence = attachEvidence;
exports.missingNeeds = missingNeeds;
exports.missingQuery = missingQuery;
exports.upgradePlanFromExtraction = upgradePlanFromExtraction;
exports.rememberEvent = rememberEvent;
exports.MAX_CANDIDATE_ATTEMPTS = MAX_CANDIDATE_ATTEMPTS;
exports.MAX_FACT_EXTRACTIONS = MAX_FACT_EXTRACTIONS;
exports.factExtractionAffordable = factExtractionAffordable;
