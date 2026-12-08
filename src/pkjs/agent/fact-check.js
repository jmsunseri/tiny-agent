/**
 * Shadow fact plan, evidence and coverage.
 *
 * This module does not change an answer. It turns the resolved facts into a
 * small list of needs, collects the evidence the turn already has, and reports
 * whether each need is satisfied, ambiguous or missing. The web flow logs the
 * result so the contract in docs/fact-coverage.md can be measured before any
 * behaviour moves onto it.
 *
 * No English word lists or capitalisation rules: matching is containment on
 * normalised text, and numbers are compared numerically.
 */

function normalized(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

function lower(value) {
    return normalized(value).toLowerCase();
}

function contains(haystack, needle) {
    var text = lower(haystack);
    var wanted = lower(needle);
    return !!wanted && text.indexOf(wanted) !== -1;
}

function isNumeric(value) {
    return /^[-+]?\d+(?:[.,]\d+)?/.test(normalized(value));
}

function numberValue(value) {
    var match = normalized(value).replace(/,/g, '').match(/^[-+]?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
}

function need(subject, property, role) {
    return {
        id: 'need-' + role,
        subject: normalized(subject),
        property: normalized(property),
        role: role
    };
}

/**
 * Build the needs a question implies from the resolver's existing facts.
 * A comparison is two needs plus the comparison relation; a follow-up with a
 * prior subject is one need whose subject came from the previous answer.
 */
function buildPlan(prompt, facts, ctx) {
    facts = facts || {};
    ctx = ctx || {};
    var reference = normalized(facts.reference);
    var against = normalized(facts.compareTo || facts.compare_to);
    var priorSubject = normalized(facts.priorSubject || facts.prior_subject);
    var topic = normalized(facts.topic);
    var property = normalized(facts.attribute) || topic;
    var subject = reference || priorSubject || (!against ? topic : '');
    var relation = normalized(facts.relation);
    var target = normalized(ctx.targetKind);

    var needs = [];
    if (subject) {
        needs.push(need(subject, property, 'subject'));
    }
    if (against && against !== subject) {
        needs.push(need(against, property, 'against'));
    }

    return {
        prompt: normalized(prompt),
        needs: needs,
        relation: relation === 'compare' ? 'compare' :
            (target === 'time' ? 'time' : (target || relation || 'value')),
        constraints: {
            time: ctx.timeWindow ? normalized(ctx.timeWindow.label) : '',
            timeKind: ctx.timeWindow ? normalized(ctx.timeWindow.kind) : '',
            place: normalized(facts.place)
        }
    };
}

/**
 * Evidence already in the conversation. A prior value belongs to the thing it
 * was said about: in a comparison that is the `compare_to` side, while the
 * prior subject is a name, not a value.
 */
function evidenceFromFacts(facts) {
    facts = facts || {};
    var out = [];
    var property = normalized(facts.attribute) || normalized(facts.topic);
    var priorValue = normalized(facts.priorValue || facts.prior_value);
    var priorSubject = normalized(facts.priorSubject || facts.prior_subject);
    // A prior value only belongs to the current need when it is the other side
    // of a comparison. In a non-comparison follow-up it is usually the value of
    // the property answered last turn, not of the property asked now.
    var against = normalized(facts.compareTo || facts.compare_to);
    if (priorValue && priorValue !== priorSubject && against) {
        out.push({
            id: 'history-value',
            subject: against,
            property: property,
            value: priorValue,
            source: { kind: 'history' },
            raw: priorValue,
            asOf: ''
        });
    }
    if (priorSubject) {
        out.push({
            id: 'history-subject',
            subject: priorSubject,
            property: '',
            value: '',
            source: { kind: 'history' },
            raw: priorSubject,
            asOf: ''
        });
    }
    return out;
}

function firstResult(result) {
    var data = result && result.data ? result.data : {};
    var results = data.results || [];
    return {
        data: data,
        item: results[0] || {}
    };
}

/**
 * Evidence from a focused or full web result. The raw text is enough to show
 * that a subject is present; a structured value comes from an extraction.
 */
function evidenceFromResult(result) {
    var data = result && result.data ? result.data : {};
    var results = data.results || [];
    var out = [];
    for (var i = 0; i < results.length && i < 3; i++) {
        var item = results[i] || {};
        out.push({
            id: 'result-' + (i + 1),
            subject: '',
            property: '',
            value: '',
            source: {
                kind: data.source === 'page' ? 'page' : 'snippet',
                title: normalized(item.title),
                url: item.url || '',
                query: normalized(data.query)
            },
            raw: normalized((item.title || '') + ': ' + (item.description || '')),
            asOf: ''
        });
    }
    if (!out.length && result && result.text) {
        out.push({
            id: 'result-text',
            subject: '',
            property: '',
            value: '',
            source: { kind: 'text', title: '', url: '', query: normalized(data.query) },
            raw: normalized(result.text),
            asOf: ''
        });
    }
    return out;
}

function evidenceFromExtraction(facts, found, result) {
    if (!found || !found.answer) {
        return [];
    }
    facts = facts || {};
    var first = firstResult(result);
    return [{
        id: 'extract-1',
        subject: normalized(facts.reference) ||
            normalized(facts.priorSubject || facts.prior_subject) ||
            normalized(facts.compareTo || facts.compare_to),
        property: normalized(facts.attribute) || normalized(facts.topic),
        value: normalized(found.answer),
        source: {
            kind: first.data.source === 'page' ? 'page' : 'snippet',
            title: normalized(first.item.title),
            url: first.item.url || '',
            query: normalized(first.data.query)
        },
        raw: normalized(first.item.description) || normalized(result && result.text),
        asOf: normalized(found.date)
    }];
}

function subjectMatches(needValue, evidence) {
    if (!needValue.subject) {
        return true;
    }
    var text = [evidence.subject, evidence.raw].join(' ');
    return contains(text, needValue.subject);
}

function propertyMatches(needValue, evidence) {
    if (!needValue.property) {
        return true;
    }
    var text = [evidence.property, evidence.raw].join(' ');
    return contains(text, needValue.property);
}

function scaleSuffix(value) {
    return lower(normalized(value).replace(/^[-+]?\d+(?:[.,]\d+)?/, ''))
        .replace(/^[\s,]+/, '');
}

function valuesAgree(left, right) {
    var a = numberValue(left);
    var b = numberValue(right);
    if (a !== null && b !== null) {
        if (a === b) {
            return true;
        }
        // The same scale word or unit ("million", "meters", and so on) lets a
        // rounded measurement differ a little. A bare whole number, such as a
        // year, must match exactly.
        var suffixA = scaleSuffix(left);
        var suffixB = scaleSuffix(right);
        if (!suffixA || suffixA !== suffixB) {
            return false;
        }
        var high = Math.max(Math.abs(a), Math.abs(b));
        return high > 0 && Math.abs(a - b) / high <= 0.10;
    }
    var x = lower(left);
    var y = lower(right);
    return !!x && !!y && (x.indexOf(y) !== -1 || y.indexOf(x) !== -1);
}

/**
 * Match the needs against the evidence. Only a structured value satisfies a
 * need; a raw snippet that mentions the subject is ambiguous, which is the
 * signal the design note wants to expose.
 */
function coverage(plan, evidence) {
    var out = {
        satisfied: [],
        ambiguous: [],
        missing: [],
        conflicting: []
    };
    var needs = (plan && plan.needs) || [];
    for (var i = 0; i < needs.length; i++) {
        var want = needs[i];
        var candidates = [];
        for (var j = 0; j < evidence.length; j++) {
            if (subjectMatches(want, evidence[j]) &&
                propertyMatches(want, evidence[j])) {
                candidates.push(evidence[j]);
            }
        }
        if (!candidates.length) {
            out.missing.push(want.id);
            continue;
        }
        var values = [];
        for (var k = 0; k < candidates.length; k++) {
            if (candidates[k].value) {
                values.push(candidates[k].value);
            }
        }
        if (!values.length) {
            out.ambiguous.push(want.id);
            continue;
        }
        var conflict = false;
        for (var a = 0; a < values.length && !conflict; a++) {
            for (var b = a + 1; b < values.length; b++) {
                if (!valuesAgree(values[a], values[b])) {
                    conflict = true;
                    break;
                }
            }
        }
        if (conflict) {
            out.conflicting.push(want.id);
        } else {
            out.satisfied.push(want.id);
        }
    }
    return out;
}

function summarize(prompt, facts, ctx, result, found) {
    var plan = buildPlan(prompt, facts, ctx);
    var evidence = evidenceFromFacts(facts)
        .concat(evidenceFromExtraction(facts, found, result))
        .concat(evidenceFromResult(result));
    return {
        prompt: normalized(prompt),
        relation: plan.relation,
        needs: plan.needs,
        constraints: plan.constraints,
        evidence: evidence.map(function(item) {
            return {
                id: item.id,
                subject: item.subject,
                property: item.property,
                value: item.value,
                kind: item.source && item.source.kind,
                title: item.source && item.source.title
            };
        }),
        coverage: coverage(plan, evidence)
    };
}

exports.buildPlan = buildPlan;
exports.evidenceFromFacts = evidenceFromFacts;
exports.evidenceFromResult = evidenceFromResult;
exports.evidenceFromExtraction = evidenceFromExtraction;
exports.coverage = coverage;
exports.summarize = summarize;
exports.valuesAgree = valuesAgree;
