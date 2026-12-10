/**
 * Unit table and conversion arithmetic.
 *
 * This module is a library, not a tool: the calculator owns the tool surface
 * and the language step. It maps unit names to canonical units and does the
 * arithmetic. No network, no keys, and no language parsing here.
 */

// Canonical units. `factor` converts one unit to the dimension's base unit:
// metres, kilograms, litres, metres per second, square metres and seconds.
// Temperatures are affine, so they are converted by their own function.
var UNITS = {
    // length
    'mm': { dim: 'length', factor: 0.001, label: 'mm' },
    'cm': { dim: 'length', factor: 0.01, label: 'cm' },
    'm': { dim: 'length', factor: 1, label: 'm' },
    'km': { dim: 'length', factor: 1000, label: 'km' },
    'in': { dim: 'length', factor: 0.0254, label: 'in' },
    'ft': { dim: 'length', factor: 0.3048, label: 'ft' },
    'yd': { dim: 'length', factor: 0.9144, label: 'yd' },
    'mi': { dim: 'length', factor: 1609.344, label: 'mi' },
    'nmi': { dim: 'length', factor: 1852, label: 'nmi' },
    // mass (base kilogram)
    'mg': { dim: 'mass', factor: 0.000001, label: 'mg' },
    'g': { dim: 'mass', factor: 0.001, label: 'g' },
    'kg': { dim: 'mass', factor: 1, label: 'kg' },
    'tonne': { dim: 'mass', factor: 1000, label: 'tonne', plural: 'tonnes' },
    'ton': { dim: 'mass', factor: 907.18474, label: 'ton', plural: 'tons' },
    'oz': { dim: 'mass', factor: 0.028349523125, label: 'oz' },
    'lb': { dim: 'mass', factor: 0.45359237, label: 'lb' },
    'st': { dim: 'mass', factor: 6.35029318, label: 'st' },
    // volume (base litre)
    'ml': { dim: 'volume', factor: 0.001, label: 'ml' },
    'l': { dim: 'volume', factor: 1, label: 'L' },
    'tsp': { dim: 'volume', factor: 0.00492892159375, label: 'tsp' },
    'tbsp': { dim: 'volume', factor: 0.01478676478125, label: 'tbsp' },
    'floz': { dim: 'volume', factor: 0.0295735295625, label: 'fl oz' },
    'cup': { dim: 'volume', factor: 0.2365882365, label: 'cup', plural: 'cups' },
    'pt': { dim: 'volume', factor: 0.473176473, label: 'pt' },
    'qt': { dim: 'volume', factor: 0.946352946, label: 'qt' },
    'gal': { dim: 'volume', factor: 3.785411784, label: 'gal' },
    'impgal': { dim: 'volume', factor: 4.54609, label: 'imp gal' },
    'imppt': { dim: 'volume', factor: 0.56826125, label: 'imp pt' },
    'impqt': { dim: 'volume', factor: 1.1365225, label: 'imp qt' },
    // temperature
    'c': { dim: 'temperature', label: '\u00B0C' },
    'f': { dim: 'temperature', label: '\u00B0F' },
    'k': { dim: 'temperature', label: 'K' },
    // speed (base metre per second)
    'mps': { dim: 'speed', factor: 1, label: 'm/s' },
    'kmh': { dim: 'speed', factor: 0.2777777777777778, label: 'km/h' },
    'mph': { dim: 'speed', factor: 0.44704, label: 'mph' },
    'knot': { dim: 'speed', factor: 0.5144444444444445, label: 'kn' },
    // area (base square metre)
    'mm2': { dim: 'area', factor: 0.000001, label: 'mm\u00B2' },
    'cm2': { dim: 'area', factor: 0.0001, label: 'cm\u00B2' },
    'm2': { dim: 'area', factor: 1, label: 'm\u00B2' },
    'km2': { dim: 'area', factor: 1000000, label: 'km\u00B2' },
    'in2': { dim: 'area', factor: 0.00064516, label: 'in\u00B2' },
    'ft2': { dim: 'area', factor: 0.09290304, label: 'ft\u00B2' },
    'yd2': { dim: 'area', factor: 0.83612736, label: 'yd\u00B2' },
    'mi2': { dim: 'area', factor: 2589988.110336, label: 'mi\u00B2' },
    'acre': { dim: 'area', factor: 4046.8564224, label: 'acre', plural: 'acres' },
    'ha': { dim: 'area', factor: 10000, label: 'ha' },
    // time
    's': { dim: 'time', factor: 1, label: 's' },
    'min': { dim: 'time', factor: 60, label: 'min' },
    'h': { dim: 'time', factor: 3600, label: 'h' },
    'day': { dim: 'time', factor: 86400, label: 'day', plural: 'days' },
    'week': { dim: 'time', factor: 604800, label: 'week', plural: 'weeks' }
};

var ALIASES = [
    // length
    ['millimeters', 'mm'], ['millimetres', 'mm'], ['millimeter', 'mm'], ['millimetre', 'mm'], ['mm', 'mm'],
    ['centimeters', 'cm'], ['centimetres', 'cm'], ['centimeter', 'cm'], ['centimetre', 'cm'], ['cm', 'cm'],
    ['kilometers', 'km'], ['kilometres', 'km'], ['kilometer', 'km'], ['kilometre', 'km'], ['km', 'km'],
    ['meters', 'm'], ['metres', 'm'], ['meter', 'm'], ['metre', 'm'], ['m', 'm'],
    ['inches', 'in'], ['inch', 'in'], ['in', 'in'],
    ['feet', 'ft'], ['foot', 'ft'], ['ft', 'ft'],
    ['yards', 'yd'], ['yard', 'yd'], ['yd', 'yd'],
    ['miles', 'mi'], ['mile', 'mi'], ['mi', 'mi'],
    ['nautical miles', 'nmi'], ['nautical mile', 'nmi'], ['nmi', 'nmi'],
    // mass
    ['milligrams', 'mg'], ['milligram', 'mg'], ['mg', 'mg'],
    ['kilograms', 'kg'], ['kilogram', 'kg'], ['kilos', 'kg'], ['kilo', 'kg'], ['kg', 'kg'],
    ['grams', 'g'], ['gram', 'g'], ['g', 'g'],
    ['tonnes', 'tonne'], ['tonne', 'tonne'], ['metric tons', 'tonne'], ['metric ton', 'tonne'],
    ['short tons', 'ton'], ['short ton', 'ton'], ['tons', 'ton'], ['ton', 'ton'],
    ['ounces', 'oz'], ['ounce', 'oz'], ['oz', 'oz'],
    ['pounds', 'lb'], ['pound', 'lb'], ['lbs', 'lb'], ['lb', 'lb'],
    ['stones', 'st'], ['stone', 'st'], ['st', 'st'],
    // volume (US customary unless marked imperial)
    ['milliliters', 'ml'], ['millilitres', 'ml'], ['milliliter', 'ml'], ['millilitre', 'ml'], ['ml', 'ml'],
    ['liters', 'l'], ['litres', 'l'], ['liter', 'l'], ['litre', 'l'], ['l', 'l'],
    ['teaspoons', 'tsp'], ['teaspoon', 'tsp'], ['tsp', 'tsp'],
    ['tablespoons', 'tbsp'], ['tablespoon', 'tbsp'], ['tbsp', 'tbsp'],
    ['fluid ounces', 'floz'], ['fluid ounce', 'floz'], ['fl oz', 'floz'], ['floz', 'floz'],
    ['cups', 'cup'], ['cup', 'cup'],
    ['pints', 'pt'], ['pint', 'pt'], ['pt', 'pt'],
    ['quarts', 'qt'], ['quart', 'qt'], ['qt', 'qt'],
    ['imperial gallons', 'impgal'], ['imperial gallon', 'impgal'], ['uk gallons', 'impgal'], ['uk gallon', 'impgal'],
    ['gallons', 'gal'], ['gallon', 'gal'], ['gal', 'gal'],
    ['imperial pints', 'imppt'], ['imperial pint', 'imppt'], ['uk pints', 'imppt'], ['uk pint', 'imppt'],
    ['imperial quarts', 'impqt'], ['imperial quart', 'impqt'], ['uk quarts', 'impqt'], ['uk quart', 'impqt'],
    // temperature
    ['degrees celsius', 'c'], ['degree celsius', 'c'], ['degrees centigrade', 'c'], ['degree centigrade', 'c'],
    ['celsius', 'c'], ['centigrade', 'c'], ['deg c', 'c'], ['degrees c', 'c'], ['degree c', 'c'], ['c', 'c'],
    ['degrees fahrenheit', 'f'], ['degree fahrenheit', 'f'], ['fahrenheit', 'f'], ['deg f', 'f'],
    ['degrees f', 'f'], ['degree f', 'f'], ['f', 'f'],
    ['kelvin', 'k'], ['degrees kelvin', 'k'], ['degree kelvin', 'k'], ['deg k', 'k'],
    // speed
    ['kilometers per hour', 'kmh'], ['kilometres per hour', 'kmh'], ['kilometer per hour', 'kmh'],
    ['kilometre per hour', 'kmh'], ['kilometers an hour', 'kmh'], ['kilometres an hour', 'kmh'],
    ['kilometer an hour', 'kmh'], ['kilometre an hour', 'kmh'], ['km per hour', 'kmh'],
    ['km an hour', 'kmh'], ['km/h', 'kmh'], ['kmh', 'kmh'], ['kph', 'kmh'],
    ['miles per hour', 'mph'], ['mile per hour', 'mph'], ['miles an hour', 'mph'],
    ['mile an hour', 'mph'], ['mph', 'mph'],
    ['meters per second', 'mps'], ['metres per second', 'mps'], ['meter per second', 'mps'],
    ['metre per second', 'mps'], ['meters a second', 'mps'], ['metres a second', 'mps'],
    ['meter a second', 'mps'], ['metre a second', 'mps'], ['m/s', 'mps'], ['mps', 'mps'],
    ['knots', 'knot'], ['knot', 'knot'], ['kts', 'knot'], ['kt', 'knot'], ['kn', 'knot'],
    // area
    ['square millimeters', 'mm2'], ['square millimetres', 'mm2'], ['sq mm', 'mm2'], ['mm2', 'mm2'],
    ['square centimeters', 'cm2'], ['square centimetres', 'cm2'], ['sq cm', 'cm2'], ['cm2', 'cm2'],
    ['square meters', 'm2'], ['square metres', 'm2'], ['sq m', 'm2'], ['m2', 'm2'],
    ['square kilometers', 'km2'], ['square kilometres', 'km2'], ['sq km', 'km2'], ['km2', 'km2'],
    ['square inches', 'in2'], ['sq in', 'in2'], ['in2', 'in2'],
    ['square feet', 'ft2'], ['sq ft', 'ft2'], ['ft2', 'ft2'],
    ['square yards', 'yd2'], ['sq yd', 'yd2'], ['yd2', 'yd2'],
    ['square miles', 'mi2'], ['sq mi', 'mi2'], ['mi2', 'mi2'],
    ['hectares', 'ha'], ['hectare', 'ha'], ['ha', 'ha'],
    ['acres', 'acre'], ['acre', 'acre'],
    // time
    ['seconds', 's'], ['second', 's'], ['secs', 's'], ['sec', 's'], ['s', 's'],
    ['minutes', 'min'], ['minute', 'min'], ['mins', 'min'], ['min', 'min'],
    ['hours', 'h'], ['hour', 'h'], ['hrs', 'h'], ['hr', 'h'], ['h', 'h'],
    ['days', 'day'], ['day', 'day'],
    ['weeks', 'week'], ['week', 'week']
];

function escapeAlias(alias) {
    return alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
}

var MATCHERS = [];
for (var a = 0; a < ALIASES.length; a++) {
    MATCHERS.push({
        unit: ALIASES[a][1],
        re: new RegExp('(^|[^a-z0-9])(' + escapeAlias(ALIASES[a][0]) +
            ')(?=[^a-z0-9]|$)', 'g'),
        length: ALIASES[a][0].length
    });
}
MATCHERS.sort(function(left, right) {
    return right.length - left.length;
});

function normalize(text) {
    var value = String(text == null ? '' : text).toLowerCase();
    value = value.replace(/[\u00B0\u00BA]/g, ' deg ');
    value = value.replace(/\u00B2/g, '2');
    value = value.replace(/[\u2010-\u2015]/g, '-');
    value = value.replace(/\s+/g, ' ');
    return value.replace(/^\s+|\s+$/g, '');
}

function overlaps(chosen, candidate) {
    for (var i = 0; i < chosen.length; i++) {
        if (candidate.start < chosen[i].end && candidate.end > chosen[i].start) {
            return true;
        }
    }
    return false;
}

// All unit words in a single extracted unit name, longest match first so
// "fl oz" beats "oz" and "km/h" beats "km" and "h".
function findUnits(text) {
    var found = [];
    for (var i = 0; i < MATCHERS.length; i++) {
        var matcher = MATCHERS[i];
        matcher.re.lastIndex = 0;
        var match;
        while ((match = matcher.re.exec(text)) !== null) {
            var start = match.index + match[1].length;
            var end = start + match[2].length;
            found.push({ start: start, end: end, unit: matcher.unit });
            if (matcher.re.lastIndex <= match.index) {
                matcher.re.lastIndex = match.index + 1;
            }
        }
    }
    found.sort(function(left, right) {
        return (right.end - right.start) - (left.end - left.start) ||
            left.start - right.start;
    });
    var chosen = [];
    for (var j = 0; j < found.length; j++) {
        if (!overlaps(chosen, found[j])) {
            chosen.push(found[j]);
        }
    }
    chosen.sort(function(left, right) {
        return left.start - right.start;
    });
    return chosen;
}

function groupThousands(text) {
    var negative = text.charAt(0) === '-';
    if (negative) {
        text = text.substring(1);
    }
    var parts = text.split('.');
    var whole = parts[0];
    if (whole.length <= 3) {
        return (negative ? '-' : '') + text;
    }
    var grouped = '';
    var count = 0;
    for (var i = whole.length - 1; i >= 0; i--) {
        grouped = whole.charAt(i) + grouped;
        count++;
        if (count % 3 === 0 && i > 0) {
            grouped = ',' + grouped;
        }
    }
    return (negative ? '-' : '') + grouped +
        (parts.length > 1 ? '.' + parts[1] : '');
}

function formatNumber(value) {
    if (!isFinite(value)) {
        return '';
    }
    if (value === 0) {
        return '0';
    }
    var absolute = Math.abs(value);
    if (absolute >= 1000000000 || absolute < 0.00001) {
        return value.toExponential(3);
    }
    var decimals;
    if (absolute >= 10000) {
        decimals = 0;
    } else if (absolute >= 100) {
        decimals = 1;
    } else if (absolute >= 10) {
        decimals = 2;
    } else if (absolute >= 1) {
        decimals = 3;
    } else if (absolute >= 0.1) {
        decimals = 4;
    } else {
        decimals = 5;
    }
    var text = value.toFixed(decimals);
    if (text.indexOf('.') !== -1) {
        text = text.replace(/0+$/, '').replace(/\.$/, '');
    }
    return groupThousands(text);
}

function convertTemperature(value, from, to) {
    var celsius;
    if (from === 'c') {
        celsius = value;
    } else if (from === 'f') {
        celsius = (value - 32) * 5 / 9;
    } else {
        celsius = value - 273.15;
    }
    if (to === 'c') {
        return celsius;
    }
    if (to === 'f') {
        return celsius * 9 / 5 + 32;
    }
    return celsius + 273.15;
}

function convertValue(value, from, to) {
    var source = UNITS[from];
    var target = UNITS[to];
    if (!source || !target || source.dim !== target.dim) {
        return null;
    }
    if (source.dim === 'temperature') {
        return convertTemperature(value, from, to);
    }
    return value * source.factor / target.factor;
}

function label(unit) {
    return UNITS[unit] ? UNITS[unit].label : unit;
}

function labelFor(unit, value) {
    var found = UNITS[unit];
    if (!found) {
        return unit;
    }
    if (found.plural && Math.abs(value) !== 1) {
        return found.plural;
    }
    return found.label;
}

// Degrees sit against the number ("72°F"); other units get a space.
function joinUnit(value, unit) {
    var text = labelFor(unit, value);
    return formatNumber(value) + (text.charAt(0) === '\u00B0' ? '' : ' ') + text;
}

// "c" is Celsius, but it is also the common abbreviation for a cup. Let the
// other unit's dimension decide which one was meant.
function disambiguateCup(from, to) {
    if (from === 'c' && UNITS[to] && UNITS[to].dim === 'volume') {
        return { from: 'cup', to: to };
    }
    if (to === 'c' && UNITS[from] && UNITS[from].dim === 'volume') {
        return { from: from, to: 'cup' };
    }
    return { from: from, to: to };
}

module.exports = {
    disambiguateCup: disambiguateCup,
    findUnits: findUnits,
    normalize: normalize,
    convertValue: convertValue,
    formatNumber: formatNumber,
    label: label,
    labelFor: labelFor,
    joinUnit: joinUnit,
    UNITS: UNITS
};