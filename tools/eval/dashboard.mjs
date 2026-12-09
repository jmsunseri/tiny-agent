#!/usr/bin/env node
/**
 * Build a static HTML dashboard from the eval artifacts in tools/eval/out.
 *
 * The output is self-contained: every report, prompt and response is embedded
 * in the HTML, so it opens from file:// with no server and no external assets.
 * By default it writes docs/eval-dashboard.html so the page can be checked in
 * and served by GitHub Pages.
 *
 * Usage:
 *   npm run eval:dashboard
 *   node tools/eval/dashboard.mjs --out=/tmp/tiny-eval.html
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { OUT_DIR, REPO_ROOT, die } from './config.mjs';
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

var HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tiny Agent Bench</title>
<link rel="icon" type="image/svg+xml" href="__ICON__">
<style>
:root {
  color-scheme: dark;
  --bg: #0b1020;
  --panel: #141a2d;
  --panel-2: #1b2340;
  --line: #2b3555;
  --text: #e7eaf3;
  --muted: #98a2bd;
  --accent: #7dd3fc;
  --accent-2: #a78bfa;
  --good: #6ee7b7;
  --bad: #fca5a5;
  --warn: #fcd34d;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: radial-gradient(1200px 700px at 10% -10%, #1b2a52 0%, var(--bg) 55%);
  color: var(--text);
  font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}
header {
  padding: 24px 28px 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  align-items: end;
  justify-content: space-between;
}
h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
h1 span { color: var(--accent); }
.sub { color: var(--muted); font-size: 12px; margin-top: 4px; }
.brand { display: flex; align-items: center; gap: 12px; }
.logo { width: 42px; height: 42px; border-radius: 11px; overflow: hidden; flex: none; box-shadow: 0 6px 20px rgba(0,0,0,0.35); }
.logo svg { display: block; width: 42px; height: 42px; }
.view-tabs { display: flex; gap: 6px; padding: 10px 28px 0; border-bottom: 1px solid var(--line); }
.view-tab {
  appearance: none; border: 1px solid var(--line); border-bottom: 0;
  background: transparent; color: var(--muted); padding: 8px 13px;
  border-radius: 8px 8px 0 0; font: inherit; cursor: pointer;
}
.view-tab:hover { color: var(--text); background: var(--panel); }
.view-tab.active { color: var(--text); background: var(--panel); border-color: var(--accent); }
.view[hidden] { display: none; }
.models-view { padding: 24px 28px 60px; }
.models-head h2 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.02em; }
.models-head p { margin: 0 0 18px; color: var(--muted); }
.model-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; }
.model-card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px; }
.model-card h3 { margin: 0 0 8px; font-size: 13px; }
.model-card .big { font-size: 26px; font-weight: 700; }
.model-card .muted { color: var(--muted); font-size: 12px; }
.model-table-wrap { margin-top: 18px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow: auto; }
.model-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.model-table th, .model-table td { padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.model-table th { color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; }
.model-table tr:last-child td { border-bottom: 0; }
.model-table code { color: #c7d2fe; }
.model-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.score-table td { vertical-align: middle; }
.score-table td:first-child code { white-space: nowrap; }
.score-table .idx { font-weight: 700; font-size: 13px; color: var(--text); }
.score-table tbody tr { cursor: pointer; }
.score-table tbody tr:hover { background: rgba(255, 255, 255, 0.03); }
.model-detail { margin-top: 16px; border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; background: var(--panel); }
.detail-head { display: flex; align-items: flex-start; gap: 14px; justify-content: space-between; }
.detail-head h3 { margin: 0 0 2px; font-size: 15px; }
.detail-index .big { font-size: 28px; font-weight: 700; }
.detail-close { background: transparent; border: 1px solid var(--line); color: var(--muted); border-radius: 6px; padding: 4px 10px; cursor: pointer; font: inherit; font-size: 12px; }
.detail-close:hover { color: var(--text); border-color: var(--muted); }
.detail-math { font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
.case-group { margin: 18px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
.case-group .muted { text-transform: none; letter-spacing: 0; font-size: 11px; }
.case-card { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 8px 0; background: rgba(255, 255, 255, 0.015); }
.case-card.target { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.18); }
.case-link { margin-left: auto; background: transparent; border: 1px solid var(--line); color: var(--muted); border-radius: 6px; padding: 2px 6px; cursor: pointer; line-height: 0; }
.case-link:hover { color: var(--text); border-color: var(--muted); }
.case-link.copied { color: var(--accent); border-color: var(--accent); }
.case-card.fail { border-color: rgba(248, 113, 113, 0.45); }
.case-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.chip { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; border: 1px solid var(--line); }
.chip.ok { color: var(--good); border-color: rgba(52, 211, 153, 0.4); }
.chip.bad { color: #f87171; border-color: rgba(248, 113, 113, 0.4); }
.chip.skip { color: var(--muted); }
.block-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-top: 10px; }
.block-text { font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; }
.block-text.bad-text { color: #f87171; }
details.inputs { margin-top: 10px; }
details.inputs > summary { cursor: pointer; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
details.inputs > summary:hover { color: var(--text); }
.msg-role { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-top: 8px; }
.msg-text { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.45; background: #0a1120; border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; margin: 4px 0 0; max-height: 260px; overflow: auto; }
.msg-text.reply { border-color: rgba(52, 211, 153, 0.35); }
.index-explainer { margin-top: 18px; border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; background: var(--panel); }
.index-explainer summary { cursor: pointer; font-weight: 600; font-size: 13px; }
.index-explainer .explainer-body { font-size: 13px; line-height: 1.6; }
.index-explainer ul { margin: 8px 0; padding-left: 18px; }
.meter { display: inline-block; width: 56px; height: 5px; border-radius: 3px; background: #1f2937; overflow: hidden; vertical-align: middle; }
.meter span { display: block; height: 100%; }
.meter.good span { background: var(--good); }
.meter.ok span { background: var(--warn); }
.meter.bad span { background: var(--bad); }
.score-num { margin-left: 7px; font-variant-numeric: tabular-nums; font-size: 11px; color: var(--muted); }
.score-note { margin: 10px 0 0; font-size: 11px; line-height: 1.5; }
.pipeline-view { padding: 24px 28px 60px; }
.pipeline-controls { display: grid; grid-template-columns: minmax(220px, 1.6fr) repeat(3, minmax(140px, 1fr)); gap: 8px; margin: 14px 0; }
.pipeline-table td { vertical-align: top; }
.pipeline-table tbody tr { cursor: pointer; }
.pipeline-table tbody tr:hover { background: rgba(255, 255, 255, 0.03); }
.pipeline-table .case-cell { min-width: 220px; }
.pipeline-table .case-cell code { color: #c7d2fe; }
.pipeline-table .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.tool-choice { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tool-choice code { color: var(--accent); }
.tool-bar { display: inline-block; width: 64px; height: 5px; border-radius: 3px; background: #1f2937; overflow: hidden; vertical-align: middle; }
.tool-bar span { display: block; height: 100%; background: var(--accent); }
.tool-bar.warn span { background: var(--warn); }
.tool-bar.bad span { background: var(--bad); }
.cause { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; border: 1px solid var(--line); color: var(--muted); margin-right: 3px; }
.cause.routing { color: #f0abfc; border-color: #6b21a8; }
.cause.extraction { color: #fdba74; border-color: #7c2d12; }
.cause.state { color: var(--warn); border-color: #6b5520; }
.cause.transport { color: var(--bad); border-color: #7f2d2d; }
.cause.app { color: #f9a8d4; border-color: #7a3d5c; }
.cause.output { color: var(--accent); border-color: #155e75; }
.gap { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 10px; border: 1px solid var(--line); color: var(--muted); margin: 0 3px 3px 0; }
.gap.warn { color: var(--warn); border-color: #6b5520; }
.gap.info { color: var(--accent); border-color: #155e75; }
.stage-card { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin: 8px 0; background: rgba(255, 255, 255, 0.015); }
.stage-card.bad { border-color: rgba(248, 113, 113, 0.45); }
.stage-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.stage-head b { font-size: 12px; }
.stage-meta { color: var(--muted); font-size: 11px; }
.field-table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 8px; }
.field-table th, .field-table td { padding: 4px 6px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.field-table th { color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; }
.field-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
.field-table tr:last-child td { border-bottom: 0; }
.state-block { margin-top: 8px; }
.state-block summary { cursor: pointer; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.state-block summary:hover { color: var(--text); }
.state-block pre { margin-top: 6px; max-height: 300px; overflow: auto; }
.alts { margin-top: 6px; display: grid; gap: 2px; }
.alt-row { display: grid; grid-template-columns: 110px 1fr 50px; gap: 6px; align-items: center; font-size: 11px; color: var(--muted); }
.alt-row .tool-bar { width: 100%; }
.model-pill { display: inline-block; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--line); font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; white-space: nowrap; }
.model-pill.free { color: var(--good); border-color: #276749; }
.model-pill.paid { color: var(--warn); border-color: #6b5520; }
.model-pill.new { color: var(--accent); border-color: #155e75; }
.model-pill.bad { color: var(--bad); border-color: #7f2d2d; }
.stats { display: flex; gap: 10px; flex-wrap: wrap; }
.stat {
  background: rgba(20, 26, 45, 0.8);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 8px 12px;
  min-width: 92px;
}
.stat b { display: block; font-size: 18px; }
.stat small { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; }
.layout {
  display: grid;
  grid-template-columns: 370px minmax(0, 1fr);
  min-height: calc(100vh - 92px);
}
aside {
  border-right: 1px solid var(--line);
  padding: 16px;
  overflow-y: auto;
  overflow-x: hidden;
  max-height: calc(100vh - 92px);
  position: sticky;
  top: 0;
  align-self: start;
  min-width: 0;
}
.controls { display: grid; gap: 8px; margin-bottom: 12px; }
input, select {
  width: 100%;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 9px 10px;
  font: inherit;
}
input:focus, select:focus { outline: 2px solid rgba(125, 211, 252, 0.35); border-color: var(--accent); }
.filters { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.list { display: grid; gap: 6px; min-width: 0; }
.item {
  text-align: left;
  width: 100%;
  min-width: 0;
  overflow: hidden;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 11px;
  cursor: pointer;
  font: inherit;
}
.item:hover { border-color: #4b5b88; background: var(--panel-2); }
.item.active { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(125, 211, 252, 0.25) inset; }
.item .top { display: flex; gap: 8px; align-items: flex-start; justify-content: space-between; min-width: 0; }
.item .title { font-weight: 650; font-size: 13px; white-space: normal; overflow-wrap: anywhere; min-width: 0; }
.item .sub { color: var(--muted); font-size: 11px; margin-top: 4px; white-space: normal; overflow-wrap: anywhere; min-width: 0; }
.item .details-link { color: var(--accent); font-size: 10px; margin-top: 5px; text-transform: uppercase; letter-spacing: 0.06em; }
.badge {
  display: inline-flex; align-items: center; gap: 5px;
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 10px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  white-space: nowrap;
}
.badge.pairs { color: #c4b5fd; border-color: #463a7a; }
.badge.context { color: #6ee7b7; border-color: #276749; }
.badge.notes { color: #fcd34d; border-color: #6b5520; }
.badge.wikipedia { color: #f9a8d4; border-color: #7a3d5c; }
.badge.preflight { color: #67e8f9; border-color: #155e75; }
.badge.e2e { color: #86efac; border-color: #166534; }
.badge.router { color: #f0abfc; border-color: #6b21a8; }
.badge.weather { color: #fbbf24; border-color: #78350f; }
.badge.convert { color: #a5b4fc; border-color: #3730a3; }
.badge.timer { color: #fda4af; border-color: #7f1d1d; }
.badge.nearby { color: #fbbf24; border-color: #78350f; }
.badge.directions { color: #86efac; border-color: #166534; }
.badge.messages { color: #fdba74; border-color: #7c2d12; }
.badge.find-phone { color: #93c5fd; border-color: #1e40af; }
.badge.agenda { color: #fde68a; border-color: #92400e; }
.badge.smart-home { color: #a7f3d0; border-color: #065f46; }
.badge.pass { color: var(--good); border-color: #276749; }
.badge.clarification { color: var(--warn); border-color: #6b5520; }
.badge.fail, .badge.error { color: var(--bad); border-color: #7f2d2d; }
.badge.warn { color: var(--warn); border-color: #6b5520; }
main { padding: 22px 28px 60px; overflow: auto; }
.empty { color: var(--muted); padding: 40px 0; }
.detail-head { display: flex; gap: 12px; align-items: start; justify-content: space-between; flex-wrap: wrap; }
.detail-head h2 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.section { margin-top: 20px; }
.section h3 {
  margin: 0 0 8px;
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.1em;
}
.blocks { display: grid; gap: 10px; }
.block {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
}
.block-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  background: rgba(255,255,255,0.02);
}
.block-head b { font-size: 12px; }
.block-head .meta { color: var(--muted); font-size: 11px; }
pre {
  margin: 0;
  padding: 12px 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: #dbe4ff;
}
.responses { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 10px; }
details.block summary { cursor: pointer; list-style: none; }
details.block summary::-webkit-details-marker { display: none; }
details.block summary::after { content: "open"; color: var(--muted); font-size: 11px; }
details.block[open] summary::after { content: "close"; }
.trace { width: 100%; border-collapse: collapse; font-size: 12px; }
.trace th, .trace td { padding: 7px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.trace th { color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; }
.trace td.num { text-align: right; font-variant-numeric: tabular-nums; }
.trace tr:last-child td { border-bottom: 0; }
.verdict { font-weight: 700; font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; }
.verdict.PASS, .verdict.OK { color: var(--good); }
.verdict.ALLOW, .verdict.INFO { color: var(--muted); }
.verdict.LEAK, .verdict.DUP, .verdict.BUDGET, .verdict.ERROR { color: var(--bad); }
.sources { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 12px; }
.sources h3 { margin: 0 0 8px; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; }
.source { display: flex; gap: 8px; justify-content: space-between; padding: 5px 0; color: var(--muted); font-size: 11px; }
.source code { color: #c7d2fe; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
  aside { position: static; max-height: none; border-right: 0; border-bottom: 1px solid var(--line); }
  main { padding: 18px 16px 50px; }
  header { padding: 18px 16px 12px; }
}
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="logo" aria-hidden="true">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 25" width="42" height="42">
        <rect x="0" y="0" width="25" height="25" fill="#000000"/>
        <rect x="1" y="1" width="23" height="23" fill="#FFFFFF"/>
        <g transform="translate(12.5,12.5) scale(0.27) translate(-40,-38.5)" stroke="#000000" stroke-linejoin="round" stroke-linecap="round">
          <path d="M 20,34 40,26 31.548387,10.44086 16,8 11.548387,21.967742 Z" fill="#FFFFFF" stroke-width="4.8"/>
          <path d="M 60,34 40,26 48.451613,10.44086 64,8 68.451613,21.967742 Z" fill="#FFFFFF" stroke-width="4.8"/>
          <path d="m 24.564516,27.086022 7.021506,-2.817205 -3.220431,-5.860215 -6.768817,-2.526882 -0.612903,6.83871 z" fill="none" stroke-width="3.6"/>
          <path d="m 55.435484,27.086022 -7.021506,-2.817205 3.220431,-5.860215 6.768817,-2.526882 0.612903,6.83871 z" fill="none" stroke-width="3.6"/>
          <path d="M40 22 L54 26 L66 38 L66 46 L58 54 L40 70 L22 54 L14 46 L14 38 L26 26 Z" fill="#FFFFFF" stroke-width="4.8"/>
          <circle cx="30" cy="43" r="4.5" fill="#000000" stroke="none"/>
          <circle cx="50" cy="43" r="4.5" fill="#000000" stroke="none"/>
          <path d="M 33,62.7 47,62.7 40,69 Z" fill="#000000" stroke-width="3"/>
          <g fill="none" stroke-width="3.6">
            <path d="M 33.053763,57.172044 10,59"/>
            <path d="M 33.268817,60.32258 10,66"/>
            <path d="M 46.946237,57.172044 70,59"/>
            <path d="M 46.731183,60.32258 70,66"/>
          </g>
        </g>
      </svg>
    </span>
    <div>
      <h1>Tiny Agent <span>Bench</span></h1>
      <div class="sub" id="generated"></div>
    </div>
  </div>
  <div class="stats" id="stats"></div>
</header>
<nav class="view-tabs" aria-label="Dashboard views">
  <button class="view-tab active" id="tab-evals" type="button">Evals</button>
  <button class="view-tab" id="tab-models" type="button">Tiny Agent Bench</button>
  <button class="view-tab" id="tab-pipeline" type="button">Routing &amp; Extraction</button>
</nav>
<div class="view" id="evals-view">
<div class="layout">
  <aside>
    <div class="controls">
      <input id="search" type="search" placeholder="Search prompts, responses, models, files...">
      <div class="filters">
        <select id="kind"></select>
        <select id="model"></select>
        <select id="effort"></select>
        <select id="result"></select>
        <select id="cause"></select>
      </div>
    </div>
    <div class="list" id="list"></div>
    <div class="sources" id="sources"></div>
  </aside>
  <main id="detail"><div class="empty">Select an eval result.</div></main>
</div>
</div>
<section class="view models-view" id="models-view" hidden>
  <div class="models-head">
    <h2>Tiny Agent Bench</h2>
    <p>One index per model: rubric-graded answers, confidence-shrunk, next to price, free-tier status and turn latency. Scores come from <code>tools/eval/model-score.mjs</code>; free-form answers are judged by Clef against rubrics verified in <code>cases.mjs</code>.</p>
    <p class="muted">Linkable: this board lives at <code>#bench</code>, a model at <code>#bench/&lt;model&gt;</code>, a single case at <code>#bench/&lt;model&gt;/&lt;case&gt;</code>. Click a row to open it, or use the link button on any case to copy a URL that lands on that case.</p>
  </div>
  <div id="models-content"><div class="empty">No catalog report. Run <code>npm run catalog</code>.</div></div>
</section>
<section class="view pipeline-view" id="pipeline-view" hidden>
  <div class="models-head">
    <h2>Routing &amp; Extraction</h2>
    <p>What the pipeline decided <em>before</em> the chat model spoke: which tool Clef chose, what Clairic extracted, and the exact state each stage was handed. Use this view to separate a bad model answer from a missing-state or extraction failure.</p>
    <p class="muted">A gap is a signal, not a verdict. <code>no prior conversation</code> or <code>no location</code> means the stage did not receive context the case appears to need. Click any row to open the full eval entry, including the raw state.</p>
  </div>
  <div id="pipeline-content"><div class="empty">No eval reports with routing or extraction data.</div></div>
</section>
<script id="eval-data" type="application/json">__DATA__</script>
<script>
(function() {
  "use strict";
  var DATA = JSON.parse(document.getElementById("eval-data").textContent);
  var state = { q: "", kind: "all", model: "all", effort: "all", result: "all", cause: "all", selected: null };
  var pipeState = { q: "", kind: "all", cause: "all", result: "all" };
  var benchEntries = [];
  var pipelineEntries = [];
  var $ = function(id) { return document.getElementById(id); };
  var esc = function(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };
  var lower = function(value) { return String(value == null ? "" : value).toLowerCase(); };

  function metaLine(meta) {
    if (!meta) return "";
    var parts = [];
    if (meta.ms != null) parts.push(meta.ms + " ms");
    if (meta.promptTokens != null) parts.push(meta.promptTokens + " in");
    if (meta.completionTokens != null) parts.push(meta.completionTokens + " out");
    if (meta.totalTokens != null) parts.push(meta.totalTokens + " total");
    if (meta.finishReason) parts.push(meta.finishReason);
    if (meta.retried) parts.push("retried");
    return parts.join(" · ");
  }

  function entryText(entry) {
    var bits = [entry.title, entry.subtitle, entry.model, entry.effort, entry.source, entry.result, entry.status];
    (entry.promptBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.responseBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.extraBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.trace || []).forEach(function(row) { bits.push(row.stage, row.preview, row.verdict); });
    (entry.causes || []).forEach(function(cause) { bits.push(cause); });
    (entry.stateGaps || []).forEach(function(gap) { bits.push(gap.label, gap.detail); });
    (entry.appFailures || []).forEach(function(failure) { bits.push("app failure", failure.reason); });
    return lower(bits.join("\\n"));
  }

  function filtered() {
    var q = lower(state.q);
    return DATA.entries.filter(function(entry) {
      if (state.kind !== "all" && entry.kind !== state.kind) return false;
      if (state.model !== "all" && entry.model !== state.model) return false;
      if (state.effort !== "all" && entry.effort !== state.effort) return false;
      if (state.result !== "all" && lower(entry.status || entry.result) !== state.result) return false;
      if (state.cause !== "all" && (entry.causes || []).indexOf(state.cause) === -1) return false;
      if (q && entryText(entry).indexOf(q) === -1) return false;
      return true;
    });
  }

  function option(select, value, label, selected) {
    var opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    if (selected) opt.selected = true;
    select.appendChild(opt);
  }

  function uniques(key) {
    var seen = {};
    DATA.entries.forEach(function(entry) {
      var value = entry[key];
      if (value) seen[value] = true;
    });
    return Object.keys(seen).sort();
  }

  function initFilters() {
    var kinds = uniques("kind");
    option($("kind"), "all", "All kinds");
    kinds.forEach(function(kind) { option($("kind"), kind, kind); });
    option($("model"), "all", "All models");
    uniques("model").forEach(function(model) { option($("model"), model, model); });
    option($("effort"), "all", "All efforts");
    uniques("effort").forEach(function(effort) { option($("effort"), effort, effort); });
    option($("result"), "all", "All results");
    var results = {};
    DATA.entries.forEach(function(entry) {
      if (entry.status || entry.result) results[lower(entry.status || entry.result)] = true;
    });
    var resultLabels = { changed: "routing changed" };
    Object.keys(results).sort().forEach(function(result) {
      option($("result"), result, resultLabels[result] || result);
    });
    option($("cause"), "all", "All causes");
    var causes = {};
    DATA.entries.forEach(function(entry) {
      (entry.causes || []).forEach(function(cause) { causes[cause] = true; });
    });
    var causeLabels = {
      routing: "routing / tool choice",
      extraction: "extraction",
      state: "missing state",
      transport: "transport",
      app: "app / pipeline",
      output: "model output",
    };
    Object.keys(causes).sort().forEach(function(cause) {
      option($("cause"), cause, causeLabels[cause] || cause);
    });
  }

  function renderStats() {
    var models = uniques("model").length;
    var reports = DATA.reports.length;
    var passed = DATA.entries.filter(function(entry) { return lower(entry.status || entry.result) === "pass"; }).length;
    var failed = DATA.entries.filter(function(entry) {
      var status = lower(entry.status || entry.result);
      return status === "fail" || status === "error";
    }).length;
    var appFailures = DATA.entries.filter(function(entry) { return (entry.appFailures || []).length > 0; }).length;
    $("stats").innerHTML =
      '<div class="stat"><b>' + DATA.entries.length + '</b><small>results</small></div>' +
      '<div class="stat"><b>' + reports + '</b><small>reports</small></div>' +
      '<div class="stat"><b>' + models + '</b><small>models</small></div>' +
      '<div class="stat"><b>' + passed + '</b><small>pass</small></div>' +
      '<div class="stat"><b>' + failed + '</b><small>fail</small></div>' +
      (appFailures ? '<div class="stat"><b>' + appFailures + '</b><small>app fail</small></div>' : '');
    $("generated").textContent = "Generated " + new Date(DATA.generatedAt).toLocaleString();
  }

  function renderSources() {
    var html = "<h3>Reports</h3>";
    DATA.reports.forEach(function(report) {
      html += '<div class="source"><code title="' + esc(report.file) + '">' + esc(report.file) + '</code><span>' +
        report.count + " · " + esc(report.kind) + "</span></div>";
    });
    $("sources").innerHTML = html;
  }

  function badge(kind, result) {
    var html = '<span class="badge ' + esc(kind) + '">' + esc(kind) + '</span>';
    if (result) {
      var cls = lower(result) === "pass" ? "pass" : lower(result) === "fail" || lower(result) === "error" ? "fail" : "warn";
      html += ' <span class="badge ' + cls + '">' + esc(result) + '</span>';
    }
    return html;
  }

  function renderList() {
    var rows = filtered();
    $("list").innerHTML = rows.length ? rows.map(function(entry) {
      var active = state.selected === entry.key ? " active" : "";
      var causes = (entry.causes || []).map(function(cause) {
        return '<span class="cause ' + esc(cause) + '">' + esc(cause) + '</span>';
      }).join("");
      var gaps = (entry.stateGaps || []).length ?
        '<span class="sub">state: ' + (entry.stateGaps || []).map(function(gap) { return esc(gap.label); }).join(" · ") + '</span>' : "";
      return '<button class="item' + active + '" data-key="' + esc(entry.key) + '">' +
        '<div class="top"><span class="title">' + esc(entry.title) + '</span>' + badge(entry.kind, entry.status || entry.result) + '</div>' +
        '<div class="sub">' + esc([entry.model, entry.effort, entry.source].filter(Boolean).join(" · ")) + '</div>' +
        (causes ? '<div class="sub">' + causes + '</div>' : "") +
        (gaps || "") +
        '<div class="details-link">View details →</div>' +
        '</button>';
    }).join("") : '<div class="empty">No matching results.</div>';
  }

  function blockHtml(block, open) {
    var meta = metaLine(block.meta);
    if (!open) {
      return '<details class="block"><summary class="block-head"><b>' + esc(block.label) + '</b><span class="meta">' +
        esc(meta) + '</span></summary><pre>' + esc(block.text) + '</pre></details>';
    }
    return '<div class="block"><div class="block-head"><b>' + esc(block.label) + '</b><span class="meta">' +
      esc(meta) + '</span></div><pre>' + esc(block.text) + '</pre></div>';
  }

  function traceHtml(trace) {
    if (!trace || !trace.length) return "";
    var rows = trace.map(function(row) {
      var label = row.tool || row.stage;
      return '<tr><td>' + esc(label) + '</td><td class="num">' + row.chars + '</td><td class="num">' +
        row.sentinel + '</td><td><span class="verdict ' + esc(row.verdict) + '">' + esc(row.verdict) +
        '</span></td><td>' + esc(row.preview) + '</td></tr>';
    }).join("");
    return '<div class="section"><h3>Context trace</h3><div class="block"><table class="trace">' +
      '<thead><tr><th>stage</th><th>chars</th><th>sentinel</th><th>verdict</th><th>preview</th></tr></thead><tbody>' +
      rows + '</tbody></table></div></div>';
  }

  function causeHtml(entry) {
    var causes = entry.causes || [];
    if (!causes.length) return "";
    return causes.map(function(cause) {
      return '<span class="cause ' + esc(cause) + '">' + esc(cause) + '</span>';
    }).join("");
  }

  function gapsHtml(gaps) {
    if (!gaps || !gaps.length) return "";
    return '<div style="margin-top:6px">' + gaps.map(function(gap) {
      return '<span class="gap ' + esc(gap.severity || "info") + '" title="' + esc(gap.detail || "") + '">' +
        esc(gap.label || gap.code) + '</span>';
    }).join("") + '</div>';
  }

  function probabilityBar(value, cls) {
    var pct = Math.max(0, Math.min(100, Math.round(100 * Number(value || 0))));
    return '<span class="tool-bar ' + (cls || "") + '"><span style="width:' + pct + '%"></span></span>';
  }

  function stageStateHtml(stage) {
    if (!stage.state) return "";
    return '<details class="state-block"><summary>State given to this stage · ' +
      stage.state.length + ' chars</summary><pre>' + esc(stage.state) + '</pre></details>';
  }

  function stageHtml(stage, entry) {
    if (stage.kind === "tool") {
      return '<div class="stage-card"><div class="stage-head"><b>Tool · ' + esc(stage.name || "tool") + '</b>' +
        '<span class="chip ' + (stage.ok ? "ok" : "bad") + '">' + (stage.ok ? "ok" : "failed") + '</span>' +
        '<span class="stage-meta">' + esc(stage.source || "") + '</span></div>' +
        '<div class="block-text">' + esc(JSON.stringify(stage.args || {})) + '</div>' +
        (stage.error ? '<div class="block-text bad-text">' + esc(stage.error) + '</div>' : "") + '</div>';
    }
    if (stage.kind === "chat") {
      var messages = stage.messages || [];
      var body = '<div class="stage-card"><div class="stage-head"><b>Chat · ' + esc(stage.model || "model") + '</b>' +
        '<span class="stage-meta">' + messages.length + ' messages · tools: ' +
        esc((stage.tools || []).join(", ") || "none") + (stage.options && stage.options.effort ? ' · effort ' + esc(stage.options.effort) : '') +
        '</span>' + gapsHtml(stage.gaps) + '</div>';
      if (messages.length) {
        body += '<details class="state-block"><summary>Exact messages sent to the model</summary>';
        messages.forEach(function(message) {
          body += '<div class="msg-role">' + esc(message.role) + '</div>' +
            '<pre class="msg-text' + (message.role === "assistant" ? " reply" : "") + '">' + esc(message.content) + '</pre>';
        });
        body += '</details>';
      }
      if (stage.text) {
        body += '<div class="block-label">reply</div><div class="block-text">' + esc(stage.text) + '</div>';
      }
      return body + '</div>';
    }
    var answer = stage.answers || {};
    var tool = answer.tool;
    var head = '<div class="stage-card"><div class="stage-head"><b>' +
      (stage.kind === "clef" ? "Clef" : "Clairic") + ' · ' + esc(stage.stage || stage.kind) + '</b>' +
      '<span class="stage-meta">turn ' + esc(stage.turn || 1) + '</span>' +
      gapsHtml(stage.gaps) + '</div>';
    var bodyHtml = "";
    if (tool && tool.choice) {
      var expected = entry.expected && entry.expected.expectTool;
      var match = expected ? (tool.choice === expected ? "ok" : "bad") : "skip";
      bodyHtml += '<div class="tool-choice" style="margin-top:8px">' +
        '<span class="chip ' + match + '">' + (expected ? (tool.choice === expected ? "matches" : "expected " + esc(expected)) : "chosen") + '</span>' +
        '<code>' + esc(tool.choice) + '</code>' +
        '<span class="score-num">' + (tool.confidence == null ? "" : "confidence " + Number(tool.confidence).toFixed(3)) + '</span></div>';
      var probabilities = tool.probabilities || {};
      var ranked = Object.keys(probabilities).sort(function(a, b) {
        return probabilities[b] - probabilities[a];
      }).slice(0, 5);
      if (ranked.length) {
        bodyHtml += '<div class="alts">' + ranked.map(function(key) {
          var value = probabilities[key];
          return '<div class="alt-row"><code>' + esc(key) + '</code>' + probabilityBar(value, key === tool.choice ? "" : "warn") +
            '<span>' + Number(value).toFixed(3) + '</span></div>';
        }).join("") + '</div>';
      }
    }
    if (stage.kind === "clairic") {
      var fields = [];
      for (var key in answer) {
        if (!Object.prototype.hasOwnProperty.call(answer, key)) continue;
        fields.push({ field: key, answer: answer[key] || {} });
      }
      if (fields.length) {
        bodyHtml += '<table class="field-table"><thead><tr><th>field</th><th>value</th><th class="num">confidence</th><th>grounding</th></tr></thead><tbody>' +
          fields.map(function(row) {
            var value = row.answer.value;
            if (value === undefined || value === null) value = row.answer.choice;
            if (value === undefined || value === null) {
              value = row.answer.noul !== undefined ? "null (" + Number(row.answer.noul).toFixed(3) + ")" : "null";
            }
            var conf = row.answer.confidence;
            return '<tr><td><code>' + esc(row.field) + '</code></td><td>' + esc(typeof value === "object" ? JSON.stringify(value) : value) + '</td>' +
              '<td class="num">' + (conf == null ? "—" : Number(conf).toFixed(3)) + '</td><td>' +
              esc(row.answer.grounding_method || (row.answer.valid === false ? "invalid" : "—")) + '</td></tr>';
          }).join("") + '</tbody></table>';
      }
    }
    if (stage.error) {
      bodyHtml += '<div class="block-text bad-text">' + esc(JSON.stringify(stage.error)) + '</div>';
    }
    return head + bodyHtml + stageStateHtml(stage) + '</div>';
  }

  function appFailureHtml(entry) {
    var list = entry.appFailures || [];
    if (!list.length) return "";
    return '<div class="section"><h3>App failure · not counted against the model</h3><div class="blocks">' +
      list.map(function(failure) {
        return '<div class="block"><div class="block-head"><b>' +
          (failure.turn ? 'Turn ' + failure.turn : 'Whole case') +
          '</b><span class="meta">pipeline/app bug, not a model failure</span></div><pre>' +
          esc(failure.reason) + '</pre></div>';
      }).join("") + '</div></div>';
  }

  function pipelineHtml(entry) {
    if (!entry.stages || !entry.stages.length) return "";
    return '<div class="section"><h3>Pipeline · what the model was given</h3><div class="blocks">' +
      entry.stages.map(function(stage) { return stageHtml(stage, entry); }).join("") + '</div></div>';
  }

  function renderDetail() {
    var entry = DATA.entries.filter(function(item) { return item.key === state.selected; })[0];
    if (!entry) {
      $("detail").innerHTML = '<div class="empty">Select an eval result.</div>';
      return;
    }
    var html = '<div class="detail-head"><div><h2>' + esc(entry.title) + '</h2>' +
      '<div class="sub">' + esc(entry.subtitle || "") + '</div>' +
      '<div class="chips">' + badge(entry.kind, entry.status || entry.result) +
      (entry.model ? '<span class="badge">' + esc(entry.model) + '</span>' : "") +
      (entry.effort ? '<span class="badge">' + esc(entry.effort) + '</span>' : "") +
      (entry.generatedAt ? '<span class="badge">' + esc(entry.generatedAt) + '</span>' : "") +
      '<span class="badge">' + esc(entry.source) + '</span>' +
      ((entry.appFailures || []).length ? '<span class="badge warn">app failure</span>' : '') +
      causeHtml(entry) + '</div></div></div>';

    html += appFailureHtml(entry);
    html += pipelineHtml(entry);

    if (entry.promptBlocks && entry.promptBlocks.length) {
      html += '<div class="section"><h3>Prompt</h3><div class="blocks">' +
        entry.promptBlocks.map(function(block) { return blockHtml(block, true); }).join("") + '</div></div>';
    }
    if (entry.responseBlocks && entry.responseBlocks.length) {
      html += '<div class="section"><h3>Agent response</h3><div class="responses">' +
        entry.responseBlocks.map(function(block) { return blockHtml(block, true); }).join("") + '</div></div>';
    }
    if (entry.metrics && entry.metrics.length) {
      html += '<div class="section"><h3>Metrics</h3><div class="chips">' +
        entry.metrics.map(function(metric) {
          return '<span class="badge">' + esc(metric.label) + ': ' + esc(metric.value) + '</span>';
        }).join("") + '</div></div>';
    }
    if (entry.extraBlocks && entry.extraBlocks.length) {
      html += '<div class="section"><h3>Details</h3><div class="blocks">' +
        entry.extraBlocks.map(function(block) { return blockHtml(block, false); }).join("") + '</div></div>';
    }
    if (entry.steps && entry.steps.length) {
      html += '<div class="section"><h3>Steps</h3><div class="blocks">' +
        entry.steps.map(function(step) { return blockHtml(step, true); }).join("") + '</div></div>';
    }
    html += traceHtml(entry.trace);
    $("detail").innerHTML = html;
  }

  function pipelineRouteCell(entry) {
    var routes = entry.routes || [];
    if (!routes.length) return '<span class="muted">—</span>';
    return routes.map(function(route) {
      var expected = route.expected ? (route.match ? " · matches" : " · expected " + esc(route.expected)) : "";
      var executed = (route.executed || []).length ? " · executed " + esc((route.executed || []).join(", ")) : "";
      return '<div class="mono"><code>' + esc(route.chosen) + '</code> ' +
        (route.confidence == null ? "" : Number(route.confidence).toFixed(3)) +
        ' <span class="muted">' + esc(route.stage) + '</span>' + expected + executed + '</div>';
    }).join("");
  }

  function normalizedText(value) {
    return lower(value).replace(/\\s+/g, " ").trim();
  }

  function containsText(value, needle) {
    return normalizedText(value).indexOf(normalizedText(needle)) !== -1;
  }

  function extractionMismatches(entry) {
    var expected = entry.expected || {};
    var args = (entry.extracted && entry.extracted.args) || {};
    var mismatches = [];
    if (expected.expectRecipient && !containsText(args.recipient, expected.expectRecipient)) {
      mismatches.push("recipient " + (args.recipient || "-"));
    }
    if (expected.expectTextContains && !containsText(args.text, expected.expectTextContains)) {
      mismatches.push("text missing \\"" + expected.expectTextContains + "\\"");
    }
    if (expected.expectTextExcludes && containsText(args.text, expected.expectTextExcludes)) {
      mismatches.push("text contains \\"" + expected.expectTextExcludes + "\\"");
    }
    if (expected.expectConnection && !containsText(args.connection, expected.expectConnection)) {
      mismatches.push("connection " + (args.connection || "-"));
    }
    if (expected.expectFrom && !containsText(args.from, expected.expectFrom)) {
      mismatches.push("from " + (args.from || "-"));
    }
    if (expected.expectTo && !containsText(args.to, expected.expectTo)) {
      mismatches.push("to " + (args.to || "-"));
    }
    if (expected.expectMode && args.mode && !containsText(args.mode, expected.expectMode)) {
      mismatches.push("mode " + args.mode);
    }
    return mismatches;
  }

  function pipelineExtractionCell(entry) {
    var bits = [];
    (entry.extractions || []).forEach(function(extraction) {
      var filled = (extraction.fields || []).filter(function(field) { return !field.nullValue; });
      bits.push('<div class="mono">' + esc(extraction.stage) + ' · ' + filled.length + '/' +
        (extraction.fields || []).length + ' fields</div>');
    });
    if (entry.extracted && entry.extracted.args) {
      var args = entry.extracted.args;
      var compact = Object.keys(args).map(function(key) {
        return key + '=' + JSON.stringify(args[key]);
      }).join(" ");
      bits.push('<div class="mono">' + esc(compact) + '</div>');
    }
    if (entry.extracted && entry.extracted.issues && entry.extracted.issues.length) {
      bits.push('<div class="mono" style="color:var(--warn)">issues: ' +
        esc(entry.extracted.issues.map(function(issue) { return issue.field; }).join(", ")) + '</div>');
    }
    var mismatches = extractionMismatches(entry);
    if (mismatches.length) {
      bits.push('<div class="mono" style="color:var(--warn)">mismatch: ' + esc(mismatches.join(" · ")) + '</div>');
    }
    return bits.length ? bits.join("") : '<span class="muted">—</span>';
  }

  function pipelineStateCell(entry) {
    var gaps = entry.stateGaps || [];
    if (!gaps.length) return '<span class="muted">—</span>';
    return gaps.map(function(gap) {
      return '<span class="gap ' + esc(gap.severity || "info") + '" title="' + esc(gap.detail || "") + '">' +
        esc(gap.label) + '</span>';
    }).join("");
  }

  function renderPipeline() {
    var host = $("pipeline-content");
    pipelineEntries = DATA.entries.filter(function(entry) {
      return (entry.stages || []).length || entry.extracted ||
        (entry.causes || []).length || (entry.stateGaps || []).length;
    });

    var routes = [];
    var extractions = [];
    pipelineEntries.forEach(function(entry) {
      routes = routes.concat(entry.routes || []);
      extractions = extractions.concat(entry.extractions || []);
    });
    var lowConfidence = routes.filter(function(route) {
      return route.confidence != null && route.confidence < 0.6;
    }).length;
    var expectedRoutes = routes.filter(function(route) { return route.expected; });
    var misroutes = expectedRoutes.filter(function(route) { return route.match === false; }).length;
    var issueCount = 0;
    pipelineEntries.forEach(function(entry) {
      if (entry.extracted && entry.extracted.issues) issueCount += entry.extracted.issues.length;
    });
    var meaningfulGapEntries = pipelineEntries.filter(function(entry) {
      return (entry.stateGaps || []).some(function(gap) { return gap.severity !== "info"; });
    }).length;
    var uncapturedStateEntries = pipelineEntries.filter(function(entry) {
      return (entry.stateGaps || []).some(function(gap) { return gap.code === "state-unavailable"; });
    }).length;
    var appFailureEntries = pipelineEntries.filter(function(entry) {
      return (entry.appFailures || []).length > 0;
    }).length;

    var kindSeen = {};
    pipelineEntries.forEach(function(entry) { if (entry.kind) kindSeen[entry.kind] = true; });
    var causeSeen = {};
    pipelineEntries.forEach(function(entry) {
      (entry.causes || []).forEach(function(cause) { causeSeen[cause] = true; });
    });
    var resultSeen = {};
    pipelineEntries.forEach(function(entry) {
      if (entry.status || entry.result) resultSeen[lower(entry.status || entry.result)] = true;
    });

    var selectedOption = function(value, label, selected) {
      return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
    };
    var kindOptions = selectedOption("all", "All kinds", pipeState.kind === "all") +
      Object.keys(kindSeen).sort().map(function(kind) {
        return selectedOption(kind, kind, pipeState.kind === kind);
      }).join("");
    var causeLabels = {
      routing: "routing / tool choice", extraction: "extraction", state: "missing state",
      transport: "transport", app: "app / pipeline", output: "model output",
    };
    var causeOptions = selectedOption("all", "All causes", pipeState.cause === "all") +
      Object.keys(causeSeen).sort().map(function(cause) {
        return selectedOption(cause, causeLabels[cause] || cause, pipeState.cause === cause);
      }).join("");
    var resultOptions = selectedOption("all", "All results", pipeState.result === "all") +
      Object.keys(resultSeen).sort().map(function(result) {
        return selectedOption(result, result, pipeState.result === result);
      }).join("");

    var html = '<div class="model-grid">' +
      '<div class="model-card"><h3>Routing decisions</h3><div class="big">' + routes.length + '</div>' +
        '<div class="muted">' + lowConfidence + ' under 0.60 confidence</div></div>' +
      '<div class="model-card"><h3>Misroutes</h3><div class="big">' + misroutes + '</div>' +
        '<div class="muted">of ' + expectedRoutes.length + ' decisions with a known expected tool</div></div>' +
      '<div class="model-card"><h3>Extraction</h3><div class="big">' + extractions.length + '</div>' +
        '<div class="muted">' + issueCount + ' field issue' + (issueCount === 1 ? '' : 's') + '</div></div>' +
      '<div class="model-card"><h3>State gaps</h3><div class="big">' + meaningfulGapEntries + '</div>' +
        '<div class="muted">cases with a missing context signal' +
        (uncapturedStateEntries ? ' · ' + uncapturedStateEntries + ' need a rerun to record state' : '') +
        '</div></div>' +
      '<div class="model-card"><h3>App failures</h3><div class="big">' + appFailureEntries + '</div>' +
        '<div class="muted">pipeline bugs, not counted against the model</div></div>' +
      '</div>';

    html += '<div class="pipeline-controls">' +
      '<input id="pipe-search" type="search" value="' + esc(pipeState.q) + '" placeholder="Filter cases, tools, fields, gaps...">' +
      '<select id="pipe-kind">' + kindOptions + '</select>' +
      '<select id="pipe-cause">' + causeOptions + '</select>' +
      '<select id="pipe-result">' + resultOptions + '</select>' +
      '</div>';

    var filteredEntries = pipelineEntries.filter(function(entry) {
      if (pipeState.kind !== "all" && entry.kind !== pipeState.kind) return false;
      if (pipeState.cause !== "all" && (entry.causes || []).indexOf(pipeState.cause) === -1) return false;
      if (pipeState.result !== "all" && lower(entry.status || entry.result) !== pipeState.result) return false;
      if (pipeState.q && entryText(entry).indexOf(lower(pipeState.q)) === -1) return false;
      return true;
    });

    html += '<div class="model-table-wrap"><table class="model-table pipeline-table"><thead><tr>' +
      '<th>Case</th><th>Routing</th><th>Extraction</th><th>State signals</th><th>Cause</th><th>Result</th>' +
      '</tr></thead><tbody>';
    filteredEntries.forEach(function(entry) {
      html += '<tr data-key="' + esc(entry.key) + '">' +
        '<td class="case-cell"><code>' + esc(entry.caseId || entry.title) + '</code>' +
          '<div class="muted">' + esc([entry.caseKind || entry.kind, entry.model].filter(Boolean).join(" · ")) + '</div>' +
          (entry.appFailures || []).map(function(failure) {
            return '<div class="mono" style="color:var(--warn)">app failure' +
              (failure.turn ? ' · turn ' + failure.turn : '') + '</div>';
          }).join("") + '</td>' +
        '<td>' + pipelineRouteCell(entry) + '</td>' +
        '<td>' + pipelineExtractionCell(entry) + '</td>' +
        '<td>' + pipelineStateCell(entry) + '</td>' +
        '<td>' + causeHtml(entry) + '</td>' +
        '<td>' + badge(entry.kind, entry.status || entry.result) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    html += '<p class="muted score-note">Routing comes from Clef preflight/router decisions. Extraction comes from Clairic field answers plus each check\\'s extracted arguments. State signals are heuristic: they compare the recorded state with the context the case appears to need, so treat them as a pointer to the raw state, not a pass/fail. App failures are shown as failures here and tagged <code>app</code>; the bench index separately does not charge them to the model. Click a row to open the full eval entry.</p>';
    host.innerHTML = html;

    ["pipe-search", "pipe-kind", "pipe-cause", "pipe-result"].forEach(function(id) {
      var control = $(id);
      if (!control) return;
      control.addEventListener(id === "pipe-search" ? "input" : "change", function() {
        var key = id === "pipe-search" ? "q" : id.replace("pipe-", "");
        pipeState[key] = control.value;
        renderPipeline();
      });
    });
    var table = host.querySelector(".pipeline-table tbody");
    if (table) {
      table.addEventListener("click", function(event) {
        var row = event.target.closest("tr[data-key]");
        if (!row) return;
        openEntry(row.getAttribute("data-key"));
      });
    }
  }

  function openEntry(key) {
    select(key);
    setView("evals");
    var detail = $("detail");
    if (detail) detail.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderModels() {
    var catalog = DATA.catalog;
    var scores = DATA.scores || [];
    if (!catalog && !scores.length) {
      $("models-content").innerHTML = '<div class="empty">No catalog report. Run <code>npm run catalog</code>.</div>';
      return;
    }
    var rows = (catalog && catalog.rows) || [];
    var newCandidates = (catalog && catalog.newCandidates) || [];
    var attention = (catalog && catalog.attention) || [];
    var rejected = (catalog && catalog.rejected) || [];
    var newSet = {};
    newCandidates.forEach(function(row) { newSet[row.id] = true; });
    var attentionSet = {};
    attention.forEach(function(row) { attentionSet[row.id] = true; });
    var scoreById = {};
    scores.forEach(function(score) { scoreById[score.model] = score; });

    var byId = {};
    rows.forEach(function(row) { byId[row.id] = { row: row }; });
    scores.forEach(function(score) {
      if (!byId[score.model]) byId[score.model] = { row: { id: score.model, missing: true } };
      byId[score.model].score = score;
    });

    // The bench grades candidate chat models only. Kept out of the roster:
    // Clef and Clairic (the app's router and classifier family, not text
    // generation models at all), deprecated catalog entries, the -lora
    // adapters (they need a base model and adapter args), and Llama Guard
    // (a safety classifier). All of them will answer a chat request, which is
    // exactly why they must be excluded by rule rather than by eye.
    function isRouterFamily(id) {
      var text = String(id || "");
      return text.indexOf("@cf/cloudflare/clef") === 0 || text.indexOf("@cf/cloudflare/clairic") === 0;
    }
    function isBenched(id) {
      var text = String(id || "");
      return !isRouterFamily(text) &&
        text.indexOf("-lora") === -1 &&
        text.indexOf("llama-guard") === -1;
    }

    var allEntries = Object.keys(byId).map(function(id) { return byId[id]; })
      .filter(function(entry) { return isBenched(entry.row.id) && !entry.row.deprecated; });
    // The card compares models that are in play: scored, new candidates and the
    // registry. Everything else in the 41-row catalog is noise here and stays
    // one catalog --all run away.
    var entries = allEntries.filter(function(entry) {
      return !!entry.score || newSet[entry.row.id] || entry.row.inRegistry;
    });
    var hiddenRows = allEntries.length - entries.length;

    function rankOf(entry) {
      if (entry.score) return 0;
      if (newSet[entry.row.id]) return 1;
      if (entry.row.inRegistry) return 2;
      if (attentionSet[entry.row.id]) return 3;
      if (entry.row.missing) return 6;
      return 4;
    }
    function overall(entry) {
      if (!entry.score) return null;
      var f = entry.score.families || {};
      var pass = 0, total = 0;
      // Search probes carry no keyword assertions (they are preflight fixtures),
      // so only graded families count toward the headline score.
      ["reference", "math", "notes"].forEach(function(name) {
        if (f[name]) { pass += f[name].pass; total += f[name].total; }
      });
      return total ? { pass: pass, total: total } : null;
    }
    function rate(entry) {
      var value = overall(entry);
      return value && value.total ? value.pass / value.total : -1;
    }

    entries.sort(function(a, b) {
      // The board answers "which model is best", so index leads; unscored rows
      // sink to the bottom and keep their own order.
      var aIndex = indexOf(a), bIndex = indexOf(b);
      if (aIndex == null) aIndex = -1;
      if (bIndex == null) bIndex = -1;
      if (aIndex !== bIndex) return bIndex - aIndex;
      var byRank = rankOf(a) - rankOf(b);
      if (byRank) return byRank;
      var byRate = rate(b) - rate(a);
      if (byRate) return byRate;
      var aPrice = a.score && a.score.costPer1kTurns != null ? a.score.costPer1kTurns : 1e9;
      var bPrice = b.score && b.score.costPer1kTurns != null ? b.score.costPer1kTurns : 1e9;
      if (aPrice !== bPrice) return aPrice - bPrice;
      return String(a.row.id).localeCompare(String(b.row.id));
    });

    function indexOf(entry) {
      if (!entry.score) return null;
      if (entry.score.index != null) return entry.score.index;
      var value = overall(entry);
      return value && value.total ? Math.round(100 * value.pass / value.total) : null;
    }

    var scored = entries.filter(function(entry) { return !!entry.score; });
    benchEntries = entries;
    var best = scored.slice().sort(function(a, b) { return (indexOf(b) || 0) - (indexOf(a) || 0); })[0] || null;
    var fastest = scored.filter(function(entry) { return entry.score.latency && entry.score.latency.p50Ms; })
      .sort(function(a, b) { return a.score.latency.p50Ms - b.score.latency.p50Ms; })[0] || null;
    var cheapest = scored.filter(function(entry) { return entry.score.costPer1kTurns != null; })
      .sort(function(a, b) { return a.score.costPer1kTurns - b.score.costPer1kTurns; })[0] || null;

    var explainerExample = null;
    var exampleEntry = scored.length ? scored[0] : null;
    if (exampleEntry && exampleEntry.score && exampleEntry.score.cases && exampleEntry.score.cases.length) {
      var examplePasses = 0, exampleJudged = 0, exampleJudgedCount = 0, exampleAsserted = 0;
      exampleEntry.score.cases.forEach(function(item) {
        if (item.family === "search") {
          exampleJudgedCount++;
          exampleJudged += item.score == null ? 0 : item.score;
        } else {
          exampleAsserted++;
          if (item.ok) examplePasses++;
        }
      });
      explainerExample = {
        id: exampleEntry.row.id,
        passes: examplePasses,
        judged: exampleJudged,
        total: exampleAsserted + exampleJudgedCount,
        index: indexOf(exampleEntry)
      };
    }

    var meter = function(value, label) {
      if (value == null) return '<span class="muted">—</span>';
      var pct = Math.max(0, Math.min(100, Math.round(value)));
      var cls = pct >= 90 ? "good" : pct >= 70 ? "ok" : "bad";
      return '<span class="meter ' + cls + '"><span style="width:' + pct + '%"></span></span>' +
        '<span class="score-num">' + (label == null ? pct : label) + '</span>';
    };
    var money = function(value) { return value == null ? "—" : "$" + Number(value).toFixed(2); };

    var html = '<div class="model-grid">' +
      '<div class="model-card"><h3>Scored</h3><div class="big">' + scored.length + '</div>' +
        '<div class="muted">of ' + (allEntries.length || entries.length) + ' text models in the catalog</div></div>' +
      '<div class="model-card"><h3>Best index</h3><div class="big">' +
        (best ? indexOf(best) : '—') + '</div>' +
        '<div class="muted">' + (best ? esc(best.row.id) : 'no scored model yet') + '</div></div>' +
      '<div class="model-card"><h3>Fastest median turn</h3><div class="big">' +
        (fastest ? Math.round(fastest.score.latency.p50Ms) + ' ms' : '—') + '</div>' +
        '<div class="muted">' + (fastest ? esc(fastest.row.id) : 'no timing yet') + '</div></div>' +
      '<div class="model-card"><h3>Cheapest run</h3><div class="big">' +
        (cheapest ? "$" + Number(cheapest.score.costPer1kTurns).toFixed(2) : '—') + '</div>' +
        '<div class="muted">' + (cheapest ? 'per 1k turns · ' + esc(cheapest.row.id) : 'price missing') + '</div></div>' +
      '</div>';

    html += '<div class="model-table-wrap"><table class="model-table score-table"><thead><tr>' +
      '<th>Model</th><th>Tier</th><th class="num">Index</th><th class="num">Median Turn</th><th class="num">Cost per 1K Turns</th>' +
      '<th>Search</th><th>Reference</th><th>Math</th><th>Notes</th>' +
      '</tr></thead><tbody>';
    entries.forEach(function(entry) {
      var row = entry.row;
      var score = entry.score;
      var pill;
      if (row.missing) {
        pill = '<span class="model-pill">not in catalog</span>';
      } else if (row.deprecated) {
        pill = '<span class="model-pill bad">deprecated' + (row.deprecatedOn ? ' ' + esc(row.deprecatedOn) : '') + '</span>';
      } else if (newSet[row.id]) {
        pill = '<span class="model-pill new">new</span>';
      } else if (row.inRegistry) {
        pill = '<span class="model-pill ' + (row.registryPaid ? 'paid' : 'free') + '">' +
          (row.registryPaid ? 'paid' : 'free') + '</span>';
      } else if (!row.free) {
        pill = '<span class="model-pill bad">not free</span>';
      } else {
        pill = '<span class="model-pill free">free</span>';
      }
      var families = (score && score.families) || {};
      var judgedSearch = families.search && families.search.judged && families.search.score != null
        ? 100 * families.search.score : null;
      var hardPct = function(family) {
        return family && family.total ? 100 * family.pass / family.total : null;
      };
      var searchLabel = families.search
        ? (judgedSearch != null ? Math.round(judgedSearch) + ' · ' : '') +
          families.search.pass + '/' + families.search.total +
          (families.search.review ? ' · ' + families.search.review + ' rev' : '') +
          (families.search.excluded ? ' · ' + families.search.excluded + ' app' : '')
        : null;
      var sub = (row.author ? esc(row.author) : '') + (row.inRegistry ? ' registry' : '');
      if (score) {
        sub = (sub ? sub + ' · ' : '') + 'effort ' + esc(score.effort) +
          (score.commit ? ' · ' + esc(String(score.commit).slice(0, 7)) : '');
      }
      html += '<tr data-model="' + esc(row.id) + '">' +
        '<td><code>' + esc(row.id) + '</code><div class="muted">' + sub + '</div></td>' +
        '<td>' + pill + '</td>' +
        '<td class="num idx">' + (indexOf(entry) == null ? '—' : indexOf(entry)) + '</td>' +
        '<td class="num">' + (score && score.latency && score.latency.p50Ms != null ? Math.round(score.latency.p50Ms) + ' ms' : '—') + '</td>' +
        '<td class="num">' + (score && score.costPer1kTurns != null
          ? money(score.costPer1kTurns)
          : (row.free ? '$0.00' : '—')) + '</td>' +
        '<td>' + meter(judgedSearch != null ? judgedSearch : hardPct(families.search), searchLabel) + '</td>' +
        '<td>' + meter(hardPct(families.reference),
          families.reference ? families.reference.pass + '/' + families.reference.total : null) + '</td>' +
        '<td>' + meter(hardPct(families.math),
          families.math ? families.math.pass + '/' + families.math.total : null) + '</td>' +
        '<td>' + meter(hardPct(families.notes),
          families.notes ? families.notes.pass + '/' + families.notes.total : null) + '</td>' +
        '</tr>';
    });
    html += '</tbody></table></div>';
    html += '<p class="muted score-note">Click a model row to see every case: the rubric, the answer, the judge verdict and its probability. ' +
      'Index is the mean case score over every graded case, 0-100. Asserted cases score 1 or 0. ' +
      'Judged cases score 0.5 + (p(correct) - 0.5) * confidence, so an unsure verdict lands near 0.5 instead of counting as a pass. Cases under 0.85 confidence are marked for review. ' +
      'Reference = graded multi-turn web-search chains. Math = graded calculate cases. Notes = graded clean + edit tidy-up. ' +
      'Effort low, production prompt. Median turn is the median wall clock per turn including live search; indicative, not a benchmark. Cost per 1K turns prices the recorded prompt and completion tokens for one full run. ' +
      'A case is still a failure when the app cannot supply the answer, but it is not counted against the model in the index: q04 asks for a website and the payload strips result URLs. ' +
      'Each pair is graded twice, on the initial answer and on the follow-up.' +
      (hiddenRows ? ' ' + hiddenRows + ' other catalog rows are hidden here; <code>npm run catalog -- --all</code> lists them.' : '') +
      '</p>';
    html += '<details class="index-explainer"><summary>How the index is computed</summary><div class="explainer-body">' +
      '<p>Every graded case scores between 0 and 1, and the index is their mean times 100.</p>' +
      '<ul>' +
      '<li><strong>Asserted cases</strong> (reference, math, notes) score 1 or 0 from the harness assertions in the repo.</li>' +
      '<li><strong>Judged cases</strong> (search) score <code>0.5 + (p(correct) - 0.5) x confidence</code>, where p(correct) is the probability Clef assigns to the answer satisfying the rubric and confidence is how sure Clef is of that choice.</li>' +
      '</ul>' +
      '<p>So a confident pass stays near 1, a confident fail near 0, and an unclear verdict lands around 0.5 instead of being rounded into a pass or a fail. ' +
      'Cases below 0.85 confidence are labelled <code>rev</code> on the card: the score still counts them, but a person should look.</p>' +
      (explainerExample ? '<p class="muted">Worked example for ' + esc(explainerExample.id) + ': (' + explainerExample.passes + ' asserted passes + ' + explainerExample.judged.toFixed(1) + ' judged score) / ' + explainerExample.total + ' cases x 100 = ' + explainerExample.index + '.</p>' : '') +
      '</div></details>';
    html += '<div id="model-detail" class="model-detail" hidden></div>';

    if (rejected.length) {
      html += '<div class="model-card" style="margin-top:12px"><h3>Tested and rejected</h3><pre>' +
        esc(rejected.map(function(entry) {
          return entry.id + (entry.reason ? '\\n  ' + entry.reason : '');
        }).join('\\n')) + '</pre></div>';
    }
    var content = $("models-content");
    content.innerHTML = html;
    var tbody = content.querySelector(".score-table tbody");
    if (tbody) {
      tbody.addEventListener("click", function(event) {
        var row = event.target.closest("tr[data-model]");
        if (!row) return;
        var id = row.getAttribute("data-model");
        var match = null;
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].row && entries[i].row.id === id) { match = entries[i]; break; }
        }
        if (match) openBenchLink(id, null, true); else showModelDetail(match);
      });
    }
  }

  // Deep links. The hash carries the bench tab, optionally a model and a case:
  //   #bench                                  the board
  //   #bench/<model>                          that model's drill-down
  //   #bench/<model>/<case>                   that case, highlighted
  // Model ids contain slashes, so each segment is encoded separately.
  function benchHash(modelId, caseKey) {
    var hash = "#bench";
    if (modelId) hash += "/" + encodeURIComponent(modelId);
    if (modelId && caseKey) hash += "/" + encodeURIComponent(caseKey);
    return hash;
  }

  function parseBenchHash(raw) {
    var text = String(raw || "").replace(/^#/, "");
    if (text !== "bench" && text.indexOf("bench/") !== 0) return null;
    var parts = text.split("/").slice(1);
    var caseKey = null;
    if (parts.length > 1) {
      // Accept both the encoded form the copy button writes (p3%2F2) and a
      // hand-typed one with a raw slash (p3/2).
      try { caseKey = decodeURIComponent(parts.slice(1).join("/")); }
      catch (error) { caseKey = parts.slice(1).join("/"); }
    }
    var model = null;
    if (parts[0]) {
      try { model = decodeURIComponent(parts[0]); } catch (error) { model = parts[0]; }
    }
    return { model: model, caseKey: caseKey };
  }

  function showModelDetail(entry, focusCase) {
    var host = $("model-detail");
    if (!host) return;
    if (!entry || !entry.score) {
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    var score = entry.score;
    var cases = score.cases || [];
    var passes = 0, judgedCount = 0, judgedSum = 0, assertedTotal = 0, appFailureList = [];
    cases.forEach(function(item) {
      if (item.excluded) { appFailureList.push(item); return; }
      if (item.family === "search") {
        judgedCount++;
        judgedSum += item.score == null ? 0 : item.score;
      } else {
        assertedTotal++;
        if (item.ok) passes++;
      }
    });
    var denominator = assertedTotal + judgedCount;

    var html = '<div class="detail-head"><div><h3>' + esc(entry.row.id) + '</h3>' +
      '<div class="muted">effort ' + esc(score.effort || "") +
      (score.commit ? ' · commit ' + esc(String(score.commit).slice(0, 7)) : "") +
      (score.judge && score.judge.model ? ' · judge ' + esc(score.judge.model) : "") +
      '</div></div>' +
      '<div class="detail-index"><span class="big">' + (score.index == null ? "—" : score.index) + '</span><span class="muted">/100</span></div>' +
      '<button type="button" class="detail-close" id="detail-close">Close</button></div>';
    html += '<p class="detail-math">' + passes + ' asserted passes + ' + judgedSum.toFixed(1) +
      ' judged score, over ' + denominator + ' cases, giving ' +
      (denominator ? Math.round(100 * (passes + judgedSum) / denominator) : "—") + '.</p>';

    var groups = [["search", "Search · judged by Clef"], ["reference", "Reference"], ["math", "Math"], ["notes", "Notes"]];
    groups.forEach(function(group) {
      var list = cases.filter(function(item) { return item.family === group[0] && !item.excluded; });
      if (!list.length) return;
      var fails = list.filter(function(item) { return !item.ok; }).length;
      html += '<h4 class="case-group">' + group[1] + ' <span class="muted">' +
        (list.length - fails) + ' pass · ' + fails + ' fail</span></h4>';
      list.forEach(function(item) { html += caseCard(item, entry.row.id); });
    });
    if (appFailureList.length) {
      html += '<h4 class="case-group">App failures · not counted against the model <span class="muted">' +
        appFailureList.length + ' case' + (appFailureList.length === 1 ? '' : 's') + '</span></h4>';
      appFailureList.forEach(function(item) { html += caseCard(item, entry.row.id); });
    }

    host.innerHTML = html;
    host.hidden = false;
    var closes = $("detail-close");
    if (closes) {
      closes.addEventListener("click", function() {
        host.hidden = true;
        host.innerHTML = "";
        if (location.hash.indexOf("#bench") === 0) history.replaceState(null, "", "#bench");
      });
    }
    var linkButtons = host.querySelectorAll(".case-link");
    for (var linkIndex = 0; linkIndex < linkButtons.length; linkIndex++) {
      (function(button) {
        button.addEventListener("click", function(event) {
          event.stopPropagation();
          var hash = button.getAttribute("data-link");
          var url = location.origin + location.pathname + location.search + hash;
          location.hash = hash;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(url).then(function() {
              button.classList.add("copied");
              setTimeout(function() { button.classList.remove("copied"); }, 1200);
            }, function() {});
          }
        });
      })(linkButtons[linkIndex]);
    }
    if (focusCase) {
      var cards = host.querySelectorAll(".case-card");
      var found = null;
      for (var caseIndex = 0; caseIndex < cards.length; caseIndex++) {
        if (cards[caseIndex].getAttribute("data-case") === focusCase) { found = cards[caseIndex]; break; }
      }
      if (found) {
        found.classList.add("target");
        found.scrollIntoView({ behavior: "smooth", block: "center" });
      } else {
        host.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    } else {
      host.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function caseCard(item, modelId) {
    var judged = item.pPass != null;
    var caseKey = item.id || item.caseId || "";
    var facts = [];
    if (judged) {
      facts.push("p(correct) " + Number(item.pPass).toFixed(3));
      if (item.confidence != null) facts.push("confidence " + Number(item.confidence).toFixed(3));
      if (item.score != null) facts.push("case score " + Number(item.score).toFixed(2));
    } else if (item.ms != null) {
      facts.push(item.ms + " ms");
    }
    var body = '<div class="case-head">' +
      (item.excluded
        ? '<span class="chip bad">app failure</span>'
        : '<span class="chip ' + (item.ok ? "ok" : "bad") + '">' + (item.ok ? "pass" : "fail") + '</span>') +
      '<code>' + esc(item.caseId || item.id) +
      (item.kind === "pair" && item.turn ? ' · turn ' + item.turn : '') + '</code>' +
      '<span class="muted">' + esc(facts.join(" · ")) + '</span>' +
      (modelId && caseKey ? '<button type="button" class="case-link" data-link="' +
        esc(benchHash(modelId, caseKey)) + '" title="Copy a link to this case">' +
        '<svg width="13" height="13" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">' +
        '<path d="M12.586 3.172a2 2 0 0 1 2.828 0l1.414 1.414a2 2 0 0 1 0 2.828l-4.243 4.243a2 2 0 0 1-2.828 0l-1.06-1.06-1.414 1.414 1.06 1.06a4 4 0 0 0 5.657 0l4.243-4.243a4 4 0 0 0 0-5.656l-1.414-1.415a4 4 0 0 0-5.657 0l-1.06 1.061 1.414 1.414 1.06-1.06Z"/>' +
        '<path d="M7.414 16.828a2 2 0 0 1-2.828 0l-1.414-1.414a2 2 0 0 1 0-2.828l4.243-4.243a2 2 0 0 1 2.828 0l1.06 1.06 1.414-1.414-1.06-1.06a4 4 0 0 0-5.657 0L1.757 11.17a4 4 0 0 0 0 5.656l1.414 1.415a4 4 0 0 0 5.657 0l1.06-1.061-1.414-1.414-1.06 1.06Z"/>' +
        '</svg></button>' : '') +
      '</div>';

    if (item.excluded) {
      body += '<div class="block-label">app failure · not counted against the model</div><div class="block-text">' + esc(item.excluded) + '</div>';
    }

    if (item.rubric || item.expect) {
      body += '<div class="block-label">' + (judged ? "rubric" : "expectation") + '</div>' +
        '<div class="block-text">' + esc(item.rubric || item.expect) + '</div>';
    }
    if (item.question) {
      body += '<div class="block-label">question</div><div class="block-text">' + esc(item.question) + '</div>';
    }
    if (judged) {
      body += '<div class="block-label">answer</div><div class="block-text">' + esc(item.answer || "") + '</div>';
    } else if (item.turns && item.turns.length) {
      item.turns.forEach(function(turn, index) {
        var reply = turn.reply || "";
        var broken = reply.indexOf("Network request timed out") === 0 || reply.indexOf("Network request failed") === 0;
        body += '<div class="block-label">turn ' + (index + 1) +
          (turn.prompt ? " · " + esc(turn.prompt) : "") +
          (turn.tools && turn.tools.length ? " · " + esc(turn.tools.join(", ")) : "") + '</div>' +
          '<div class="block-text' + (broken ? " bad-text" : "") + '">' + esc(reply) + '</div>';
      });
    }
    if (item.calls && item.calls.length) {
      body += '<details class="inputs"><summary>LLM input · ' + item.calls.length +
        (item.calls.length === 1 ? ' call' : ' calls') + '</summary>';
      item.calls.forEach(function(call, index) {
        body += '<div class="block-label">call ' + (index + 1) +
          (call.model ? ' · ' + esc(call.model) : '') +
          (call.effort ? ' · effort ' + esc(call.effort) : '') + '</div>';
        (call.messages || []).forEach(function(message) {
          body += '<div class="msg-role">' + esc(message.role) + '</div>' +
            '<pre class="msg-text">' + esc(message.content) + '</pre>';
        });
        if (call.reply) {
          body += '<div class="msg-role">reply</div><pre class="msg-text reply">' + esc(call.reply) + '</pre>';
        }
      });
      body += '</details>';
    }
    if (item.failures && item.failures.length) {
      body += '<div class="block-label">failures</div><div class="block-text">' + esc(item.failures.join(" · ")) + '</div>';
    }
    return '<div class="case-card' + (item.ok && !item.excluded ? "" : " fail") + '" data-case="' + esc(caseKey) + '">' + body + '</div>';
  }

  function setView(name) {
    var models = name === 'models';
    var pipeline = name === 'pipeline';
    $("evals-view").hidden = models || pipeline;
    $("models-view").hidden = !models;
    $("pipeline-view").hidden = !pipeline;
    $("tab-evals").classList.toggle("active", !models && !pipeline);
    $("tab-models").classList.toggle("active", models);
    $("tab-pipeline").classList.toggle("active", pipeline);
    $("stats").style.visibility = models || pipeline ? "hidden" : "visible";
    // Keep the address bar linkable: #bench is the board, #pipeline is the
    // routing view, and the bare URL is the eval list.
    if (models && location.hash.indexOf("#bench") !== 0) {
      history.replaceState(null, "", "#bench");
    } else if (pipeline && location.hash.indexOf("#pipeline") !== 0) {
      history.replaceState(null, "", "#pipeline");
    } else if (!models && !pipeline &&
        (location.hash.indexOf("#bench") === 0 || location.hash.indexOf("#pipeline") === 0)) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }

  function openBenchLink(modelId, caseKey, viaClick) {
    var entry = null;
    for (var i = 0; i < benchEntries.length; i++) {
      if (benchEntries[i].row && benchEntries[i].row.id === modelId) { entry = benchEntries[i]; break; }
    }
    setView("models");
    if (!modelId) {
      var host = $("model-detail");
      if (host) { host.hidden = true; host.innerHTML = ""; }
      return;
    }
    if (!entry) {
      // Unknown or half-typed link: show the board rather than whatever
      // drill-down happened to be open.
      var stale = $("model-detail");
      if (stale) { stale.hidden = true; stale.innerHTML = ""; }
      return;
    }
    showModelDetail(entry, caseKey || null);
    if (viaClick) location.hash = benchHash(modelId, caseKey || null);
  }

  function select(key) {
    state.selected = key;
    if (key) location.hash = encodeURIComponent(key);
    renderList();
    renderDetail();
  }

  function applyFilters() {
    renderStats();
    renderSources();
    renderList();
    var rows = filtered();
    if (!rows.some(function(entry) { return entry.key === state.selected; })) {
      state.selected = rows.length ? rows[0].key : null;
    }
    renderDetail();
  }

  $("search").addEventListener("input", function(event) {
    state.q = event.target.value;
    applyFilters();
  });
  ["kind", "model", "effort", "result", "cause"].forEach(function(id) {
    $(id).addEventListener("change", function(event) {
      state[id] = event.target.value;
      applyFilters();
    });
  });
  $("tab-evals").addEventListener("click", function() { setView("evals"); });
  $("tab-models").addEventListener("click", function() { setView("models"); });
  $("tab-pipeline").addEventListener("click", function() {
    renderPipeline();
    setView("pipeline");
  });
  $("list").addEventListener("click", function(event) {
    var button = event.target.closest(".item");
    if (button) select(button.getAttribute("data-key"));
  });

  initFilters();
  var deepLink = parseBenchHash(location.hash);
  var initial = decodeURIComponent((location.hash || "").replace(/^#/, ""));
  state.selected = DATA.entries.some(function(entry) { return entry.key === initial; }) ?
    initial : (DATA.entries[0] ? DATA.entries[0].key : null);
  renderModels();
  renderPipeline();
  applyFilters();
  if (deepLink) {
    openBenchLink(deepLink.model, deepLink.caseKey, false);
  } else if (location.hash === "#pipeline") {
    setView("pipeline");
  }

  window.addEventListener("hashchange", function() {
    var target = parseBenchHash(location.hash);
    if (target) {
      openBenchLink(target.model, target.caseKey, false);
    } else if (location.hash === "#pipeline") {
      renderPipeline();
      setView("pipeline");
    } else if (location.hash === "" || location.hash === "#") {
      setView("evals");
    }
  });
})();
</script>
</body>
</html>`;

export function renderDashboard(data) {
    var json = JSON.stringify(data).replace(/</g, '\\u003c');
    return HTML
        .replace('__ICON__', function() { return iconDataUri(); })
        .replace('__DATA__', function() {
            return json;
        });
}

function iconDataUri() {
    try {
        var svg = fs.readFileSync(path.join(REPO_ROOT, 'design', 'icon.svg'), 'utf8');
        return 'data:image/svg+xml,' + encodeURIComponent(svg);
    } catch (error) {
        return '';
    }
}

export function main() {
    var args = process.argv.slice(2);
    var out = path.join(REPO_ROOT, 'docs', 'eval-dashboard.html');
    for (var i = 0; i < args.length; i++) {
        if (args[i].indexOf('--out=') === 0) {
            out = args[i].slice('--out='.length);
        }
    }
    var data = collectDashboard(OUT_DIR);
    // Prefer the target file's own embedded bench data; for a custom --out,
    // fall back to the checked-in dashboard so a temp path cannot erase the
    // published bench.
    var fallback = fs.existsSync(out) ? out : path.join(REPO_ROOT, 'docs', 'eval-dashboard.html');
    data = reuseBenchData(data, fallback);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, renderDashboard(data));
    console.log('dashboard: ' + out);
    console.log('reports: ' + data.reports.length + ', results: ' + data.entries.length);
    if (data.skipped.length) {
        console.log('skipped: ' + data.skipped.length + ' unsupported file(s)');
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
