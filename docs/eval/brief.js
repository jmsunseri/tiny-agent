/**
 * The brief for one eval case: the short block to paste into an agent chat.
 *
 * Loaded by the dashboard page as a classic script (window.evalBrief) and by
 * `npm run eval:show` through require(), so the page and the terminal produce
 * the same text. It points at the result file for the full chain rather than
 * inlining it.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.evalBrief = factory();
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function collapseWhitespace(text) {
        var out = '';
        var pendingSpace = false;
        for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (ch.trim() === '') {
                pendingSpace = out.length > 0;
            } else {
                if (pendingSpace) out += ' ';
                pendingSpace = false;
                out += ch;
            }
        }
        return out;
    }

    function clip(value, max) {
        var text = typeof value === 'string' ? value : JSON.stringify(value);
        if (text === undefined) text = '';
        text = collapseWhitespace(text);
        return text.length > max ? text.slice(0, max - 1) + '…' : text;
    }

    function code(value, max) {
        var text = clip(value, max);
        return text.indexOf('`') === -1 ? '`' + text + '`' : '"' + text + '"';
    }

    function turnSuffix(check) {
        return check.turn == null ? '' : ' (turn ' + check.turn + ')';
    }

    function failureLine(check) {
        if (check.check === 'rubric') {
            var sure = 'p(pass)=' + (check.pPass == null ? '?' : check.pPass.toFixed(2)) +
                ', confidence=' + (check.confidence == null ? '?' : check.confidence.toFixed(2));
            return '- `rubric`' + turnSuffix(check) + ': judge said ' + check.choice + ' (' + sure + ')';
        }
        return '- `' + check.check + '`' + turnSuffix(check) + ': expected ' +
            code(check.expected, 120) + ', got ' + code(check.actual, 160);
    }

    function attention(item) {
        var lines = [];
        if (item.verdict === 'error') {
            lines.push('- error (' + item.cause + '): ' + clip(item.error, 200));
        }
        for (var i = 0; i < item.checks.length; i++) {
            if (!item.checks[i].ok) lines.push(failureLine(item.checks[i]));
        }
        if (item.verdict === 'uncertain') {
            for (var j = 0; j < item.checks.length; j++) {
                var check = item.checks[j];
                if (check.check === 'rubric' && check.ok) lines.push(failureLine(check));
            }
        }
        if (item.excluded) {
            for (var k = 0; k < item.excluded.length; k++) lines.push('- excluded: ' + clip(item.excluded[k], 200));
        }
        return lines;
    }

    function stepLine(step, index) {
        var name = step.stage + (step.label ? ' / ' + step.label : '') +
            (step.turn == null ? '' : ' (turn ' + step.turn + ')');
        var parts = [index + '. ' + name];
        if (typeof step.ms === 'number') parts.push(step.ms + ' ms');
        if (step.error) parts.push('error: ' + clip(step.error.message || step.error, 120));
        return parts.join(' — ');
    }

    /**
     * @param {object} result  the eval result file (docs/eval/results/<eval>.json)
     * @param {object} item    one entry of result.cases
     * @param {object} [options]  { file: result file path, repo: "owner/name" }
     */
    function brief(result, item, options) {
        options = options || {};
        var file = options.file || ('docs/eval/results/' + result.eval + '.json');
        var lines = [];
        lines.push('# ' + result.eval + ' / ' + item.id + ' — ' + item.verdict + ' (' + item.cause + ')');
        lines.push('');
        lines.push(item.title);
        lines.push('');
        lines.push('- Result file: `' + file + '`');
        lines.push('- Repro: `npm run eval -- ' + result.eval + ' --only=' + item.id + '` (a check run; it writes nothing)');
        lines.push('- Ran: ' + result.finishedAt + ' on ' + (result.commit || 'unknown commit') +
            (result.dirty ? ' with uncommitted changes' : ''));
        if (item.reply) lines.push('- Reply: ' + code(item.reply, 240));
        if (item.excluded) lines.push('- Excluded: ' + clip(item.excluded.join('; '), 240));

        var attentionLines = attention(item);
        if (attentionLines.length) {
            lines.push('');
            lines.push('## What needs attention');
            lines.push('');
            for (var i = 0; i < attentionLines.length; i++) lines.push(attentionLines[i]);
        }

        lines.push('');
        lines.push('## Chain (' + item.chain.length + ' steps)');
        lines.push('');
        for (var s = 0; s < item.chain.length; s++) lines.push(stepLine(item.chain[s], s + 1));
        lines.push('');
        lines.push('The full chain — every prompt, state, decision and tool result — is in the result file above, ' +
            'in `cases[]` where `id` is `' + item.id + '`.');
        return lines.join('\n');
    }

    return { brief: brief };
}));
