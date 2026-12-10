/**
 * Deterministic arithmetic, optionally unit-aware, with a conversion clause.
 * The model supplies an expression; this module parses it and evaluates it
 * with a tiny recursive-descent parser. No eval, no network.
 *
 * Units come from convert.js. The calculator never lists them: a number is
 * followed by an optional unit token, resolved by convert.findUnits(), and
 * every value carries the canonical unit key. Arithmetic is defined over
 * dimensions, not unit names:
 *
 *   + / -   same dimension; the right side is converted to the left unit
 *   *       one side must be unitless (scaling)
 *   /       same dimension gives a unitless ratio; a unitless divisor scales
 *
 * A `to` (or `in`, `into`) clause after the expression converts the result:
 * "1.7 mi to m". Conversion is the same arithmetic with an explicit target
 * instead of the user's preferred unit.
 *
 * The grammar is:
 *   statement  := expression [('to' | 'in' | 'into') unit]
 *   expression := term (('+' | '-') term)*
 *   term       := factor (('*' | '/') factor)*
 *   factor     := ('+' | '-') factor | number [unit] | '(' expression ')'
 */

var convert = require('./convert');
var replies = require('../replies');

var MAX_EXPRESSION_CHARS = 200;

function normalizeExpression(expression) {
    // convert.normalize lowercases, normalizes degree/caret notation, and
    // collapses whitespace. Strip thousands separators and accept typographic
    // operators. The expression itself must use + - * / ( ); do not parse
    // English operator words here.
    return convert.normalize(expression)
        .replace(/,/g, '')
        .replace(/\u00D7/g, '*')
        .replace(/\u00F7/g, '/')
        .replace(/^\s+|\s+$/g, '');
}

// Find a unit immediately after a number (leading whitespace allowed). The
// span comes from convert.findUnits(), so aliases, plurals, "fl oz",
// "square metres" and "km/h" are all handled by the existing unit table.
function unitAt(rest) {
    var lead = 0;
    while (lead < rest.length && /\s/.test(rest.charAt(lead))) {
        lead++;
    }
    if (lead >= rest.length || !/[a-z]/.test(rest.charAt(lead))) {
        return null;
    }
    var found = convert.findUnits(rest);
    var best = null;
    for (var i = 0; i < found.length; i++) {
        if (found[i].start !== lead) {
            continue;
        }
        if (!best || found[i].end > best.end) {
            best = found[i];
        }
    }
    return best ? { unit: best.unit, end: best.end } : null;
}

function quantity(value, unit) {
    return { value: value, unit: unit || null };
}

function sameDimension(left, right) {
    var a = convert.UNITS[left];
    var b = convert.UNITS[right];
    return !!(a && b && a.dim === b.dim);
}

function convertTo(value, from, to) {
    if (from === to) {
        return value;
    }
    var result = convert.convertValue(value, from, to);
    if (result === null || typeof result === 'undefined' || isNaN(result)) {
        throw new Error('incompatible units');
    }
    return result;
}

function add(left, right, sign) {
    if (!left.unit && !right.unit) {
        return quantity(left.value + sign * right.value, null);
    }
    if (!left.unit || !right.unit) {
        throw new Error('cannot mix a measurement and a plain number');
    }
    if (!sameDimension(left.unit, right.unit)) {
        throw new Error('incompatible units');
    }
    return quantity(
        left.value + sign * convertTo(right.value, right.unit, left.unit),
        left.unit
    );
}

function multiply(left, right) {
    if (!left.unit && !right.unit) {
        return quantity(left.value * right.value, null);
    }
    if (!left.unit) {
        return quantity(left.value * right.value, right.unit);
    }
    if (!right.unit) {
        return quantity(left.value * right.value, left.unit);
    }
    throw new Error('cannot multiply two measurements');
}

function divide(left, right) {
    if (right.value === 0) {
        throw new Error('division by zero');
    }
    if (!right.unit) {
        return quantity(left.value / right.value, left.unit);
    }
    if (!left.unit) {
        throw new Error('cannot divide by a measurement');
    }
    if (!sameDimension(left.unit, right.unit)) {
        throw new Error('incompatible units');
    }
    return quantity(
        left.value / convertTo(right.value, right.unit, left.unit),
        null
    );
}

function friendly(message) {
    var error = new Error(message);
    error.friendly = true;
    return error;
}

// A `to`, `in` or `into` clause turns the expression into a conversion. The
// keyword is only a keyword here, after a whole expression, so "5 in" is still
// five inches: number() consumes that `in` as a unit.
function conversionTarget(text, index) {
    var keyword = /^(?:to|into|in)\b\s*/.exec(text.slice(index));
    if (!keyword) {
        return null;
    }
    var rest = text.slice(index + keyword[0].length);
    var found = unitAt(rest);
    if (!found) {
        if (!rest.replace(/\s+$/, '')) {
            throw friendly('Convert to what unit?');
        }
        throw friendly('I don\'t know the unit "' + rest.replace(/\s+$/, '') + '".');
    }
    var after = rest.slice(found.end);
    if (/\S/.test(after)) {
        throw new Error('unexpected token');
    }
    return found.unit;
}

// The conversion itself: same dimension, explicit target unit. "c" stays
// ambiguous until the other side's dimension decides.
function convertQuantity(quantity, target) {
    if (!quantity.unit) {
        throw friendly('Add a unit to convert, like 1.7 mi to m.');
    }
    var pair = convert.disambiguateCup(quantity.unit, target);
    if (!sameDimension(pair.from, pair.to)) {
        throw friendly('I can\'t convert ' + convert.label(pair.from) + ' to ' +
            convert.label(pair.to) + '; they measure different things.');
    }
    var value = convert.convertValue(quantity.value, pair.from, pair.to);
    if (value === null || typeof value === 'undefined' || isNaN(value)) {
        throw friendly('I can\'t convert those units.');
    }
    return {
        value: quantity.value,
        unit: pair.from,
        converted: { value: value, unit: pair.to }
    };
}

function parse(expression) {
    var text = normalizeExpression(expression);
    if (!text) {
        throw new Error('empty expression');
    }
    if (text.length > MAX_EXPRESSION_CHARS) {
        throw new Error('expression too long');
    }
    var index = 0;

    function skip() {
        while (index < text.length && /\s/.test(text.charAt(index))) {
            index++;
        }
    }

    function peek() {
        skip();
        return text.charAt(index);
    }

    function number() {
        skip();
        var match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(index));
        if (!match) {
            throw new Error('number expected');
        }
        index += match[0].length;
        var value = Number(match[0]);
        var found = unitAt(text.slice(index));
        if (found) {
            index += found.end;
            return quantity(value, found.unit);
        }
        var after = index;
        while (after < text.length && /\s/.test(text.charAt(after))) {
            after++;
        }
        if (after < text.length && /[a-z]/.test(text.charAt(after))) {
            throw new Error('unknown unit');
        }
        return quantity(value, null);
    }

    function factor() {
        var ch = peek();
        if (ch === '+') {
            index++;
            return factor();
        }
        if (ch === '-') {
            index++;
            var flipped = factor();
            return quantity(-flipped.value, flipped.unit);
        }
        if (ch === '(') {
            index++;
            var value = expr();
            if (peek() !== ')') {
                throw new Error('missing )');
            }
            index++;
            return value;
        }
        return number();
    }

    function term() {
        var value = factor();
        while (true) {
            var ch = peek();
            if (ch === '*') {
                index++;
                value = multiply(value, factor());
            } else if (ch === '/') {
                index++;
                value = divide(value, factor());
            } else {
                break;
            }
        }
        return value;
    }

    function expr() {
        var value = term();
        while (true) {
            var ch = peek();
            if (ch === '+') {
                index++;
                value = add(value, term(), 1);
            } else if (ch === '-') {
                index++;
                value = add(value, term(), -1);
            } else {
                break;
            }
        }
        return value;
    }

    var result = expr();
    skip();
    if (index !== text.length) {
        var target = conversionTarget(text, index);
        if (target === null) {
            throw new Error('unexpected token');
        }
        result = convertQuantity(result, target);
    }
    if (!isFinite(result.value)) {
        throw new Error('result is not finite');
    }
    return result;
}

function format(value) {
    if (typeof value !== 'number' || !isFinite(value)) {
        return String(value);
    }
    var rounded = Math.round(value * 1e6) / 1e6;
    if (rounded !== 0 && (Math.abs(rounded) >= 1e9 || Math.abs(rounded) < 1e-6)) {
        return rounded.toExponential(4);
    }
    return String(rounded);
}

function unitLabel(unit) {
    var found = unit && convert.UNITS[unit];
    return found ? found.label : unit;
}

function baseValue(value, unit) {
    var info = convert.UNITS[unit];
    if (!info) {
        return null;
    }
    if (info.dim === 'temperature') {
        return convert.convertValue(value, unit, 'c');
    }
    return value * info.factor;
}

// The preferred unit is a display choice, not a unit table: the dimension
// comes from convert.UNITS and the magnitude decides between the small and
// large unit for that dimension.
function preferredUnit(unit, value, preference) {
    var info = convert.UNITS[unit];
    if (!info || (preference !== 'metric' && preference !== 'imperial')) {
        return null;
    }
    var dim = info.dim;
    var base = baseValue(value, unit);
    if (base === null || isNaN(base)) {
        return null;
    }
    if (dim === 'temperature') {
        return preference === 'metric' ? 'c' : 'f';
    }
    if (dim === 'length') {
        if (preference === 'metric') {
            return Math.abs(base) >= 1000 ? 'km' : 'm';
        }
        return Math.abs(base) >= 1609.344 ? 'mi' : 'ft';
    }
    if (dim === 'mass') {
        if (preference === 'metric') {
            return Math.abs(base) >= 1 ? 'kg' : 'g';
        }
        return Math.abs(base) >= 0.45359237 ? 'lb' : 'oz';
    }
    if (dim === 'volume') {
        if (preference === 'metric') {
            return Math.abs(base) >= 1 ? 'l' : 'ml';
        }
        return Math.abs(base) >= 3.785411784 ? 'gal' : 'floz';
    }
    if (dim === 'speed') {
        return preference === 'metric' ? 'kmh' : 'mph';
    }
    if (dim === 'area') {
        if (preference === 'metric') {
            return Math.abs(base) >= 1 ? 'm2' : 'cm2';
        }
        return Math.abs(base) >= 0.09290304 ? 'ft2' : 'in2';
    }
    if (dim === 'time') {
        if (Math.abs(base) >= 3600) {
            return 'h';
        }
        if (Math.abs(base) >= 60) {
            return 'min';
        }
        return 's';
    }
    return null;
}

function inPreferredUnits(result, preference) {
    if (!result.unit) {
        return result;
    }
    var target = preferredUnit(result.unit, result.value, preference);
    if (!target || target === result.unit) {
        return result;
    }
    var converted = convert.convertValue(result.value, result.unit, target);
    if (converted === null || typeof converted === 'undefined' || isNaN(converted)) {
        return result;
    }
    return quantity(converted, target);
}

function describe(result) {
    if (!result.unit) {
        return format(result.value);
    }
    return format(result.value) + ' ' + unitLabel(result.unit);
}

module.exports = {
    name: 'calculate',
    description: 'Evaluate a basic arithmetic expression, or convert a measurement to another unit. Use for sums, differences, products, quotients, ratios, and unit conversions. Not for timezones.',
    criteria: 'Calculate a sum, difference, product, quotient, ratio, or percentage from numbers, including numbers already in the conversation, or convert a measurement from one unit to another, such as Celsius and Fahrenheit, miles and kilometers, pounds and kilograms, cups and liters, or miles per hour and kilometers per hour. Use this for "what is the difference?", "how many times larger?", "what do they add up to?", "how many meters is 1.7 miles", or "how many ounces in a pound". Not for timezones or looking up a fact.',
    // Math is chat-owned: the chat model does the language-to-symbol step and
    // calls this tool. The router does not offer it.
    noRouter: true,
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    fields: {
        expression: {
            type: 'text',
            acceptGrounded: true,
            question: 'What should I calculate?',
            questions: [
                'What should I calculate?',
                'What should I work out?',
                'Give me the numbers.'
            ],
            instructions: 'The arithmetic expression to evaluate. Include the unit after each number, for example 12742 km / 4217 mi or 443.2 m - 330 m. Compatible units are converted automatically; + and - need the same dimension, and dividing two compatible measurements gives a ratio. For a unit conversion, write the amount and its unit, then "to", then the target unit, for example 1.7 mi to m or 72 F to C. Write every number as digits, even when the user says it as words ("one point seven" becomes 1.7). Use + - * / ( ) and no equals sign.'
        }
    },
    required: ['expression'],
    requiresKeys: [],
    thought: function() {
        return replies.progress('Calculating');
    },
    run: function(args, ctx, callback) {
        var expression = String(args.expression || '').replace(/^\s+|\s+$/g, '');
        if (!expression) {
            callback({ ok: false, error: 'What should I calculate?' });
            return;
        }
        var result;
        try {
            result = parse(expression);
        } catch (e) {
            callback({
                ok: false,
                error: e.friendly ? e.message :
                    'I could not calculate that: ' + (e.message || 'bad expression') + '.'
            });
            return;
        }
        // An explicit target wins over the user's preferred units.
        var converted = result.converted;
        var preferred = converted ? null : inPreferredUnits(result, ctx && ctx.units);
        var formatted;
        var text;
        if (converted) {
            formatted = convert.joinUnit(converted.value, converted.unit);
            text = convert.joinUnit(result.value, result.unit) + ' = ' + formatted;
        } else {
            formatted = describe(preferred);
            text = expression + ' = ' + formatted;
        }
        callback({
            ok: true,
            text: text,
            data: {
                expression: expression,
                result: converted ? converted.value : preferred.value,
                unit: converted ? converted.unit : preferred.unit,
                formatted: formatted,
                fromUnit: converted ? result.unit : null,
                fromValue: converted ? result.value : null,
                conversion: !!converted
            }
        });
    },
    evaluate: function(expression) {
        return parse(expression).value;
    },
    evaluateQuantity: parse,
    formatValue: format,
    normalizeExpression: normalizeExpression,
    unitAt: unitAt
};