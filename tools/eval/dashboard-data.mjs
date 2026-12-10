/**
 * Dashboard data collection and normalization.
 *
 * Reads the eval reports in tools/eval/out, normalizes every family into
 * dashboard entries, and annotates failures (state gaps, route signals,
 * extraction signals). Rendering lives in dashboard.mjs; the HTML/CSS/JS
 * template is dashboard-template.html.
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, die } from './config.mjs';
import {
    QUESTIONS, MULTI, CONTEXT, WEATHER, CONVERT, TIMER, AGENDA, FIND_PHONE,
    MESSAGES, SMART_HOME, PAIRS, SCOPES, CALC, NEARBY, DIRECTIONS,
} from './cases.mjs';
import { CLEAN, EDIT, SCENARIOS } from './notes-cases.mjs';


function readText(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        return '';
    }
}

function readJson(file) {
    try {
        return JSON.parse(readText(file));
    } catch (error) {
        return null;
    }
}

function trim(value) {
    return String(value == null ? '' : value).replace(/^\s+|\s+$/g, '');
}

function metaOf(data) {
    var meta = (data && data.meta) || {};
    return {
        model: meta.model || '',
        effort: meta.effort || '',
        generatedAt: meta.generatedAt || meta.generated || '',
    };
}

function usageMeta(value) {
    var usage = (value && value.usage) || {};
    var meta = {};
    if (typeof value.ms === 'number') meta.ms = value.ms;
    if (typeof usage.prompt_tokens === 'number') meta.promptTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === 'number') meta.completionTokens = usage.completion_tokens;
    if (typeof usage.total_tokens === 'number') meta.totalTokens = usage.total_tokens;
    if (typeof value.finishReason === 'string') meta.finishReason = value.finishReason;
    if (value.retried) meta.retried = true;
    return meta;
}

function codeBlockAfter(body, label) {
    var index = body.indexOf(label + ':');
    if (index === -1) return '';
    var rest = body.slice(index + label.length + 1);
    var match = rest.match(/```\n([\s\S]*?)\n```/);
    return match ? match[1] : '';
}

function tableRows(text, group) {
    var re = new RegExp('^### ' + group + '\\n\\n\\| case \\| result \\| note \\|\\n' +
        '\\| --- \\| --- \\| --- \\|\\n((?:\\|.*\\|\\n?)*)', 'm');
    var match = text.match(re);
    var rows = {};
    if (!match) return rows;
    var lines = match[1].split('\n');
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line || line.charAt(0) !== '|') continue;
        var cells = line.split('|').slice(1, -1);
        if (cells.length < 2) continue;
        var id = trim(cells[0]);
        if (!id || id === 'case') continue;
        rows[id] = {
            result: trim(cells[1]),
            note: trim(cells[2] || ''),
        };
    }
    return rows;
}

export function parseNotesReport(file, text) {
    var modelMatch = text.match(/^# Notes evaluation: (.+)$/m);
    var effortMatch = text.match(/^- effort: `?([^`\n]+)`?$/m);
    var generatedMatch = text.match(/^- generated: (.+)$/m);
    var runsMatch = text.match(/^- runs: (.*)$/m);
    var model = modelMatch ? trim(modelMatch[1]) : '';
    var effort = effortMatch ? trim(effortMatch[1]) : '';
    var generatedAt = generatedMatch ? trim(generatedMatch[1]) : '';
    var results = {};
    var groups = ['clean', 'edit', 'router'];
    for (var g = 0; g < groups.length; g++) {
        var rows = tableRows(text, groups[g]);
        for (var id in rows) {
            if (Object.prototype.hasOwnProperty.call(rows, id)) {
                results[groups[g] + '/' + id] = rows[id];
            }
        }
    }

    var entries = [];
    var detailsStart = text.indexOf('## Details');
    var details = detailsStart === -1 ? text : text.slice(detailsStart);
    var parts = details.split(/^### /m);
    for (var i = 1; i < parts.length; i++) {
        var part = parts[i];
        var firstLine = part.split('\n')[0];
        var heading = firstLine.match(/^(clean|edit|router) \/ (.+)$/);
        if (!heading) continue;
        var group = heading[1];
        var id = trim(heading[2]);
        var body = part.slice(firstLine.length);
        var before = codeBlockAfter(body, 'Before');
        var after = codeBlockAfter(body, 'After');
        var instructionMatch = body.match(/^Instruction: (.*)$/m);
        var extractedMatch = body.match(/^Extracted: (.*)$/m);
        var titleMatch = body.match(/^Title: (.*)$/m);
        var content = codeBlockAfter(body, 'Content');
        var items = codeBlockAfter(body, 'Items');
        var result = results[group + '/' + id] || {};
        var extra = [];
        if (instructionMatch) {
            extra.push({ label: 'Instruction', text: trim(instructionMatch[1]) });
        }
        if (extractedMatch) {
            extra.push({ label: 'Extracted', text: trim(extractedMatch[1]) });
        }
        if (titleMatch) {
            extra.push({ label: 'Title', text: trim(titleMatch[1]) });
        }
        if (content) {
            extra.push({ label: 'Content', text: trim(content) });
        }
        if (items) {
            extra.push({ label: 'Items', text: trim(items) });
        }
        entries.push({
            key: file + ':' + group + '/' + id,
            kind: 'notes',
            source: file,
            model: model,
            effort: effort,
            generatedAt: generatedAt,
            title: group + ' / ' + id,
            subtitle: result.note || '',
            result: result.result || '',
            promptBlocks: [{ label: 'Before', text: before }],
            responseBlocks: [{
                label: group === 'router' ? 'Routed to' : 'After',
                text: after,
                meta: {},
            }],
            extraBlocks: extra,
            metrics: [],
            trace: null,
            raw: null,
        });
    }

    return {
        kind: 'notes',
        model: model,
        effort: effort,
        generatedAt: generatedAt,
        runs: runsMatch ? trim(runsMatch[1]) : '',
        entries: entries,
    };
}

function pairEntries(file, data) {
    var meta = metaOf(data);
    var entries = [];
    var pairs = data.perPair || [];
    for (var i = 0; i < pairs.length; i++) {
        var pair = pairs[i];
        var responses = [];
        if (pair.turn1) {
            responses.push({
                label: 'Turn 1 answer',
                text: pair.turn1.text || '',
                meta: usageMeta(pair.turn1),
            });
        }
        if (pair.fast) {
            responses.push({
                label: 'Follow-up: fast (no history)',
                text: pair.fast.text || '',
                meta: usageMeta(pair.fast),
            });
        }
        if (pair.history) {
            responses.push({
                label: 'Follow-up: history',
                text: pair.history.text || '',
                meta: usageMeta(pair.history),
            });
        }
        entries.push({
            key: file + ':' + pair.id,
            kind: 'pairs',
            source: file,
            model: meta.model,
            effort: meta.effort,
            generatedAt: meta.generatedAt,
            title: pair.id + ' — ' + (pair.q2 || ''),
            subtitle: pair.expect || '',
            result: '',
            promptBlocks: [
                { label: 'Turn 1', text: pair.q1 || '' },
                { label: 'Turn 2', text: pair.q2 || '' },
            ],
            responseBlocks: responses,
            extraBlocks: [
                pair.search2 ? { label: 'Search 2 query', text: pair.search2 } : null,
                pair.expect ? { label: 'Expected', text: pair.expect } : null,
            ].filter(Boolean),
            metrics: [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function wikipediaEntries(file, data) {
    var meta = metaOf(data);
    var entries = [];
    var questions = data.perQuestion || [];
    for (var i = 0; i < questions.length; i++) {
        var q = questions[i];
        var responses = [];
        var brave = q.brave || {};
        var wikipedia = q.wikipedia || {};
        responses.push({ label: 'Brave', text: brave.text || '', meta: usageMeta(brave) });
        responses.push({ label: 'Wikipedia', text: wikipedia.text || '', meta: usageMeta(wikipedia) });
        var extra = [];
        if (q.probe) extra.push({ label: 'Probe', text: q.probe });
        var evidence = q.wikipediaEvidence && q.wikipediaEvidence.results;
        if (evidence && evidence.length) {
            extra.push({
                label: 'Wikipedia evidence',
                text: evidence.map(function(result) {
                    return (result.title || '') + ': ' + (result.description || '');
                }).join('\n\n'),
            });
        }
        entries.push({
            key: file + ':' + q.id,
            kind: 'wikipedia',
            source: file,
            model: meta.model,
            effort: meta.effort,
            generatedAt: meta.generatedAt,
            title: (q.id || 'question') + ' — ' + (q.question || ''),
            subtitle: q.probe || '',
            result: '',
            promptBlocks: [{ label: 'Prompt', text: q.question || '' }],
            responseBlocks: responses,
            extraBlocks: extra,
            metrics: [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function contextVerdict(item, record) {    if (record.stage === 'preflight') return 'ALLOW';
    if (record.stage === 'tool') return 'INFO';
    if (item.expectContext) {
        if (record.stage === 'chat' && record.sentinel !== 1) return 'DUP';
        if (record.sentinel > 1) return 'DUP';
        return record.sentinel === 1 ? 'OK' : 'PASS';
    }
    return record.sentinel === 0 ? 'PASS' : 'LEAK';
}

function formatStep(step) {
    var lines = [];
    if (step.step === 'clef') {
        lines.push('Stage: ' + (step.stage || 'clef'));
        if (step.state) lines.push('State:\n' + step.state);
        if (step.questions && step.questions.length) {
            lines.push('Questions: ' + step.questions.join(', '));
        }
        if (step.answers) lines.push('Answers:\n' + JSON.stringify(step.answers, null, 2));
        if (step.error) lines.push('Error:\n' + JSON.stringify(step.error, null, 2));
        return lines.join('\n\n');
    }
    if (step.step === 'clairic') {
        lines.push('Stage: ' + (step.stage || 'extract'));
        if (step.state) lines.push('State:\n' + step.state);
        if (step.fields && step.fields.length) {
            lines.push('Fields: ' + step.fields.join(', '));
        }
        if (step.answers) lines.push('Answers:\n' + JSON.stringify(step.answers, null, 2));
        if (step.error) lines.push('Error:\n' + JSON.stringify(step.error, null, 2));
        return lines.join('\n\n');
    }
    if (step.step === 'tool') {
        lines.push('Tool: ' + (step.name || 'tool'));
        lines.push('Arguments:\n' + JSON.stringify(step.args || {}, null, 2));
        lines.push('Result: ' + (step.ok ? 'ok' : 'failed') +
            (step.source ? ' (' + step.source + ')' : ''));
        if (step.error) lines.push('Error: ' + step.error);
        if (step.text) lines.push('Text:\n' + step.text);
        if (step.data) lines.push('Data:\n' + JSON.stringify(step.data, null, 2));
        return lines.join('\n\n');
    }
    if (step.step === 'chat') {
        lines.push('Model: ' + (step.model || ''));
        lines.push('Tools offered: ' + ((step.tools || []).join(', ') || 'none'));
        if (step.messages) {
            lines.push('Messages:\n' + step.messages.map(function(message) {
                return message.role.toUpperCase() + ':\n' + message.content;
            }).join('\n\n'));
        }
        if (step.toolCalls && step.toolCalls.length) {
            lines.push('Tool calls:\n' + JSON.stringify(step.toolCalls, null, 2));
        }
        if (step.text) lines.push('Reply:\n' + step.text);
        if (step.error) lines.push('Error:\n' + JSON.stringify(step.error, null, 2));
        return lines.join('\n\n');
    }
    return JSON.stringify(step, null, 2);
}

// ---------------------------------------------------------------------------
// Pipeline signals
//
// The dashboard is a diagnostic tool, not just a scoreboard. Keep the
// structured decisions the pipeline made (which tool Clef chose, what Clairic
// extracted, and the exact state each stage saw) so the page can answer
// "was this a model failure or a state failure?" without reading JSON dumps.
// ---------------------------------------------------------------------------

var CASE_INDEX = {};
function indexCases(kind, list) {
    for (var i = 0; i < (list || []).length; i++) {
        var item = list[i];
        if (item && item.id) CASE_INDEX[kind + ':' + item.id] = item;
    }
}
indexCases('question', QUESTIONS);
indexCases('multi', MULTI);
indexCases('context', CONTEXT);
indexCases('weather', WEATHER);
indexCases('convert', CONVERT);
indexCases('timer', TIMER);
indexCases('agenda', AGENDA);
indexCases('find-phone', FIND_PHONE);
indexCases('messages', MESSAGES);
indexCases('smart-home', SMART_HOME);
indexCases('pair', PAIRS);
indexCases('scope', SCOPES);
indexCases('calc', CALC);
indexCases('nearby', NEARBY);
indexCases('directions', DIRECTIONS);
indexCases('clean', CLEAN);
indexCases('edit', EDIT);
indexCases('notes', SCENARIOS);

function expectedKeys(item) {
    var expected = {};
    if (!item) return expected;
    var keys = [
        'expectTool', 'forbidTool', 'expectRecipient', 'expectTextContains',
        'expectTextExcludes', 'expectConnection', 'expectSendTextContains',
        'expectContactName', 'expectReplyContains', 'expectErrorContains',
        'expectNoSend', 'expectFrom', 'expectTo', 'expectResult',
        'expectMode', 'expectIndex', 'expectClock', 'expectMinute',
        'expectDuration', 'expectDestination', 'expectTravel',
        'expectRefusal', 'expectAttribution', 'expectUnit', 'requireTools',
        'expectProvider', 'expectAction', 'expectArgs', 'expectCalls',
        'expectNoCalls', 'expectCatalogContains', 'expectClairicCalls',
        'expectClefCalls', 'expectDeviceCountAtLeast',
        'expectType', 'expectItems', 'expectCalendarCalls', 'expectWindow',
        'expectReplyKind', 'expectOrder', 'expectAbsent', 'expectContains',
        'expectErrorCode', 'expectFocus',
    ];
    for (var i = 0; i < keys.length; i++) {
        if (item[keys[i]] !== undefined) expected[keys[i]] = item[keys[i]];
    }
    return expected;
}

function expectationFor(entry) {
    var id = entry.caseId || '';
    var kind = entry.caseKind || '';
    var item = id ? CASE_INDEX[kind + ':' + id] : null;
    return expectedKeys(item);
}

// A case can be kept in the eval set but left out of the bench index because
// the app could not supply what the model needed. That is an app failure, not
// a model failure: it still counts as a failure in triage, but model-score does
// not charge it to the LLM.
function appFailuresFor(entry) {
    var id = entry.caseId || '';
    var kind = entry.caseKind || '';
    var item = id ? CASE_INDEX[kind + ':' + id] : null;
    if (!item) return [];
    var failures = [];
    if (item.excluded) failures.push({ turn: null, owner: 'app', reason: item.excluded });
    if (item.excluded1) failures.push({ turn: 1, owner: 'app', reason: item.excluded1 });
    if (item.excluded2) failures.push({ turn: 2, owner: 'app', reason: item.excluded2 });
    return failures;
}

function compactStageAnswer(answer) {
    var out = {};
    if (!answer) return out;
    var keys = ['type', 'choice', 'value', 'noul', 'confidence', 'valid', 'complete',
        'grounding_method', 'span', 'p_null', 'raw'];
    for (var i = 0; i < keys.length; i++) {
        if (answer[keys[i]] !== undefined) out[keys[i]] = answer[keys[i]];
    }
    if (answer.probabilities) out.probabilities = answer.probabilities;
    return out;
}

function compactStageAnswers(answers) {
    var out = {};
    for (var key in (answers || {})) {
        if (Object.prototype.hasOwnProperty.call(answers, key)) {
            out[key] = compactStageAnswer(answers[key]);
        }
    }
    return out;
}

function stageFromStep(step, turn) {
    if (!step || !step.step) return null;
    if (step.step === 'clef') {
        return {
            kind: 'clef',
            stage: step.stage || 'clef',
            turn: turn || 1,
            state: step.state || '',
            questions: step.questions || [],
            answers: compactStageAnswers(step.answers),
            error: step.error || null,
        };
    }
    if (step.step === 'clairic') {
        return {
            kind: 'clairic',
            stage: step.stage || 'extract',
            turn: turn || 1,
            state: step.state || '',
            fields: step.fields || [],
            answers: compactStageAnswers(step.answers),
            error: step.error || null,
        };
    }
    if (step.step === 'chat') {
        return {
            kind: 'chat',
            stage: 'chat',
            turn: turn || 1,
            model: step.model || '',
            messages: step.messages || [],
            tools: step.tools || [],
            options: step.options || {},
            text: step.text || '',
            toolCalls: step.toolCalls || [],
            usage: step.usage || null,
            error: step.error || null,
        };
    }
    if (step.step === 'tool') {
        return {
            kind: 'tool',
            stage: 'tool',
            turn: turn || 1,
            name: step.name || '',
            args: step.args || {},
            ok: step.ok !== false,
            error: step.error || null,
            text: step.text || '',
            source: step.source || '',
            data: step.data || null,
        };
    }
    return null;
}

function stagesFromTraces(traces, turn) {
    var stages = [];
    for (var i = 0; i < (traces || []).length; i++) {
        var trace = traces[i] || {};
        if (trace.kind === 'clef' || trace.kind === 'clairic') {
            stages.push({
                kind: trace.kind,
                stage: trace.stage || trace.kind,
                turn: turn || 1,
                state: trace.state || '',
                fields: trace.fields || [],
                answers: compactStageAnswers(trace.answers),
                ms: trace.ms,
                error: trace.error || null,
            });
        }
    }
    return stages;
}

var PRIOR_CUES = /\b(that|those|these|it|its|he|him|his|she|her|they|them|their|this|again|same)\b/i;

function isFollowUpCase(entry, stage) {
    var kind = entry.caseKind || '';
    var turn = stage && stage.turn ? stage.turn : 1;
    // Only later turns of a scripted chain are follow-ups. Turn 1 of a pair or
    // a note scenario is self-contained and should not be flagged for a
    // missing previous conversation.
    if (kind === 'pair' || kind === 'notes') return turn > 1;
    if (kind === 'context' || kind === 'scope') return false;
    // Words like "that" in "text Sarah that I'm late" are grammar, not a
    // follow-up reference. Only use the pronoun cue for free-form chat cases.
    var actionKinds = {
        messages: true, 'find-phone': true, timer: true, agenda: true, convert: true,
        weather: true, nearby: true, directions: true, 'smart-home': true,
    };
    if (actionKinds[kind]) return false;
    return PRIOR_CUES.test(String(entry.prompt || ''));
}

function needsLocation(entry) {
    var kind = entry.caseKind || '';
    var tool = entry.expected && entry.expected.expectTool;
    return kind === 'weather' || kind === 'nearby' || kind === 'directions' ||
        tool === 'weather' || tool === 'location' || tool === 'directions';
}

function needsUnits(entry) {
    return (entry.caseKind || '') === 'convert' ||
        (entry.expected && entry.expected.expectTool === 'convert');
}

function needsWindow(entry) {
    var kind = entry.caseKind || '';
    var tool = entry.expected && entry.expected.expectTool;
    return kind === 'weather' || kind === 'timer' || kind === 'agenda' ||
        tool === 'weather' || tool === 'set_timer' || tool === 'set_alarm' ||
        tool === 'get_agenda' || tool === 'set_reminder';
}

function stateGaps(stage, entry) {
    var gaps = [];
    if (stage.kind === 'tool' || stage.kind === 'chat') return gaps;
    var state = String(stage.state || '');
    if (!state) {
        gaps.push({
            code: 'state-unavailable',
            label: 'state not captured',
            detail: 'This report predates state capture; rerun the eval to inspect the prompt.',
            severity: 'info',
        });
        return gaps;
    }
    var text = state.toLowerCase();
    // The post-tool controller deliberately gets a focused state (question,
    // window and result) rather than the full preflight state. Do not penalise
    // it for fields it was never meant to receive.
    var controller = /controller/.test(String(stage.stage || ''));
    if (!controller && !/current local time:/.test(text)) {
        gaps.push({
            code: 'no-time',
            label: 'no current time',
            detail: 'The stage was not told the current local time.',
            severity: 'warn',
        });
    }
    if (!/(^|\n)(user|question): /i.test(text)) {
        gaps.push({
            code: 'no-prompt',
            label: 'prompt missing from state',
            detail: 'The user prompt was not included in the state string.',
            severity: 'warn',
        });
    }
    // Extraction stages receive resolved references instead of raw history, so
    // a missing "Previous conversation:" block there is intentional. Only the
    // routing/preflight stage is expected to carry conversation history.
    if (!controller && stage.kind === 'clef' &&
        isFollowUpCase(entry, stage) && !/previous conversation:/.test(text)) {
        gaps.push({
            code: 'no-prior',
            label: 'no prior conversation',
            detail: 'This looks like a follow-up, but the state has no previous conversation.',
            severity: 'warn',
        });
    }
    if (!controller && needsLocation(entry) &&
        (/location available: no/.test(text) || /could not provide a position/.test(text))) {
        gaps.push({
            code: 'no-location',
            label: 'no location',
            detail: 'The tool needs a position, but the state says none is available.',
            severity: 'warn',
        });
    }
    if (!controller && needsUnits(entry) && /preferred units: not specified/.test(text)) {
        gaps.push({
            code: 'no-units',
            label: 'units not specified',
            detail: 'A unit conversion was requested, but the state has no preferred units.',
            severity: 'warn',
        });
    }
    if (!controller && needsWindow(entry) && stage.stage !== 'preflight' && !/time window:/.test(text)) {
        gaps.push({
            code: 'no-window',
            label: 'no time window',
            detail: 'This stage usually receives a resolved time window, but the state has none.',
            severity: 'warn',
        });
    }
    return gaps;
}

function uniqueStateGaps(stages) {
    var seen = {};
    var gaps = [];
    for (var i = 0; i < (stages || []).length; i++) {
        for (var g = 0; g < (stages[i].gaps || []).length; g++) {
            var gap = stages[i].gaps[g];
            if (seen[gap.code]) continue;
            seen[gap.code] = true;
            gaps.push(gap);
        }
    }
    return gaps;
}

function routeSignals(entry) {
    var routes = [];
    var expectedTool = entry.expected && entry.expected.expectTool || null;
    for (var i = 0; i < (entry.stages || []).length; i++) {
        var stage = entry.stages[i];
        if (stage.kind !== 'clef') continue;
        var tool = stage.answers && stage.answers.tool;
        if (!tool || !tool.choice) continue;
        routes.push({
            stage: stage.stage,
            turn: stage.turn,
            chosen: tool.choice,
            confidence: tool.confidence == null ? null : tool.confidence,
            probabilities: tool.probabilities || {},
            expected: expectedTool,
            match: expectedTool ? tool.choice === expectedTool : null,
            executed: entry.executedTools || [],
            gaps: stage.gaps || [],
            state: stage.state || '',
        });
    }
    return routes;
}

function extractionSignals(entry) {
    var extractions = [];
    for (var i = 0; i < (entry.stages || []).length; i++) {
        var stage = entry.stages[i];
        if (stage.kind !== 'clairic') continue;
        var fields = [];
        for (var key in (stage.answers || {})) {
            if (!Object.prototype.hasOwnProperty.call(stage.answers, key)) continue;
            var answer = stage.answers[key] || {};
            fields.push({
                field: key,
                value: answer.value !== undefined ? answer.value : (answer.choice !== undefined ? answer.choice : null),
                nullValue: answer.value === null && answer.choice == null,
                confidence: answer.confidence == null ? null : answer.confidence,
                pNull: answer.p_null == null ? null : answer.p_null,
                grounding: answer.grounding_method || null,
                valid: answer.valid !== false,
            });
        }
        extractions.push({
            stage: stage.stage,
            turn: stage.turn,
            fields: fields,
            gaps: stage.gaps || [],
            state: stage.state || '',
        });
    }
    return extractions;
}

function entryCauses(entry) {
    var causes = [];
    var result = String(entry.result || '').toLowerCase();
    var appReasons = (entry.appFailures || []).map(function(failure) {
        return failure.reason || '';
    }).join(' ');
    if ((result === 'pass' || result === 'skipped' || result === 'changed') && !appReasons) {
        return causes;
    }
    // An app failure is still a real failure in the eval view. Tag it so the
    // developer sees where the bug lives, while the bench index separately
    // chooses not to charge it to the model.
    if (appReasons) {
        causes.push('app');
        if (/extract/i.test(appReasons)) causes.push('extraction');
    }
    var failures = (entry.failures || []).join(' ');
    var reply = (entry.responseBlocks || []).map(function(block) { return block.text || ''; }).join(' ');
    var all = failures + ' ' + reply;
    if (/network request|timed out|failed to fetch|econnreset/i.test(all)) causes.push('transport');
    var meaningfulGaps = (entry.stateGaps || []).filter(function(gap) {
        return gap.severity !== 'info';
    });
    if (meaningfulGaps.length) causes.push('state');
    var routeMismatch = (entry.routes || []).some(function(route) {
        return route.match === false;
    });
    if (routeMismatch || /(^|\\s)tool=|forbidden=|routed to /i.test(failures)) causes.push('routing');
    if ((entry.extractions || []).some(function(extraction) {
        return (extraction.gaps || []).length;
    }) || /(^|\\s)(recipient|text|connection|sends|action|contact_name)=/i.test(failures)) {
        causes.push('extraction');
    }
    if (entry.expected && entry.expected.expectTool) {
        for (var i = 0; i < (entry.executedTools || []).length; i++) {
            if (entry.executedTools[i] !== entry.expected.expectTool) causes.push('routing');
        }
    }
    if ((entry.extracted && entry.extracted.issues && entry.extracted.issues.length)) {
        causes.push('extraction');
    }
    if (!causes.length) causes.push('output');
    return causes.filter(function(value, index, list) {
        return list.indexOf(value) === index;
    });
}

function annotateEntry(entry) {
    entry.expected = expectationFor(entry);
    entry.appFailures = appFailuresFor(entry);
    for (var i = 0; i < (entry.stages || []).length; i++) {
        entry.stages[i].gaps = stateGaps(entry.stages[i], entry);
    }
    entry.routes = routeSignals(entry);
    entry.extractions = extractionSignals(entry);
    entry.stateGaps = uniqueStateGaps(entry.stages);
    entry.causes = entryCauses(entry);
    // A known app failure is still a failure. The raw harness `result` may say
    // pass because it never asserted the affected turn, so show the corrected
    // diagnostic status without pretending the case succeeded.
    entry.status = entry.appFailures.length ? 'fail' : entry.result;
    return entry;
}

function e2eEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var item = cases[i];
        var turns = item.turns || [];
        var promptBlocks = [];
        var responseBlocks = [];
        var clef = 0;
        var clairic = 0;
        var chat = 0;
        var toolNames = [];
        var errors = [];
        var replyText = '';
        var steps = [];
        var stages = [];
        for (var t = 0; t < turns.length; t++) {
            var turn = turns[t];
            replyText += ' ' + (turn.reply || '');
            var suffix = turns.length > 1 ? 'Turn ' + (t + 1) : '';
            var stepPrefix = turns.length > 1 ? 'Turn ' + (t + 1) : 'Turn';
            (turn.trace || []).forEach(function(step) {
                var label = stepPrefix + ' · ' + step.step;
                if (step.stage) label += ' · ' + step.stage;
                if (step.name) label += ' · ' + step.name;
                steps.push({
                    label: label,
                    text: formatStep(step),
                    meta: {},
                });
                var stage = stageFromStep(step, t + 1);
                if (stage) stages.push(stage);
            });
            promptBlocks.push({
                label: suffix ? suffix + ' prompt' : 'Prompt',
                text: turn.prompt || '',
            });
            responseBlocks.push({
                label: suffix ? suffix + ' reply' : 'Final reply',
                text: turn.reply || '',
                meta: { ms: turn.ms },
            });
            var calls = turn.calls || {};
            clef += calls.clef || 0;
            clairic += calls.clairic || 0;
            chat += calls.chat || 0;
            toolNames = toolNames.concat(calls.tools || []);
            if (turn.error) errors.push(turn.error);
        }
        var result = errors.length ? 'error' : 'pass';
        if (!errors.length && item.failures && item.failures.length) {
            result = 'fail';
        }
        if (!errors.length && !(item.failures && item.failures.length) &&
            /clarif|what are you asking/i.test(replyText)) {
            result = 'clarification';
        }
        var extraBlocks = [];
        if (errors.length) {
            extraBlocks.push({ label: 'Errors', text: errors.join('\n') });
        }
        if (item.failures && item.failures.length) {
            extraBlocks.push({ label: 'Expectation failures', text: item.failures.join('\n') });
        }
        if (item.notes && item.notes.length) {
            extraBlocks.push({
                label: 'Notes after the run',
                text: item.notes.map(function(note) {
                    var lines = ['Title: ' + (note.title || '(none)')];
                    if (note.content) lines.push('Content: ' + note.content);
                    for (var n = 0; n < (note.items || []).length; n++) {
                        lines.push('Item: ' + note.items[n]);
                    }
                    return lines.join('\n');
                }).join('\n\n'),
            });
        }
        entries.push({
            key: file + ':' + item.id,
            kind: item.kind === 'notes' ? 'notes' : 'e2e',
            source: file,
            model: data.model || '',
            effort: 'low',
            generatedAt: data.generatedAt || '',
            title: item.id + ' — ' + (item.prompt || ''),
            subtitle: item.kind + ' · ' + item.totalMs + ' ms',
            prompt: item.prompt || '',
            caseId: item.id,
            caseKind: item.kind,
            failures: item.failures || [],
            result: result,
            promptBlocks: promptBlocks,
            responseBlocks: responseBlocks,
            extraBlocks: extraBlocks,
            metrics: [
                { label: 'E2E time', value: item.totalMs + ' ms' },
                { label: 'Clef calls', value: String(clef) },
                { label: 'Clairic calls', value: String(clairic) },
                { label: 'Chat calls', value: String(chat) },
                { label: 'Tools', value: toolNames.length ? toolNames.join(', ') : 'none' },
            ].concat(item.notes ? [{ label: 'Notes', value: String(item.notes.length) }] : []),
            steps: steps,
            stages: stages,
            executedTools: toolNames.filter(function(value, index, list) {
                return list.indexOf(value) === index;
            }),
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function contextEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var item = cases[i];
        var prior = [];
        var records = item.records || [];
        for (var r = 0; r < records.length; r++) {
            if (records[r].case && records[r].case.prior) {
                prior = records[r].case.prior;
                break;
            }
        }
        var trace = records.map(function(record) {
            return {
                stage: record.stage,
                chars: record.chars,
                sentinel: record.sentinel,
                verdict: contextVerdict(item, record),
                preview: record.preview || '',
                tool: record.kind === 'tool' ? record.preview : '',
            };
        });
        var failed = trace.some(function(row) {
            return row.verdict === 'LEAK' || row.verdict === 'DUP' ||
                row.verdict === 'BUDGET' || row.verdict === 'ERROR';
        });
        entries.push({
            key: file + ':' + item.id,
            kind: 'context',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: item.id + ' — ' + (item.prompt || ''),
            subtitle: item.expect || '',
            result: item.turn && item.turn.error ? 'error' : (failed ? 'fail' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: item.prompt || '' }],
            responseBlocks: [{
                label: 'Final reply',
                text: (item.turn && item.turn.text) || '',
                meta: typeof item.elapsedMs === 'number' ? { ms: item.elapsedMs } : {},
            }],
            extraBlocks: [
                prior.length ? {
                    label: 'Seeded prior conversation',
                    text: prior.map(function(turn) {
                        return (turn[0] === 'user' ? 'User: ' : 'Assistant: ') + turn[1];
                    }).join('\n'),
                } : null,
                item.expect ? { label: 'Expected', text: item.expect } : null,
            ].filter(Boolean),
            metrics: [],
            trace: trace,
            raw: null,
        });
    }
    return entries;
}

export function decisionText(decision) {
    if (!decision) return 'no decision';
    return 'kind=' + (decision.kind || '-') +
        '  tool=' + (decision.tool || '-') +
        '  needsSynthesis=' + (decision.needsSynthesis ? 'yes' : 'no') +
        '  usesPrior=' + (decision.usesPrior ? 'yes' : 'no');
}

function preflightEntries(file, data) {
    var entries = [];
    var rows = data.rows || [];
    for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var old = row.old || {};
        var current = row.new || {};
        var response = [
            { label: 'Two calls', text: decisionText(old.decision), meta: {} },
            { label: 'Combined', text: decisionText(current.decision), meta: {} },
        ];
        var metrics = [];
        if (old.clef != null || current.clef != null) {
            metrics.push({ label: 'Clef calls', value: old.clef + ' -> ' + current.clef });
        }
        if (old.input != null || current.input != null) {
            metrics.push({ label: 'Input tokens', value: old.input + ' -> ' + current.input });
        }
        if (old.ms != null || current.ms != null) {
            metrics.push({ label: 'Latency', value: Math.round(old.ms) + ' ms -> ' + Math.round(current.ms) + ' ms' });
        }
        entries.push({
            key: file + ':' + row.prompt,
            kind: 'preflight',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: 'Preflight — ' + row.prompt,
            subtitle: row.skipped ? 'skipped: needs resolution' : (row.same ? 'same routing decision' : 'routing decision changed'),
            result: row.skipped ? 'skipped' : (row.same ? 'pass' : 'changed'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: response,
            extraBlocks: [],
            metrics: metrics,
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function routerEntries(file, data) {
    var entries = [];
    var rows = data.rows || [];
    for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var decision = row.decision || {};
        var probabilities = decision.probabilities || {};
        var ranked = Object.keys(probabilities).sort(function(a, b) {
            return probabilities[b] - probabilities[a];
        }).slice(0, 6).map(function(key) {
            return key + '=' + Number(probabilities[key]).toFixed(3);
        }).join('\n');
        entries.push({
            key: file + ':' + row.id,
            kind: 'router',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'router') + ' — ' + (row.prompt || ''),
            subtitle: data.mode === 'multi' ? 'mixed-action routing' : 'follow-up routing',
            result: row.error ? 'error' : '',
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [
                { label: 'Decision', text: row.error || decisionText(decision), meta: {} },
                { label: 'Top probabilities', text: ranked || 'none', meta: {} },
            ],
            extraBlocks: [
                row.prior ? { label: 'Previous conversation', text: row.prior } : null,
                row.expect ? { label: 'Expected', text: row.expect } : null,
            ].filter(Boolean),
            metrics: [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function weatherTraceText(traces) {
    var lines = [];
    for (var i = 0; i < traces.length; i++) {
        var trace = traces[i] || {};
        var parts = [];
        var answers = trace.answers || {};
        Object.keys(answers).forEach(function(key) {
            var answer = answers[key] || {};
            if (answer.value !== undefined && answer.value !== null) {
                parts.push(key + '=' + JSON.stringify(answer.value));
            } else if (answer.choice !== undefined) {
                parts.push(key + '=' + answer.choice);
            } else if (answer.noul !== undefined) {
                parts.push(key + '=' + Number(answer.noul).toFixed(2));
            }
        });
        lines.push(trace.kind + ' ' + trace.stage + ' (' + trace.ms + ' ms)' +
            (parts.length ? ': ' + parts.join(', ') : ''));
    }
    return lines.join('\n');
}

function weatherEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'Window', value: row.window ? row.window.kind : '-' },
            { label: 'Polar', value: row.polar ? 'yes' : 'no' },
            { label: 'When', value: row.when || '-' },
            { label: 'Mode', value: row.mode || '-' },
            { label: 'Index', value: row.index == null ? '-' : String(row.index) },
            { label: 'Selected', value: row.selected || '-' },
            { label: 'Rain', value: row.rainChance == null ? '-' : row.rainChance + '%' +
                (row.rainAmount == null ? '' : ' (' + row.rainAmount + ' mm)') },
            { label: 'Calls', value: row.clef + ' Clef / ' + row.clairic + ' Clairic' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        entries.push({
            key: file + ':' + row.id,
            kind: 'weather',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'weather') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'weather',
            failures: row.failures || [],
            result: row.error ? 'error' : (failureText ? 'fail' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                row.synthesisPayload ? {
                    label: 'Synthesis payload',
                    text: JSON.stringify(row.synthesisPayload, null, 2),
                } : null,
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function timerEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var extracted = row.extracted || {};
        var args = extracted.args || {};
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'Destination', value: row.destination || '-' },
            { label: 'Mode', value: args.mode || '-' },
            { label: 'Seconds', value: row.seconds == null ? '-' : String(row.seconds) },
            { label: 'Ends at', value: row.endsAt || '-' },
            { label: 'Calls', value: row.clef + ' Clef / ' + row.clairicCalls + ' Clairic' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var extractedText = row.extracted ?
            ('mode=' + (args.mode || '-') +
                ' duration=' + (args.duration_seconds == null ? '-' : args.duration_seconds) +
                ' ends_at=' + (args.ends_at || '-') +
                ' time=' + (args.time || '-') +
                ' minute=' + (args.minute == null ? '-' : args.minute) +
                ' destination=' + (args.destination || '-') +
                (extracted.issues && extracted.issues.length ?
                    ' issues=' + extracted.issues.map(function(issue) { return issue.field; }).join(',') : '')) : '';
        entries.push({
            key: file + ':' + row.id,
            kind: 'timer',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'timer') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'timer',
            failures: row.failures || [],
            extracted: row.extracted || null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                extractedText ? { label: 'Extracted arguments', text: extractedText } : null,
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function convertEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var extracted = row.extracted || {};
        var args = extracted.args || {};
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'From', value: row.from || '-' },
            { label: 'To', value: row.to || '-' },
            { label: 'Value', value: row.value == null ? '-' : String(row.value) },
            { label: 'Result', value: row.result == null ? '-' : String(row.result) },
            { label: 'Calls', value: row.clef + ' Clef / ' + row.clairicCalls + ' Clairic' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var extractedText = row.extracted ?
            ('amount=' + (args.amount || '-') + ' from=' + (args.from || '-') +
                ' to=' + (args.to || '-') +
                (extracted.issues && extracted.issues.length ?
                    ' issues=' + extracted.issues.map(function(issue) { return issue.field; }).join(',') : '')) : '';
        entries.push({
            key: file + ':' + row.id,
            kind: 'convert',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'convert') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'convert',
            failures: row.failures || [],
            extracted: row.extracted || null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error && !row.expectedError ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                extractedText ? { label: 'Extracted arguments', text: extractedText } : null,
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function messagesEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var extracted = row.extracted || {};
        var args = extracted.args || {};
        var calls = row.calls || [];
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'Route', value: row.kind || '-' },
            { label: 'Recipient', value: args.recipient || '-' },
            { label: 'Service', value: args.connection || '-' },
            { label: 'Sends', value: String(calls.length) },
            { label: 'Calls', value: row.clef + ' Clef / ' + row.clairicCalls + ' Clairic' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var extractedText = row.extracted ?
            ('recipient=' + (args.recipient || '-') +
                ' service=' + (args.connection || '-') +
                ' text=' + (args.text || '-') +
                (extracted.issues && extracted.issues.length ?
                    ' issues=' + extracted.issues.map(function(issue) { return issue.field; }).join(',') : '')) : '';
        var callText = calls.length ? calls.map(function(call) {
            return (call.action || '-') +
                ' contact_name=' + ((call.args && call.args.contact_name) || '-') +
                ' text=' + ((call.args && call.args.text) || '-');
        }).join('\n') : 'none';
        entries.push({
            key: file + ':' + row.id,
            kind: 'messages',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'messages') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'messages',
            failures: row.failures || [],
            extracted: row.extracted || null,
            result: row.failures && row.failures.length ? 'fail' : 'pass',
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                extractedText ? { label: 'Extracted arguments', text: extractedText } : null,
                { label: 'Bridge call', text: callText },
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: calls.length ? ['send_message'] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function smartHomeEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var calls = row.calls || [];
        var metrics = [
            { label: 'Provider', value: row.provider || '-' },
            { label: 'Action', value: row.action || '-' },
            { label: 'Calls', value: row.clef + ' Clef / ' + row.clairicCalls + ' Clairic' },
            { label: 'Catalog', value: (row.catalogSize || 0) + ' devices' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var callText = calls.length ? calls.map(function(call) {
            return call.provider + ' ' + call.action + ' ' + JSON.stringify(call.args || {});
        }).join('\n') : 'none';
        entries.push({
            key: file + ':' + row.id,
            kind: 'smart-home',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'smart-home') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'smart-home',
            failures: row.failures || [],
            extracted: null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                { label: 'Plugin calls', text: callText },
                row.catalogSample ? { label: 'Catalog sample', text: row.catalogSample } : null,
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: calls.length ? ['smart_home'] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function findPhoneEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var extracted = row.extracted || {};
        var args = extracted.args || {};
        var calls = row.calls || [];
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'Action', value: row.action || '-' },
            { label: 'Calls', value: String(calls.length) },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var extractedText = row.extracted ?
            ('action=' + (args.action || '-') +
                (extracted.issues && extracted.issues.length ?
                    ' issues=' + extracted.issues.map(function(issue) { return issue.field; }).join(',') : '')) : '';
        var callText = calls.length ? calls.map(function(call) {
            return call.kind === 'subscribe' ? 'subscribe(' + call.category + ')' : 'action=' + (call.action || '-');
        }).join('\n') : 'none';
        entries.push({
            key: file + ':' + row.id,
            kind: 'find-phone',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'find-phone') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'find-phone',
            failures: row.failures || [],
            extracted: row.extracted || null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                extractedText ? { label: 'Extracted arguments', text: extractedText } : null,
                { label: 'Phone bridge', text: callText },
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function agendaEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: 'Type', value: row.type || '-' },
            { label: 'Focus', value: (row.extracted && row.extracted.args &&
                row.extracted.args.focus) || '-' },
            { label: 'Items', value: String((row.items || []).length) },
            { label: 'Calendar', value: row.calendarSubscribed ? 'read' : 'skipped' },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var traceText = weatherTraceText(row.traces || []);
        var itemText = (row.items || []).map(function(item) {
            return item.kind + ' | ' + (item.title || '') + ' | ' +
                new Date(item.start).toISOString() +
                (item.location ? ' | ' + item.location : '');
        }).join('\n');
        var callText = (row.calendarCalls || []).map(function(call) {
            return call.kind === 'subscribe' ?
                'subscribe(' + call.category + '/' + call.item + ')' : 'unsubscribe';
        }).join('\n') || 'none';
        entries.push({
            key: file + ':' + row.id,
            kind: 'agenda',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'agenda') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'agenda',
            failures: row.failures || [],
            extracted: row.extracted || null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }],
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                itemText ? { label: 'Agenda items', text: itemText } : null,
                callText !== 'none' ? { label: 'Calendar plugin', text: callText } : null,
                traceText ? { label: 'Live Clef / Clairic', text: traceText } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: stagesFromTraces(row.traces),
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function eventEntries(file, data) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var turns = row.turns || [];
        var first = turns[0] || {};
        var calls = first.calls || {};
        var tools = calls.tools || [];
        var event = null;
        for (var t = 0; t < (first.trace || []).length; t++) {
            var step = first.trace[t];
            if (step.step === 'tool' && step.data && step.data.event) {
                event = step.data.event;
                break;
            }
        }
        var metrics = [
            { label: 'Tools', value: tools.join(', ') || '-' },
            { label: 'Calls', value: (calls.clef || 0) + ' Clef / ' + (calls.clairic || 0) +
                ' Clairic / ' + (calls.chat || 0) + ' chat' },
            { label: 'Event', value: event ? (event.other || event.name || '-') : '-' },
            { label: 'When', value: event && event.when ? new Date(event.when).toISOString() : '-' },
            { label: 'Time', value: (first.ms || 0) + ' ms' },
        ];
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var responseBlocks = [{
            label: 'Reply',
            text: first.reply || first.error || '',
            meta: {},
        }];
        if (turns[1]) {
            responseBlocks.push({
                label: 'Follow-up',
                text: turns[1].reply || turns[1].error || '',
                meta: {},
            });
        }
        entries.push({
            key: file + ':' + row.id,
            kind: 'events',
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || 'events') + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: 'events',
            failures: row.failures || [],
            result: row.failures && row.failures.length ? 'fail' :
                (first.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }].concat(
                row.followUp ? [{ label: 'Follow-up prompt', text: row.followUp }] : []
            ),
            responseBlocks: responseBlocks,
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                event ? { label: 'Structured event', text: JSON.stringify(event, null, 2) } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: [],
            executedTools: tools,
            trace: null,
            raw: null,
        });
    }
    return entries;
}

function proximityEntries(file, data, kind) {
    var entries = [];
    var cases = data.cases || [];
    for (var i = 0; i < cases.length; i++) {
        var row = cases[i];
        var args = row.args || {};
        var live = row.live ? (row.unavailable ? 'unavailable' : row.refusal ? 'refused' : row.clarification ? 'clarify' : 'ok') : 'off';
        var metrics = [
            { label: 'Tool', value: row.tool || '-' },
            { label: kind === 'directions' ? 'Travel' : 'Mode', value: kind === 'directions' ? (row.travelMode || '-') : (args.mode || '-') },
            { label: 'Query', value: args.query || '-' },
            { label: 'Enabled', value: row.enabled ? 'yes' : 'no' },
            { label: 'Live', value: live },
            { label: 'Time', value: row.ms + ' ms' },
        ];
        if (row.attribution) {
            metrics.push({ label: 'Attribution', value: row.attribution });
        }
        var failureText = row.failures && row.failures.length ? row.failures.join('\n') : '';
        var responseBlocks = [{ label: 'Reply', text: row.reply || row.error || '', meta: {} }];
        if (row.attribution) {
            responseBlocks.push({ label: 'Attribution footer', text: row.attribution, meta: {} });
        }
        entries.push({
            key: file + ':' + row.id,
            kind: kind,
            source: file,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            title: (row.id || kind) + ' — ' + (row.prompt || ''),
            subtitle: row.expect || '',
            prompt: row.prompt || '',
            caseId: row.id,
            caseKind: kind,
            failures: row.failures || [],
            extracted: row.args ? { args: row.args, issues: [] } : null,
            result: row.failures && row.failures.length ? 'fail' :
                (row.error ? 'error' : 'pass'),
            promptBlocks: [{ label: 'Prompt', text: row.prompt || '' }],
            responseBlocks: responseBlocks,
            extraBlocks: [
                row.expect ? { label: 'Expected', text: row.expect } : null,
                failureText ? { label: 'Failures', text: failureText } : null,
                row.args ? { label: 'Extracted arguments', text: JSON.stringify(row.args, null, 2) } : null,
            ].filter(Boolean),
            metrics: metrics,
            stages: [],
            executedTools: row.tool ? [row.tool] : [],
            trace: null,
            raw: null,
        });
    }
    return entries;
}

export function normalizeReport(file, data) {
    if (data && data.family === 'nearby' && data.cases && data.cases.length) {
        return {
            kind: 'nearby',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: proximityEntries(file, data, 'nearby'),
        };
    }
    if (data && data.family === 'directions' && data.cases && data.cases.length) {
        return {
            kind: 'directions',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: proximityEntries(file, data, 'directions'),
        };
    }
    if (data && data.family === 'timer' && data.cases && data.cases.length) {
        return {
            kind: 'timer',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: timerEntries(file, data),
        };
    }
    if (data && data.family === 'convert' && data.cases && data.cases.length) {
        return {
            kind: 'convert',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: convertEntries(file, data),
        };
    }
    if (data && data.family === 'agenda' && data.cases && data.cases.length) {
        return {
            kind: 'agenda',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: agendaEntries(file, data),
        };
    }
    if (data && data.family === 'events' && data.cases && data.cases.length) {
        return {
            kind: 'events',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: eventEntries(file, data),
        };
    }
    if (data && (data.family === 'find-phone' || data.family === 'find_phone') &&
        data.cases && data.cases.length) {
        return {
            kind: 'find-phone',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: findPhoneEntries(file, data),
        };
    }
    if (data && data.family === 'messages' && data.cases && data.cases.length) {
        return {
            kind: 'messages',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: messagesEntries(file, data),
        };
    }
    if (data && data.family === 'smart-home' && data.cases && data.cases.length) {
        return {
            kind: 'smart-home',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: smartHomeEntries(file, data),
        };
    }
    if (data && data.cases && data.cases.length && data.cases[0].available !== undefined) {
        var proximityKind = data.cases[0].travelMode !== undefined ? 'directions' : 'nearby';
        return {
            kind: proximityKind,
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: proximityEntries(file, data, proximityKind),
        };
    }
    if (data && data.cases && data.cases.length && data.cases[0].when !== undefined) {
        return {
            kind: 'weather',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: weatherEntries(file, data),
        };
    }
    if (data && data.rows && data.prompts && data.totals) {
        return {
            kind: 'preflight',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: preflightEntries(file, data),
        };
    }
    if (data && data.rows && (data.mode === 'multi' || data.mode === 'pairs')) {
        return {
            kind: 'router',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: routerEntries(file, data),
        };
    }

    var meta = metaOf(data);
    if (data && data.perPair) {
        return {
            kind: 'pairs',
            model: meta.model,
            effort: meta.effort,
            generatedAt: meta.generatedAt,
            entries: pairEntries(file, data),
        };
    }
    if (data && data.perQuestion) {
        var first = data.perQuestion[0] || {};
        if (first.brave || first.wikipedia) {
            return {
                kind: 'wikipedia',
                model: meta.model,
                effort: meta.effort,
                generatedAt: meta.generatedAt,
                entries: wikipediaEntries(file, data),
            };
        }
    }
    if (data && data.cases && data.model) {
        return {
            kind: data.cases.length && data.cases.every(function(item) { return item.kind === 'notes'; }) ? 'notes' : 'e2e',
            model: data.model,
            effort: 'low',
            generatedAt: data.generatedAt || '',
            entries: e2eEntries(file, data),
        };
    }
    if (data && data.cases && data.checks) {
        var contextEntriesList = contextEntries(file, data);
        if (data.checks) {
            var extra = [];
            if (data.failures && data.failures.length) {
                extra.push({ label: 'Failures', text: data.failures.join('\n') });
            }
            contextEntriesList.push({
                key: file + ':checks',
                kind: 'context',
                source: file,
                model: '',
                effort: '',
                generatedAt: data.generatedAt || '',
                title: 'Context payload checks',
                subtitle: 'Controller and history budgets',
                result: data.failures && data.failures.length ? 'fail' : 'pass',
                promptBlocks: [],
                responseBlocks: [
                    {
                        label: 'Controller payload',
                        text: JSON.stringify(data.checks.controller || {}, null, 2),
                        meta: {},
                    },
                    {
                        label: 'History window',
                        text: JSON.stringify(data.checks.history || {}, null, 2),
                        meta: {},
                    },
                ],
                extraBlocks: extra,
                metrics: [],
                trace: null,
                raw: null,
            });
        }
        return {
            kind: 'context',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: contextEntriesList,
            checks: data.checks,
            failures: data.failures || [],
        };
    }
    return null;
}

export function readDashboardData(file) {
    var text = readText(file);
    if (!text) return null;
    var match = text.match(/<script id="eval-data" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return null;
    try {
        return JSON.parse(match[1]);
    } catch (error) {
        return null;
    }
}

// The eval reports live in a gitignored output directory, but the checked-in
// dashboard is the durable copy of the bench. If a random eval run or a fresh
// machine leaves out/ without catalog-report.json or model-scores, reuse the
// last published bench rather than silently replacing it with an empty one.
export function reuseBenchData(data, file) {
    var previous = readDashboardData(file);
    if (!previous) return data;
    var reused = [];
    if (!data.catalog && previous.catalog) {
        data.catalog = previous.catalog;
        reused.push('catalog');
    }
    if ((!data.scores || !data.scores.length) &&
        Array.isArray(previous.scores) && previous.scores.length) {
        data.scores = previous.scores;
        reused.push(previous.scores.length + ' model score' + (previous.scores.length === 1 ? '' : 's'));
    }
    if (reused.length) {
        console.log('bench: out/ has no ' + reused.join(' or ') +
            '; reused the previous dashboard values from ' + file);
    }
    return data;
}

export function collectDashboard(outDir) {
    var files = [];
    try {
        files = fs.readdirSync(outDir).sort();
    } catch (error) {
        die('cannot read ' + outDir + ': ' + error.message);
    }

    var reports = [];
    var entries = [];
    var skipped = [];
    for (var i = 0; i < files.length; i++) {
        var file = files[i];
        var full = path.join(outDir, file);
        if (/^eval-report-.*\.json$/.test(file)) {
            var data = readJson(full);
            var normalized = data ? normalizeReport(file, data) : null;
            if (normalized) reports.push({ file: file, kind: normalized.kind, model: normalized.model, effort: normalized.effort, generatedAt: normalized.generatedAt, count: normalized.entries.length });
            if (normalized) entries = entries.concat(normalized.entries);
            else skipped.push(file);
            continue;
        }
        if (file === 'context-report.json' || /^wikipedia-regression-.*\.json$/.test(file)) {
            var contextData = readJson(full);
            var contextNormalized = contextData ? normalizeReport(file, contextData) : null;
            if (contextNormalized) {
                reports.push({ file: file, kind: contextNormalized.kind, model: contextNormalized.model, effort: contextNormalized.effort, generatedAt: contextNormalized.generatedAt, count: contextNormalized.entries.length });
                entries = entries.concat(contextNormalized.entries);
            } else {
                skipped.push(file);
            }
            continue;
        }
        if (/^(e2e-report|preflight-report|router-report|router-multi-report|weather-report|convert-report|timer-report|agenda-report|events-report|nearby-report|directions-report|messages-report|find-phone-report|smart-home-report)\.json$/.test(file)) {
            var runData = readJson(full);
            if (runData && !runData.family) {
                if (file === 'nearby-report.json') runData.family = 'nearby';
                if (file === 'directions-report.json') runData.family = 'directions';
                if (file === 'events-report.json') runData.family = 'events';
            }
            var runNormalized = runData ? normalizeReport(file, runData) : null;
            if (runNormalized) {
                reports.push({ file: file, kind: runNormalized.kind, model: runNormalized.model, effort: runNormalized.effort, generatedAt: runNormalized.generatedAt, count: runNormalized.entries.length });
                entries = entries.concat(runNormalized.entries);
            } else {
                skipped.push(file);
            }
            continue;
        }
        if (/^notes-report-.*\.md$/.test(file)) {
            var notes = parseNotesReport(file, readText(full));
            if (notes.entries.length) {
                reports.push({ file: file, kind: 'notes', model: notes.model, effort: notes.effort, generatedAt: notes.generatedAt, count: notes.entries.length });
                entries = entries.concat(notes.entries);
            } else {
                skipped.push(file);
            }
            continue;
        }
        if (file === 'catalog-report.json') {
            continue;
        }
        if (/\.json$/.test(file) && !/\.key\.json$/.test(file)) {
            skipped.push(file);
        }
    }

    var unique = {};
    for (var u = 0; u < entries.length; u++) {
        var current = entries[u];
        var score = (current.promptBlocks || []).concat(current.responseBlocks || [])
            .reduce(function(total, block) { return total + String(block.text || '').length; }, 0);
        var previous = unique[current.key];
        if (!previous) {
            unique[current.key] = { entry: current, score: score };
            continue;
        }
        if (score > previous.score) {
            unique[current.key] = { entry: current, score: score };
        }
    }
    var deduped = [];
    for (var d = 0; d < entries.length; d++) {
        if (unique[entries[d].key].entry === entries[d]) {
            deduped.push(entries[d]);
        }
    }
    entries = deduped.map(annotateEntry);

    entries.sort(function(a, b) {
        var ak = (a.kind || '') + '\u0000' + (a.model || '') + '\u0000' + (a.effort || '');
        var bk = (b.kind || '') + '\u0000' + (b.model || '') + '\u0000' + (b.effort || '');
        if (ak !== bk) return ak < bk ? -1 : 1;
        return String(a.title || '').localeCompare(String(b.title || ''));
    });

    var catalog = null;
    var catalogFile = path.join(outDir, 'catalog-report.json');
    if (fs.existsSync(catalogFile)) {
        catalog = readJson(catalogFile);
    }

    // One record per evaluated model, written by tools/eval/model-score.mjs.
    var scores = [];
    var scoreDir = path.join(outDir, 'model-scores');
    if (fs.existsSync(scoreDir)) {
        for (var scoreFile of fs.readdirSync(scoreDir)) {
            if (!/\.json$/.test(scoreFile)) continue;
            try {
                scores.push(readJson(path.join(scoreDir, scoreFile)));
            } catch (error) {
                skipped.push('model-scores/' + scoreFile);
            }
        }
    }

    return {
        generatedAt: new Date().toISOString(),
        reports: reports,
        entries: entries,
        catalog: catalog,
        scores: scores,
        skipped: skipped,
    };
}

