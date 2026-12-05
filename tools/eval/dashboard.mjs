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
    if (data && data.family === 'messages' && data.cases && data.cases.length) {
        return {
            kind: 'messages',
            model: '',
            effort: '',
            generatedAt: data.generatedAt || '',
            entries: messagesEntries(file, data),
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
        if (/^(e2e-report|preflight-report|router-report|router-multi-report|weather-report|convert-report|timer-report|nearby-report|directions-report|messages-report)\.json$/.test(file)) {
            var runData = readJson(full);
            if (runData && !runData.family) {
                if (file === 'nearby-report.json') runData.family = 'nearby';
                if (file === 'directions-report.json') runData.family = 'directions';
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
    entries = deduped;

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
<script id="eval-data" type="application/json">__DATA__</script>
<script>
(function() {
  "use strict";
  var DATA = JSON.parse(document.getElementById("eval-data").textContent);
  var state = { q: "", kind: "all", model: "all", effort: "all", result: "all", selected: null };
  var benchEntries = [];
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
    var bits = [entry.title, entry.subtitle, entry.model, entry.effort, entry.source, entry.result];
    (entry.promptBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.responseBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.extraBlocks || []).forEach(function(block) { bits.push(block.label, block.text); });
    (entry.trace || []).forEach(function(row) { bits.push(row.stage, row.preview, row.verdict); });
    return lower(bits.join("\\n"));
  }

  function filtered() {
    var q = lower(state.q);
    return DATA.entries.filter(function(entry) {
      if (state.kind !== "all" && entry.kind !== state.kind) return false;
      if (state.model !== "all" && entry.model !== state.model) return false;
      if (state.effort !== "all" && entry.effort !== state.effort) return false;
      if (state.result !== "all" && lower(entry.result) !== state.result) return false;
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
      if (entry.result) results[lower(entry.result)] = true;
    });
    var resultLabels = { changed: "routing changed" };
    Object.keys(results).sort().forEach(function(result) {
      option($("result"), result, resultLabels[result] || result);
    });
  }

  function renderStats() {
    var models = uniques("model").length;
    var reports = DATA.reports.length;
    var passed = DATA.entries.filter(function(entry) { return lower(entry.result) === "pass"; }).length;
    var failed = DATA.entries.filter(function(entry) { return lower(entry.result) === "fail" || lower(entry.result) === "error"; }).length;
    $("stats").innerHTML =
      '<div class="stat"><b>' + DATA.entries.length + '</b><small>results</small></div>' +
      '<div class="stat"><b>' + reports + '</b><small>reports</small></div>' +
      '<div class="stat"><b>' + models + '</b><small>models</small></div>' +
      '<div class="stat"><b>' + passed + '</b><small>pass</small></div>' +
      '<div class="stat"><b>' + failed + '</b><small>fail</small></div>';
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
      return '<button class="item' + active + '" data-key="' + esc(entry.key) + '">' +
        '<div class="top"><span class="title">' + esc(entry.title) + '</span>' + badge(entry.kind, entry.result) + '</div>' +
        '<div class="sub">' + esc([entry.model, entry.effort, entry.source].filter(Boolean).join(" · ")) + '</div>' +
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

  function renderDetail() {
    var entry = DATA.entries.filter(function(item) { return item.key === state.selected; })[0];
    if (!entry) {
      $("detail").innerHTML = '<div class="empty">Select an eval result.</div>';
      return;
    }
    var html = '<div class="detail-head"><div><h2>' + esc(entry.title) + '</h2>' +
      '<div class="sub">' + esc(entry.subtitle || "") + '</div>' +
      '<div class="chips">' + badge(entry.kind, entry.result) +
      (entry.model ? '<span class="badge">' + esc(entry.model) + '</span>' : "") +
      (entry.effort ? '<span class="badge">' + esc(entry.effort) + '</span>' : "") +
      (entry.generatedAt ? '<span class="badge">' + esc(entry.generatedAt) + '</span>' : "") +
      '<span class="badge">' + esc(entry.source) + '</span></div></div></div>';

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
          (families.search.excluded ? ' · ' + families.search.excluded + ' excl' : '')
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
      'A case is excluded, not failed, when the app cannot supply the answer: q04 asks for a website and the payload strips result URLs, and p2 turn 2 was handed the span "9.8x Bigger" with no subject. ' +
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
    var passes = 0, judgedCount = 0, judgedSum = 0, assertedTotal = 0, excludedList = [];
    cases.forEach(function(item) {
      if (item.excluded) { excludedList.push(item); return; }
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
    if (excludedList.length) {
      html += '<h4 class="case-group">Excluded · not scored <span class="muted">' +
        excludedList.length + ' case' + (excludedList.length === 1 ? '' : 's') + '</span></h4>';
      excludedList.forEach(function(item) { html += caseCard(item, entry.row.id); });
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
        ? '<span class="chip skip">excluded</span>'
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
      body += '<div class="block-label">not scored</div><div class="block-text">' + esc(item.excluded) + '</div>';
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
    return '<div class="case-card' + (item.ok || item.excluded ? "" : " fail") + '" data-case="' + esc(caseKey) + '">' + body + '</div>';
  }

  function setView(name) {
    var models = name === 'models';
    $("evals-view").hidden = models;
    $("models-view").hidden = !models;
    $("tab-evals").classList.toggle("active", !models);
    $("tab-models").classList.toggle("active", models);
    $("stats").style.visibility = models ? "hidden" : "visible";
    // Keep the address bar linkable: #bench is the board, the bare URL is the
    // eval list.
    if (models && location.hash.indexOf("#bench") !== 0) {
      history.replaceState(null, "", "#bench");
    } else if (!models && location.hash.indexOf("#bench") === 0) {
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
  ["kind", "model", "effort", "result"].forEach(function(id) {
    $(id).addEventListener("change", function(event) {
      state[id] = event.target.value;
      applyFilters();
    });
  });
  $("tab-evals").addEventListener("click", function() { setView("evals"); });
  $("tab-models").addEventListener("click", function() { setView("models"); });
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
  applyFilters();
  if (deepLink) openBenchLink(deepLink.model, deepLink.caseKey, false);

  window.addEventListener("hashchange", function() {
    var target = parseBenchHash(location.hash);
    if (target) {
      openBenchLink(target.model, target.caseKey, false);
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
