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

var util = require('./util');

function lower(value) {
    return util.normalized(value).toLowerCase();
}

function contains(haystack, needle) {
    var text = lower(haystack);
    var wanted = lower(needle);
    return !!wanted && text.indexOf(wanted) !== -1;
}

function isNumeric(value) {
    return /^[-+]?\d+(?:[.,]\d+)?/.test(util.normalized(value));
}

function numberValue(value) {
    var match = util.normalized(value).replace(/,/g, '').match(/^[-+]?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
}

function need(subject, property, role) {
    return {
        id: 'need-' + role,
        subject: util.normalized(subject),
        property: util.normalized(property),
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
    var reference = util.normalized(facts.reference);
    var against = util.normalized(facts.compareTo || facts.compare_to);
    var priorSubject = util.normalized(facts.priorSubject || facts.prior_subject);
    var topic = util.normalized(facts.topic);
    var property = util.normalized(facts.attribute) || topic;
    var subject = reference || priorSubject || (!against ? topic : '');
    var relation = util.normalized(facts.relation);
    var target = util.normalized(ctx.targetKind);

    var comparison = !!against && lower(against) !== lower(subject);
    var needs = [];
    if (subject) {
        needs.push(need(subject, property, 'subject'));
    }
    if (comparison) {
        needs.push(need(against, property, 'against'));
    }

    return {
        prompt: util.normalized(prompt),
        needs: needs,
        relation: comparison ? 'compare' :
            (relation === 'compare' ? 'compare' :
                (target === 'time' ? 'time' : (target || relation || 'value'))),
        constraints: {
            time: ctx.timeWindow ? util.normalized(ctx.timeWindow.label) : '',
            timeKind: ctx.timeWindow ? util.normalized(ctx.timeWindow.kind) : '',
            place: util.normalized(facts.place)
        }
    };
}

/**
 * Evidence already in the conversation. A prior value belongs to the thing it
 * was said about: in a comparison that is the `compare_to` side, while the
 * prior subject is a name, not a value.
 */
function subjectsMatch(left, right) {
    return !!left && !!right && (contains(left, right) || contains(right, left));
}

function propertiesMatch(left, right) {
    return !left || !right || contains(left, right) || contains(right, left);
}

// Bind the previous answer's value to a need only when the subject and the
// property agree with what that answer was about. A comparison carries the
// same property for both sides even when the request words differ ("taller"
// versus "height"); other follow-ups must name the same property.
function evidenceFromFacts(facts, plan, previousPlan) {
    facts = facts || {};
    plan = plan || {};
    var out = [];
    var priorValue = util.normalized(facts.priorValue || facts.prior_value);
    var priorSubject = util.normalized(facts.priorSubject || facts.prior_subject);
    var needs = plan.needs || [];
    var previousNeeds = (previousPlan && previousPlan.needs) || [];
    var target = null;
    if (priorValue && priorValue !== priorSubject) {
        for (var i = 0; i < needs.length && !target; i++) {
            for (var j = 0; j < previousNeeds.length; j++) {
                var previous = previousNeeds[j];
                if (!subjectsMatch(previous.subject, needs[i].subject)) {
                    continue;
                }
                if (plan.relation === 'compare' ||
                    propertiesMatch(previous.property, needs[i].property)) {
                    target = needs[i];
                    break;
                }
            }
        }
        if (target) {
            out.push({
                id: 'history-value',
                subject: target.subject,
                property: target.property,
                value: priorValue,
                source: { kind: 'history' },
                raw: priorValue,
                asOf: ''
            });
        }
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

/**
 * Find the value written for a subject in a snippet. The last occurrence is
 * used because a title often names both sides while the description carries
 * the measurements ("Osaka vs Tokyo: ... Osaka: 2.6 million"). No word list:
 * the subject is the plan's own text and the value is the nearest number plus
 * its following unit/scale word.
 */
function subjectPosition(text, subject) {
    var haystack = util.normalized(text);
    var wanted = util.normalized(subject);
    if (!haystack || !wanted) {
        return null;
    }
    var lowerText = lower(haystack);
    var lowerWanted = lower(wanted);
    var index = -1;
    var matchLength = 0;
    var from = 0;
    while (from <= lowerText.length) {
        var at = lowerText.indexOf(lowerWanted, from);
        if (at === -1) {
            break;
        }
        index = at;
        matchLength = lowerWanted.length;
        from = at + lowerWanted.length;
    }
    if (index === -1 && wanted.indexOf(' ') !== -1) {
        var words = wanted.split(' ');
        for (var i = words.length - 1; i >= 0; i--) {
            if (words[i].length < 2) {
                continue;
            }
            var word = lower(words[i]);
            from = 0;
            while (from <= lowerText.length) {
                var found = lowerText.indexOf(word, from);
                if (found === -1) {
                    break;
                }
                index = found;
                matchLength = word.length;
                from = found + word.length;
            }
            if (index !== -1) {
                break;
            }
        }
    }
    if (index === -1) {
        return null;
    }
    return { text: haystack, index: index, length: matchLength };
}

function subjectPresent(text, subject) {
    return !!subjectPosition(text, subject);
}

function findValue(text, subject) {
    var position = subjectPosition(text, subject);
    if (!position) {
        return '';
    }
    var rest = position.text.slice(position.index + position.length);
    var number = rest.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/);
    if (!number) {
        return '';
    }
    var after = rest.slice(number.index + String(number[0]).length);
    var suffix = after.match(/^\s*([^\s,.;:()\[\]{}·•]+)/);
    return util.normalized(number[0] + (suffix ? ' ' + suffix[1] : ''));
}

function valuesFor(item, needs) {
    var text = item && item.description ? item.description : '';
    var out = [];
    for (var i = 0; i < (needs || []).length; i++) {
        out.push(findValue(text, needs[i].subject));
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
function evidenceFromResult(result, plan) {
    var data = result && result.data ? result.data : {};
    var results = data.results || [];
    var needs = (plan && plan.needs) || [];
    var out = [];
    for (var i = 0; i < results.length && i < 3; i++) {
        var item = results[i] || {};
        var source = {
            kind: data.source === 'page' ? 'page' : 'snippet',
            title: util.normalized(item.title),
            url: item.url || '',
            query: util.normalized(data.query)
        };
        out.push({
            id: 'result-' + (i + 1),
            subject: '',
            property: '',
            value: '',
            source: source,
            raw: util.normalized((item.title || '') + ': ' + (item.description || '')),
            asOf: ''
        });
        // The same snippet can carry a structured value for each need. Keep
        // the raw result too: a bad extraction must not remove the evidence.
        var values = valuesFor(item, needs);
        for (var n = 0; n < needs.length; n++) {
            if (!values[n]) {
                continue;
            }
            out.push({
                id: 'result-' + (i + 1) + '-need-' + (n + 1),
                subject: needs[n].subject,
                property: needs[n].property,
                value: values[n],
                source: source,
                raw: util.normalized(item.description),
                asOf: ''
            });
        }
    }
    if (!out.length && result && result.text) {
        out.push({
            id: 'result-text',
            subject: '',
            property: '',
            value: '',
            source: { kind: 'text', title: '', url: '', query: util.normalized(data.query) },
            raw: util.normalized(result.text),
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
        subject: util.normalized(facts.reference) ||
            util.normalized(facts.priorSubject || facts.prior_subject) ||
            util.normalized(facts.compareTo || facts.compare_to),
        property: util.normalized(facts.attribute) || util.normalized(facts.topic),
        value: util.normalized(found.answer),
        source: {
            kind: first.data.source === 'page' ? 'page' : 'snippet',
            title: util.normalized(first.item.title),
            url: first.item.url || '',
            query: util.normalized(first.data.query)
        },
        raw: util.normalized(first.item.description) || util.normalized(result && result.text),
        asOf: util.normalized(found.date)
    }];
}

function subjectMatches(needValue, evidence) {
    if (!needValue.subject) {
        return true;
    }
    if (evidence.subject) {
        return contains(evidence.subject, needValue.subject) ||
            contains(needValue.subject, evidence.subject);
    }
    return contains(evidence.raw, needValue.subject);
}

function propertyMatches(needValue, evidence) {
    if (!needValue.property) {
        return true;
    }
    if (evidence.property) {
        return contains(evidence.property, needValue.property) ||
            contains(needValue.property, evidence.property);
    }
    return contains(evidence.raw, needValue.property);
}

function scaleSuffix(value) {
    return lower(util.normalized(value).replace(/^[-+]?\d+(?:[.,]\d+)?/, ''))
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
        // rounded measurement differ a little. A large whole number is usually
        // a population or another measurement, so the same tolerance applies.
        // A small bare whole number, such as a year, must match exactly.
        var suffixA = scaleSuffix(left);
        var suffixB = scaleSuffix(right);
        var high = Math.max(Math.abs(a), Math.abs(b));
        var measured = (suffixA && suffixA === suffixB) ||
            (Math.abs(a) >= 10000 && Math.abs(b) >= 10000);
        return measured && high > 0 && Math.abs(a - b) / high <= 0.10;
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
    var plan = (ctx && ctx.factPlan) || buildPlan(prompt, facts, ctx);
    var evidence = evidenceFromFacts(facts, plan, ctx.previousPlan)
        .concat(evidenceFromExtraction(facts, found, result))
        .concat(evidenceFromResult(result, plan));
    return {
        prompt: util.normalized(prompt),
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
exports.subjectPresent = subjectPresent;
exports.findValue = findValue;
exports.valuesFor = valuesFor;
exports.evidenceFromFacts = evidenceFromFacts;
exports.evidenceFromResult = evidenceFromResult;
exports.evidenceFromExtraction = evidenceFromExtraction;
exports.coverage = coverage;
exports.summarize = summarize;
exports.valuesAgree = valuesAgree;
