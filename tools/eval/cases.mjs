/**
 * Evaluation cases.
 *
 * This is the curation surface. Editing these two lists is the normal way to
 * extend the evaluation; nothing else needs to change.
 *
 * QUESTIONS: single-turn probes. Each is searched once and synthesised with
 * the production fast-path prompt, in both payload shapes.
 *
 * Never ask for a "latest" value (latest release, current version, current
 * price of a moving thing). Those drift and the rubric rots; ask for a stable
 * fact instead and pin the expected value.
 *
 * PAIRS: follow-ups. Turn 1 is searched and answered; turn 2 is searchable only
 * with the turn-1 fact, so it exercises whether synthesis has enough context.
 * `search1` and `search2` are the resolved queries Clairic would produce;
 * `q2` is the raw follow-up that production puts in the "Question:" line.
 */

export { QUESTIONS } from './cases/questions.mjs';
export { MULTI } from './cases/multi.mjs';
export { CONTEXT } from './cases/context.mjs';
export { WEATHER } from './cases/weather.mjs';
export { CONVERT } from './cases/convert.mjs';
export { TIMER } from './cases/timer.mjs';
export { FIND_PHONE } from './cases/find-phone.mjs';
export { AGENDA } from './cases/agenda.mjs';
export { MESSAGES } from './cases/messages.mjs';
export { SMART_HOME } from './cases/smart-home.mjs';
export { PAIRS } from './cases/pairs.mjs';
export { SCOPES } from './cases/scopes.mjs';
export { CALC } from './cases/calc.mjs';
export { NEARBY } from './cases/nearby.mjs';
export { EVENTS } from './cases/events.mjs';
export { DIRECTIONS } from './cases/directions.mjs';
