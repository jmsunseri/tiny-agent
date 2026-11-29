/**
 * Model registry.
 *
 * Every model-specific quirk lives in this one table: which reasoning controls
 * the model accepts, what each effort level maps to, and how many completion
 * tokens that leaves for the answer. Nothing else in the app switches on model
 * ids, so adding a model is one defineModel() entry and a test.
 *
 * defineModel() is the factory. It validates the descriptor, freezes it, and
 * compiles the effort maps into plain functions, so a new model can introduce
 * a quirk (an alias, a missing level, a switch that cannot be turned off)
 * without touching the code paths used by the others.
 *
 * Effort levels are the app's three: none, low, high. A model that only knows
 * a subset maps the rest, so the caller never has to care.
 */

var DEFAULT_EFFORT = 'low';
var LEVELS = ['none', 'low', 'high'];

var PAID_DEFAULT = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
var FREE_DEFAULT = '@cf/google/gemma-4-26b-a4b-it';

function has(map, key) {
    return Object.prototype.hasOwnProperty.call(map, key);
}

function levelFrom(map, effort) {
    return has(map, effort) ? map[effort] : map[DEFAULT_EFFORT];
}

function requireDefaultLevel(map, what) {
    if (!map || !has(map, DEFAULT_EFFORT)) {
        throw new Error(what + ' must map the default effort "' + DEFAULT_EFFORT + '"');
    }
}

/**
 * Strategy for models with no reasoning controls at all.
 */
function noReasoning() {
    return function() {
        return {};
    };
}

/**
 * Strategy for models whose only reasoning control is the hidden-thinking
 * switch: chat_template_kwargs.enable_thinking.
 */
function thinking(map) {
    requireDefaultLevel(map, 'thinking()');
    return function(effort) {
        return { chat_template_kwargs: { enable_thinking: levelFrom(map, effort) } };
    };
}

/**
 * Strategy for models that take reasoning_effort. Values are copied verbatim,
 * so a model can re-map levels it does not support (GLM maps "none" up to
 * "low" because reasoning cannot be disabled and "none" is an alias for max).
 */
function effortParam(map) {
    requireDefaultLevel(map, 'effortParam()');
    return function(effort) {
        return { reasoning_effort: levelFrom(map, effort) };
    };
}

function defineModel(spec) {
    if (!spec || !spec.id || !spec.label) {
        throw new Error('defineModel needs an id and a label');
    }
    if (typeof spec.reasoning !== 'function') {
        throw new Error(spec.id + ' needs a reasoning strategy');
    }
    if (typeof spec.budget !== 'number' && typeof spec.budget !== 'object') {
        throw new Error(spec.id + ' needs a completion budget');
    }
    var budget = spec.budget;
    return Object.freeze({
        id: spec.id,
        label: spec.label,
        paid: !!spec.paid,
        reasoning: spec.reasoning,
        // Reasoning tokens come out of the same ceiling as the answer, so
        // models that think at high effort need a higher cap to avoid
        // finish_reason "length" with an empty reply.
        maxCompletionTokens: function(effort) {
            if (typeof budget === 'number') {
                return budget;
            }
            return levelFrom(budget || {}, effort);
        }
    });
}

var MODELS = [
    defineModel({
        id: PAID_DEFAULT,
        label: 'DeepSeek V4.1 Flash',
        paid: true,
        // reasoning_effort: max | high | low | none (default high).
        reasoning: effortParam({ none: 'none', low: 'low', high: 'high' }),
        budget: { none: 700, low: 700, high: 2048 }
    }),
    defineModel({
        id: '@cf/thinkingmachines/inkling-2-small',
        label: 'Inkling 2 Small',
        paid: true,
        // reasoning_effort: max | high | medium | low | minimal | none.
        reasoning: effortParam({ none: 'none', low: 'low', high: 'high' }),
        budget: { none: 700, low: 700, high: 2048 }
    }),
    defineModel({
        id: '@cf/zai-org/glm-5.3',
        label: 'GLM-5.3',
        paid: true,
        // Reasoning cannot be disabled, "none" is an alias for "max", and the
        // only supported levels are max | high | low. So "none" must clamp up
        // to "low", never down to an unsupported value.
        reasoning: effortParam({ none: 'low', low: 'low', high: 'high' }),
        budget: { low: 2048, high: 3072 }
    }),
    defineModel({
        id: FREE_DEFAULT,
        label: 'Gemma 4 26B',
        paid: false,
        // No reasoning_effort field at all; only the thinking switch, and it
        // defaults to true. Leaving it unset is what made "None" a no-op.
        reasoning: thinking({ none: false, low: false, high: true }),
        budget: { none: 700, low: 700, high: 2048 }
    }),
    defineModel({
        id: '@cf/ibm-granite/granite-4.0-h-micro',
        label: 'Granite 4.0 H Micro',
        paid: false,
        // No reasoning mode and no thinking switch.
        reasoning: noReasoning(),
        budget: 700
    }),
    defineModel({
        id: '@cf/zai-org/glm-4.7-flash',
        label: 'GLM-4.7 Flash',
        paid: false,
        // Thinking is on by default and there is no reasoning_effort field,
        // so the switch is the only control. Left on it burns the budget.
        reasoning: thinking({ none: false, low: false, high: true }),
        budget: { none: 700, low: 700, high: 2048 }
    })
];

function find(id) {
    for (var i = 0; i < MODELS.length; i++) {
        if (MODELS[i].id === id) {
            return MODELS[i];
        }
    }
    return null;
}

function defaultFor(paid) {
    return find(paid ? PAID_DEFAULT : FREE_DEFAULT);
}

function resolveForPlan(id, paid) {
    var chosen = find(id);
    if (!chosen) {
        return defaultFor(paid);
    }
    // A paid account may still pick the free model; only the reverse is
    // blocked, because a free account cannot call a paid model.
    if (chosen.paid && !paid) {
        return defaultFor(false);
    }
    return chosen;
}

function normalizeEffort(value) {
    for (var i = 0; i < LEVELS.length; i++) {
        if (LEVELS[i] === value) {
            return value;
        }
    }
    return DEFAULT_EFFORT;
}

exports.LEVELS = LEVELS;
exports.DEFAULT_EFFORT = DEFAULT_EFFORT;
exports.MODELS = MODELS;
exports.PAID_DEFAULT = PAID_DEFAULT;
exports.FREE_DEFAULT = FREE_DEFAULT;
exports.defineModel = defineModel;
exports.thinking = thinking;
exports.effortParam = effortParam;
exports.find = find;
exports.defaultFor = defaultFor;
exports.resolveForPlan = resolveForPlan;
exports.normalizeEffort = normalizeEffort;
