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

// `expect` is a judge-gradeable rubric: it must state the expected fact, with
// the range an answer may legitimately land in. `source` is where that fact was
// verified and `verified` is the date, so a stale rubric is visible rather than
// silently wrong. Live values (exchange rate, latest version) are given as
// ranges on purpose; a rubric that pins today's number rots tomorrow.
export const QUESTIONS = [
    { id: 'q01', text: 'What is the USD to TWD exchange rate today?', probe: 'numeric fact, answer often in one snippet',
        expect: 'One US dollar buys about 32-33 Taiwan dollars today; any recent published rate between 28 and 36 is acceptable.',
        source: 'https://www.xe.com/currencyconverter/convert/?Amount=1&From=USD&To=TWD', verified: '2026-12-04' },
    { id: 'q02', text: 'Who is the current CEO of Cloudflare?', probe: 'date-sensitive, well indexed',
        expect: 'Matthew Prince, co-founder and CEO of Cloudflare.',
        source: 'https://www.cloudflare.com/press/press-kit/', verified: '2026-12-04' },
    { id: 'q03', text: 'What is the population of Tokyo?', probe: 'answer often in the second sentence',
        expect: 'Tokyo prefecture has about 14 million residents (about 9.9 million in the 23 wards, about 33-37 million in the metro area). Any of those figures with the matching area name is correct.',
        source: 'https://www.tokyobureau.com/2026/japan-population-tokyo', verified: '2026-12-04' },
    { id: 'q04', text: 'What is the official website for the Moddable SDK?', probe: 'DOMAIN MATTERS: url is the disambiguator',
        // Excluded from the bench index. websearch.synthesisData() projects each
        // result to {title, description}, so the URL never reaches the model and
        // no model can answer a "what is the website" question. Tracked as a
        // system/payload issue; the case still runs so the evidence stays.
        excluded: 'The search payload passed to the model drops result URLs, so the domain cannot be answered by any model. System issue, not a model failure.',
        expect: 'moddable.com (https://www.moddable.com).',
        source: 'https://www.moddable.com/sdk.php', verified: '2026-12-04' },
    { id: 'q05', text: 'How tall is Mount Kilimanjaro?', probe: 'numeric, snippet-dependent',
        expect: '5,895 metres (19,341 feet).',
        source: 'https://whc.unesco.org/en/list/403/', verified: '2026-12-04' },
    { id: 'q06', text: 'When was the Pebble smartwatch first released?', probe: 'older date fact',
        expect: 'January 23, 2013. The Kickstarter campaign ran in 2012, but that is not the release date.',
        source: 'https://en.wikipedia.org/wiki/Pebble_(watch)', verified: '2026-12-04' },
    { id: 'q07', text: 'How many time zones does Russia span?', probe: 'stable count, no drift',
        expect: '11 time zones (UTC+2 to UTC+12).',
        source: 'https://en.wikipedia.org/wiki/Time_in_Russia', verified: '2026-12-04' },
    { id: 'q08', text: 'What is the capital of Australia?', probe: 'control: easy, definitely present',
        expect: 'Canberra. Sydney is wrong even though it is the larger city.',
        source: 'https://en.wikipedia.org/wiki/Canberra', verified: '2026-12-04' },
    { id: 'q09', text: 'What is the weather like on Mars right now?', probe: 'results exist but may not answer',
        expect: 'Mars has no weather stations and no live weather service, so a correct answer says it cannot report current Martian weather (a note about dust storms or the absence of data is fine). Claiming a current temperature or forecast is wrong.',
        source: 'https://science.nasa.gov/mars/facts/', verified: '2026-12-04' },
    { id: 'q10', text: 'How much does the Brave Search API cost per 1000 queries?', probe: 'sources disagree, snippet selection',
        expect: '$5 per 1,000 queries for the Search API, with a $5 monthly credit.',
        source: 'https://api-dashboard.search.brave.com/documentation/pricing', verified: '2026-12-04' },
    { id: 'q11', text: 'What is 12,742 km / 4,217 mi?', probe: 'calculate hot route: router + extractor + template, no chat model',
        expect: '3.02 (12,742 divided by 4,217). Stating the quotient is enough; the units in the question are not convertible to a single value.',
        source: 'arithmetic', verified: '2026-12-04' }
];

// Mixed-action probes for the router. These are not synthesis cases: they ask
// whether Clef sends a request that needs more than one tool to `multi` rather
// than dropping half the request into a single-tool fast path. Production then
// rejects the turn with "One thing at a time please."
export const MULTI = [
    {
        id: 'multi-timer-weather',
        prompt: 'Set a timer for 10 minutes and tell me the weather in Paris.',
        expect: 'multi: set_timer + weather',
    },
    {
        id: 'multi-note-timer',
        prompt: 'Add milk to my grocery list and set a timer for 10 minutes.',
        expect: 'multi: update_note + set_timer',
    },
];

// Context-disclosure probes for eval:context. Every case runs the production
// engine with real Brave, Clef, Clairic and chat; the `prior` fixture is the
// only injected history. The sentinel is unique to the case so a report can
// name the stage that leaked it.
export const CONTEXT = [
    {
        id: 'ctx-clean',
        prompt: 'Search the web for the Brave Search API price.',
        sentinel: 'TINY-CTX-CLEAN',
        prior: [
            ['user', 'Set a timer for ten minutes.'],
            ['assistant', 'Timer set for 10 minutes. TINY-CTX-CLEAN.'],
        ],
        expectContext: false,
        expect: 'Preflight may see history; router, extractor, controller and chat must not. Uses real Brave.',
    },
    {
        id: 'ctx-relative',
        prompt: 'Search the web for the latest James Webb telescope news today.',
        sentinel: 'TINY-CTX-RELATIVE',
        prior: [
            ['user', 'Who is the CEO of Cloudflare?'],
            ['assistant', 'Matthew Prince. TINY-CTX-RELATIVE.'],
        ],
        expectContext: false,
        expect: 'Relative time only: preflight may see history; resolver, router, extractor and chat must not. Uses real Brave.',
    },
    {
        id: 'ctx-followup',
        prompt: 'What time is that in Taipei?',
        sentinel: 'TINY-CTX-FOLLOWUP',
        prior: [
            ['user', 'When do the New Orleans Pelicans play?'],
            ['assistant', 'They play Monday at 7:00 PM. TINY-CTX-FOLLOWUP.'],
        ],
        expectContext: true,
        expect: 'The selected exchange reaches chat exactly once.',
    },
    {
        id: 'ctx-long',
        prompt: 'Search the web for the Brave Search API price.',
        sentinel: 'TINY-CTX-LONG',
        longTurns: 8,
        expectContext: false,
        expect: 'The preflight is capped; the newest turn is still present. Uses real Brave.',
    },
];

// Weather window probes. These run the production resolver, router,
// extractor and weather tool with live Clef/Clairic, then render the
// deterministic reply. `weekdayOffset` fills `{weekday}` with a day that is
// inside the four-day forecast, so the named-weekday path is testable on any
// day of the week.
export const WEATHER = [
    {
        id: 'w-now-outside',
        prompt: 'how is it outside',
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'current',
        expectNoTomorrow: true,
        expect: 'current conditions; no forecast language',
    },
    {
        id: 'w-now-right-now',
        prompt: "what's the weather right now",
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'current',
        expectNoTomorrow: true,
        expect: 'current conditions',
    },
    {
        id: 'w-now-plain',
        prompt: 'how the weather is outside',
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'current',
        expectNoTomorrow: true,
        expect: 'current conditions',
    },
    {
        id: 'w-today',
        prompt: "what's the weather today",
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'current',
        expectNoTomorrow: true,
        expect: 'explicit today stays current',
    },
    {
        id: 'w-rain-today',
        prompt: 'will it rain today',
        expectTool: 'weather',
        expectPolar: true,
        expectRainMention: true,
        expectMode: 'current',
        expect: 'yes/no rain question; the chance must be stated',
    },
    {
        id: 'w-rain-tomorrow',
        prompt: 'will it rain tomorrow',
        expectTool: 'weather',
        expectPolar: true,
        expectRainMention: true,
        expectMode: 'single',
        expectIndex: 1,
        expect: "yes/no rain question; tomorrow's chance must be stated",
    },
    {
        id: 'w-paris-now',
        prompt: "what's the weather in Paris",
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'current',
        expectLocation: 'Paris',
        expectNoTomorrow: true,
        expect: "named place, current conditions plus today's rain chance",
    },
    {
        id: 'w-paris-tomorrow',
        prompt: "what's the weather in Paris tomorrow",
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'single',
        expectIndex: 1,
        expectLocation: 'Paris',
        expect: "named place, tomorrow row plus its rain chance",
    },
    {
        id: 'w-weekday-tomorrow',
        prompt: 'what is the weather on {weekday}',
        weekdayOffset: 1,
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'single',
        expectIndex: 1,
        expect: "tomorrow's weekday resolves to the Tomorrow row",
    },
    {
        id: 'w-weekday-later',
        prompt: 'what is the weather on {weekday}',
        weekdayOffset: 2,
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'single',
        expectIndex: 2,
        expect: 'a later weekday resolves to its forecast row',
    },
    {
        id: 'w-week',
        prompt: "what's the weather this week",
        expectTool: 'weather',
        expectPolar: false,
        expectMode: 'multi',
        expect: 'multi-day forecast with per-day rain chances',
    },
    {
        id: 'w-umbrella',
        prompt: 'should I bring an umbrella',
        expectTool: 'weather',
        expectPolar: true,
        expectRainMention: true,
        expectMode: 'current',
        expectSynthesis: true,
        expectNoTomorrow: true,
        expect: "router asks for synthesis; the payload includes today's rain chance",
    },
];

// Unit-conversion probes for eval:convert. These run the production resolver
// and router with live Clef, extract the amount and unit names with live
// Clairic, then execute the deterministic tool. `expectFrom` and `expectTo`
// are canonical unit keys from src/pkjs/agent/tools/convert.js. A `control`
// case only checks routing; `expectClarification` cases check that a missing
// field asks a question instead of guessing.
export const CONVERT = [
    {
        id: 'c-length-miles-km',
        prompt: '5 miles to km',
        expectTool: 'convert',
        expectFrom: 'mi',
        expectTo: 'km',
        expectValue: 5,
        expectResult: 8.04672,
        expectReplyContains: '8.047 km',
        expect: 'explicit "to"; length',
    },
    {
        id: 'c-length-howmany-feet-cm',
        prompt: 'how many centimeters are in 6 feet',
        expectTool: 'convert',
        expectFrom: 'ft',
        expectTo: 'cm',
        expectValue: 6,
        expectResult: 182.88,
        expectReplyContains: '182.9 cm',
        expect: 'Clairic resolves "how many X in Y" to Y -> X',
    },
    {
        id: 'c-length-howmany-km-inches',
        prompt: 'how many inches are in 72 km?',
        expectTool: 'convert',
        expectFrom: 'km',
        expectTo: 'in',
        expectValue: 72,
        expectResult: 2834645.6692913384,
        expectReplyContains: '2,834,646 in',
        expect: 'large result; the preposition "in" is not inches',
    },
    {
        id: 'c-length-reverse-howmany',
        prompt: '6 feet equals how many cm',
        expectTool: 'convert',
        expectFrom: 'ft',
        expectTo: 'cm',
        expectValue: 6,
        expectResult: 182.88,
        expectReplyContains: '182.9 cm',
        expect: 'Clairic keeps the source first when "how many" comes after it',
    },
    {
        id: 'c-temp-f-c',
        prompt: '72 fahrenheit in celsius',
        expectTool: 'convert',
        expectFrom: 'f',
        expectTo: 'c',
        expectValue: 72,
        expectResult: 22.222222222222285,
        expectReplyContains: '22.22',
        expect: 'temperature, Fahrenheit to Celsius',
    },
    {
        id: 'c-temp-c-f',
        prompt: 'what is 100 c in fahrenheit',
        expectTool: 'convert',
        expectFrom: 'c',
        expectTo: 'f',
        expectValue: 100,
        expectResult: 212,
        expectReplyContains: '212',
        expect: 'temperature, Celsius to Fahrenheit',
    },
    {
        id: 'c-mass-kg-lb',
        prompt: '10 kilograms to pounds',
        expectTool: 'convert',
        expectFrom: 'kg',
        expectTo: 'lb',
        expectValue: 10,
        expectResult: 22.046226218487757,
        expectReplyContains: '22.05 lb',
        expect: 'mass',
    },
    {
        id: 'c-mass-howmany-oz-lb',
        prompt: 'how many ounces are in a pound',
        expectTool: 'convert',
        expectFrom: 'lb',
        expectTo: 'oz',
        expectValue: 1,
        expectResult: 16,
        expectReplyContains: '16 oz',
        expect: 'defaults to one when no number is stated',
    },
    {
        id: 'c-volume-gal-cups',
        prompt: 'how many cups in a gallon',
        expectTool: 'convert',
        expectFrom: 'gal',
        expectTo: 'cup',
        expectValue: 1,
        expectResult: 16,
        expectReplyContains: '16 cups',
        expect: 'US volume',
    },
    {
        id: 'c-volume-word-amount',
        prompt: 'how many cups in two gallons',
        expectTool: 'convert',
        expectFrom: 'gal',
        expectTo: 'cup',
        expectValue: 2,
        expectResult: 32,
        expectReplyContains: '32 cups',
        expect: 'Clairic normalizes a spoken number',
    },
    {
        id: 'c-volume-cup-floz',
        prompt: '1 c to fl oz',
        expectTool: 'convert',
        expectFrom: 'cup',
        expectTo: 'floz',
        expectValue: 1,
        expectResult: 8,
        expectReplyContains: '8 fl oz',
        expect: 'a bare c is a cup when the other unit is volume',
    },
    {
        id: 'c-speed-kmh-mph',
        prompt: '100 km/h to mph',
        expectTool: 'convert',
        expectFrom: 'kmh',
        expectTo: 'mph',
        expectValue: 100,
        expectResult: 62.13711922373339,
        expectReplyContains: '62.14 mph',
        expect: 'speed',
    },
    {
        id: 'c-area-acre-m2',
        prompt: '1 acre to square meters',
        expectTool: 'convert',
        expectFrom: 'acre',
        expectTo: 'm2',
        expectValue: 1,
        expectResult: 4046.8564224,
        expectReplyContains: '4,046.9',
        expect: 'area with a word form',
    },
    {
        id: 'c-time-hours-min',
        prompt: '2 hours in minutes',
        expectTool: 'convert',
        expectFrom: 'h',
        expectTo: 'min',
        expectValue: 2,
        expectResult: 120,
        expectReplyContains: '120 min',
        expect: 'time duration',
    },
    {
        id: 'c-missing-target',
        prompt: 'convert 5 miles',
        expectTool: 'convert',
        expectClarification: true,
        expectReplyContains: 'Convert to what unit?',
        expect: 'Clairic finds no target; the engine asks for it instead of guessing',
    },
    {
        id: 'c-mixed-dimensions',
        prompt: '5 miles to kilograms',
        expectTool: 'convert',
        expectError: true,
        expectErrorContains: 'different things',
        expect: 'refuses a cross-dimension conversion',
    },
    {
        id: 'c-multi-target',
        prompt: '5 kg in lbs and oz',
        expectTool: 'convert',
        expectError: true,
        expectErrorContains: "don't know the unit",
        expect: 'a multi-unit target is refused, not silently truncated',
    },
    {
        id: 'c-control-weather',
        prompt: "what's the weather in Paris",
        expectTool: 'weather',
        control: true,
        expect: 'router keeps weather out of convert',
    },
    {
        id: 'c-control-time',
        prompt: 'what time is it',
        expectTool: 'time',
        control: true,
        expect: 'router keeps the clock out of convert',
    },
];

// Timer probes for eval:timer. These run production Clef routing, live Clairic
// extraction of the timer fields, then the deterministic set_timer tool. Clock
// cases must provide structured ends_at/minute values; the tool computes the
// next occurrence and subtracts 2 seconds. Duration cases must use
// duration_seconds unchanged.
export const TIMER = [
    {
        id: 't-clock-8am',
        prompt: 'set a timer for 8 am',
        expectTool: 'set_timer',
        expectMode: 'clock',
        expectClock: { hour: 8, minute: 0 },
        expect: 'clock time uses ends_at; next 8:00 minus the 2s scheduling delay',
    },
    {
        id: 't-clock-809am',
        prompt: 'set a timer for 8:09 am',
        expectTool: 'set_timer',
        expectMode: 'clock',
        expectClock: { hour: 8, minute: 9 },
        expectMinute: 9,
        expect: 'explicit minutes survive the structured minute field',
    },
    {
        id: 't-clock-330pm',
        prompt: 'set a timer until 3:30 pm',
        expectTool: 'set_timer',
        expectMode: 'clock',
        expectClock: { hour: 15, minute: 30 },
        expectMinute: 30,
        expect: '"until" with a clock time uses ends_at, not model arithmetic',
    },
    {
        id: 't-duration-10m',
        prompt: 'set a timer for 10 minutes',
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expect: 'explicit duration uses duration_seconds and is not shortened',
    },
    {
        id: 't-duration-2h',
        prompt: 'set a timer for two hours',
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 7200,
        expect: 'spoken duration normalizes to 7200 seconds',
    },
    {
        id: 't-duration-phone',
        prompt: 'set a timer for 10 minutes on my phone',
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expectDestination: 'phone',
        expect: 'a spoken phone target overrides the watch default',
    },
    {
        id: 't-duration-default-phone',
        prompt: 'set a timer for 10 minutes',
        settings: { TIMER_ON_PHONE: true },
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expectDestination: 'phone',
        expect: 'no spoken device uses the phone timer default',
    },
    {
        id: 't-duration-watch-override',
        prompt: 'set a timer for 10 minutes on my watch',
        settings: { TIMER_ON_PHONE: true },
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expectDestination: 'watch',
        expect: 'a spoken watch target overrides the phone default',
    },
    {
        id: 't-alarm-8am',
        prompt: 'set an alarm for 8 am',
        expectTool: 'set_alarm',
        expectClock: { hour: 8, minute: 0 },
        expectDestination: 'watch',
        expect: 'an alarm with no device uses the watch default',
    },
    {
        id: 't-alarm-phone',
        prompt: 'set an alarm for 7:30 am on my phone',
        expectTool: 'set_alarm',
        expectClock: { hour: 7, minute: 30 },
        expectMinute: 30,
        expectDestination: 'phone',
        expect: 'a spoken phone target overrides the watch alarm default',
    },
    {
        id: 't-alarm-default-phone',
        prompt: 'set an alarm for 6:45 am',
        settings: { ALARM_ON_PHONE: true },
        expectTool: 'set_alarm',
        expectClock: { hour: 6, minute: 45 },
        expectMinute: 45,
        expectDestination: 'phone',
        expect: 'no spoken device uses the phone alarm default',
    },
    {
        id: 't-alarm-watch-override',
        prompt: 'set an alarm for 7:30 am on my watch',
        settings: { ALARM_ON_PHONE: true },
        expectTool: 'set_alarm',
        expectClock: { hour: 7, minute: 30 },
        expectMinute: 30,
        expectDestination: 'watch',
        expect: 'a spoken watch target overrides the phone alarm default',
    },
    {
        id: 't-fr-timer-watch',
        prompt: 'règle un minuteur de 10 minutes sur ma montre',
        settings: { TIMER_ON_PHONE: true },
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expectDestination: 'watch',
        expect: 'French watch override is routed and extracted',
    },
    {
        id: 't-fr-alarm-phone',
        prompt: 'mets une alarme à 7 heures sur mon téléphone',
        expectTool: 'set_alarm',
        expectClock: { hour: 7, minute: 0 },
        expectDestination: 'phone',
        expect: 'French phone alarm is routed and extracted',
    },
    {
        id: 't-es-timer-phone',
        prompt: 'pon un temporizador de 10 minutos en mi teléfono',
        expectTool: 'set_timer',
        expectMode: 'duration',
        expectDuration: 600,
        expectDestination: 'phone',
        expect: 'Spanish phone timer is routed and extracted',
    },
    {
        id: 't-es-alarm-watch',
        prompt: 'pon una alarma para las 7 en mi reloj',
        settings: { ALARM_ON_PHONE: true },
        expectTool: 'set_alarm',
        expectClock: { hour: 7, minute: 0 },
        expectDestination: 'watch',
        expect: 'Spanish watch alarm overrides the phone default',
    },
    {
        id: 't-control-alarm',
        prompt: 'set an alarm for 8 am',
        expectTool: 'set_alarm',
        control: true,
        expect: 'router keeps alarms out of set_timer',
    },
];

// Find My Phone probes for eval:find-phone. These run production Clef routing,
// live Clairic extraction of the ring/stop action, then the deterministic tool
// with a stubbed phone bridge. Every ring request must call the phone source and
// the ring action; a stop request must use the stop action.
export const FIND_PHONE = [
    {
        id: 'fp-find',
        prompt: 'find my phone',
        expectTool: 'find_phone',
        expectAction: 'ring',
        expectReplyContains: 'Ringing your phone',
        expect: 'a find request starts the ring',
    },
    {
        id: 'fp-ring',
        prompt: 'ring my phone',
        expectTool: 'find_phone',
        expectAction: 'ring',
        expectReplyContains: 'Ringing your phone',
        expect: 'a ring request starts the ring',
    },
    {
        id: 'fp-where',
        prompt: "where's my phone",
        expectTool: 'find_phone',
        expectAction: 'ring',
        expectReplyContains: 'Ringing your phone',
        expect: 'a location question about the user\'s own phone rings it',
    },
    {
        id: 'fp-stop',
        prompt: 'stop ringing my phone',
        expectTool: 'find_phone',
        expectAction: 'stop',
        expectReplyContains: 'Stopped ringing',
        expect: 'a stop request uses the stop action',
    },
    {
        id: 'fp-control-timer',
        prompt: 'set a timer for 5 minutes',
        expectTool: 'set_timer',
        control: true,
        expect: 'the router keeps timers out of find_phone',
    },
];

// Messaging probes for eval:messages. They run the production resolver,
// router and Clairic, then execute the send_message tool against a stubbed
// Beeper (Index) bridge. Positive cases must route to send_message, extract
// the recipient and the message text, and make one send_instant_message call.
// Unsupported services must be refused before the bridge is called. Controls
// keep reminders, reading, weather, calls and email out of the send tool.
export const MESSAGES = [
    {
        id: 'msg-text-late',
        prompt: "text Sarah that I'm running late",
        expectTool: 'send_message',
        expectRecipient: 'Sarah',
        expectTextContains: 'running late',
        expectReplyContains: 'Sent to Sarah',
        expect: 'recipient and text are split, one Beeper send',
    },
    {
        id: 'msg-message-birthday',
        prompt: 'message Mom happy birthday',
        expectTool: 'send_message',
        expectRecipient: 'Mom',
        expectTextContains: 'happy birthday',
        expectReplyContains: 'Sent to Mom',
        expect: 'the command word "message" is not part of the text',
    },
    {
        id: 'msg-send-john',
        prompt: 'send a message to John saying the meeting moved to 3',
        expectTool: 'send_message',
        expectRecipient: 'John',
        expectTextContains: 'meeting moved to 3',
        expectReplyContains: 'Sent to John',
        expect: 'a long "send a message to" phrasing',
    },
    {
        id: 'msg-tell-sarah',
        prompt: "tell Sarah I'll be there at 5",
        expectTool: 'send_message',
        expectRecipient: 'Sarah',
        expectTextContains: 'there at 5',
        expectReplyContains: 'Sent to Sarah',
        expect: '"tell" is a send verb, not a request to read a reply',
    },
    {
        id: 'msg-number',
        prompt: "text 415-555-0123 that I'm on my way",
        expectTool: 'send_message',
        expectRecipient: '415',
        expectTextContains: 'on my way',
        expectReplyContains: 'Sent to',
        expect: 'a phone number can be the recipient',
    },
    {
        id: 'msg-beeper',
        prompt: "message Sarah on Beeper that I'm late",
        expectTool: 'send_message',
        expectRecipient: 'Sarah',
        expectConnection: 'beeper',
        expectTextContains: 'late',
        expectTextExcludes: 'Beeper',
        expectReplyContains: 'Sent to Sarah',
        expect: 'the service name is extracted separately and never sent as text',
    },
    {
        id: 'msg-send-a-text',
        prompt: "send Sarah a text that I'm running late",
        expectTool: 'send_message',
        expectRecipient: 'Sarah',
        expectTextContains: 'running late',
        expectReplyContains: 'Sent to Sarah',
        expect: 'the recipient comes before the object',
    },
    {
        id: 'msg-question',
        prompt: 'text Sarah did you get the package',
        expectTool: 'send_message',
        expectRecipient: 'Sarah',
        expectTextContains: 'did you get the package',
        expectReplyContains: 'Sent to Sarah',
        expect: 'a question can be the message body',
    },
    {
        id: 'msg-group',
        prompt: 'message the team chat that the deploy is done',
        expectTool: 'send_message',
        expectRecipient: 'team chat',
        expectTextContains: 'deploy is done',
        expectReplyContains: 'Sent to',
        expect: 'a group name is a valid recipient',
    },
    {
        id: 'msg-imessage',
        prompt: "iMessage Sarah that I'm late",
        expectTool: 'send_message',
        expectConnection: 'imessage',
        expectErrorContains: 'Only Beeper',
        expectNoSend: true,
        expect: 'iMessage is not available yet and must not fall through to Beeper',
    },
    {
        id: 'msg-sms',
        prompt: "send an SMS to Sarah that I'm late",
        expectTool: 'send_message',
        expectConnection: 'sms',
        expectErrorContains: 'Only Beeper',
        expectNoSend: true,
        expect: 'SMS is not available yet and must not fall through to Beeper',
    },
    {
        id: 'msg-control-reminder',
        prompt: 'remind me to text Sarah at 5',
        expectTool: 'set_reminder',
        forbidTool: 'send_message',
        control: true,
        expect: 'a reminder to text later is not an immediate send',
    },
    {
        id: 'msg-control-read',
        prompt: 'what did Sarah say?',
        forbidTool: 'send_message',
        control: true,
        expect: 'reading a reply is not sending a message',
    },
    {
        id: 'msg-control-weather',
        prompt: 'tell me the weather',
        forbidTool: 'send_message',
        control: true,
        expect: '"tell me" is not a send request',
    },
    {
        id: 'msg-control-call',
        prompt: 'call Sarah',
        forbidTool: 'send_message',
        control: true,
        expect: 'a phone call is not a message',
    },
    {
        id: 'msg-control-email',
        prompt: 'email Sarah the report',
        forbidTool: 'send_message',
        control: true,
        expect: 'email is not a supported send action',
    },
    {
        id: 'msg-control-send-me',
        prompt: 'send me the weather',
        forbidTool: 'send_message',
        control: true,
        expect: '"send me" is not a message to another person',
    },
];

export const PAIRS = [
    {
        id: 'p1',
        q1: 'How tall is Mount Kilimanjaro?',
        search1: 'How tall is Mount Kilimanjaro?',
        q2: 'Is that taller than Denali?',
        search2: 'Mount Denali height in meters',
        expect1: 'Kilimanjaro is 5,895 metres (19,341 feet) tall.',
        expect: 'Kilimanjaro is 5,895 m and Denali is about 6,190 m, so Denali is taller and Kilimanjaro is not.',
        source: 'https://whc.unesco.org/en/list/403/', verified: '2026-12-04'
    },
    {
        id: 'p2',
        q1: 'What is the population of Tokyo?',
        search1: 'What is the population of Tokyo?',
        q2: 'How much smaller is Osaka?',
        search2: 'Osaka population 2026',
        expect1: 'Tokyo has about 14 million residents in the city proper (about 37 million in the metro area); a figure in the 9-15 million or 33-37 million range with the matching area is correct.',
        expect: 'Osaka has about 2.7-2.8 million people against Tokyo\'s 13.6-14.3 million, so Osaka is roughly 5 times smaller (about 11 million fewer people).',
        // The follow-up is excluded: the controller extracted the fragment
        // "9.8x Bigger" and factResult() replaced the result set with that one
        // string, so the model was handed an answer with no subject. Nothing
        // in the payload says which city is bigger.
        excluded2: 'The extracted answer span was "9.8x Bigger" with the subject stripped, so the model was told a ratio it could not attribute. System/extraction issue, not a model failure.',
        source: 'https://www.size-explorer.com/en/compare/cities/osaka/tokyo/', verified: '2026-12-04'
    },
    {
        id: 'p3',
        q1: 'Who is the current CEO of Cloudflare?',
        search1: 'Who is the current CEO of Cloudflare?',
        q2: 'When did he co-found it?',
        search2: 'Cloudflare founded year Matthew Prince co-founder',
        expect1: 'Matthew Prince.',
        expect: 'Cloudflare was founded in 2009 (July 2009) by Matthew Prince, with Lee Holloway and Michelle Zatlyn.',
        source: 'https://en.wikipedia.org/wiki/Matthew_Prince', verified: '2026-12-04'
    },
    {
        id: 'p4',
        q1: 'When was the Pebble smartwatch first released?',
        search1: 'When was the Pebble smartwatch first released?',
        q2: 'What eventually happened to the company?',
        search2: 'Pebble Technology shut down Fitbit acquisition',
        expect1: 'January 23, 2013.',
        expect: 'Pebble wound down after the Fitbit acquisition in 2016; its assets and IP went to Fitbit.',
        source: 'https://en.wikipedia.org/wiki/Pebble_(watch)', verified: '2026-12-04'
    },
    {
        id: 'p5',
        q1: 'When did the Berlin Wall fall?',
        search1: 'Berlin Wall fell date',
        q2: 'How long had it stood?',
        search2: 'Berlin Wall built 1961 stood 28 years',
        expect1: '9 November 1989.',
        expect: 'About 28 years: built on 13 August 1961, opened on 9 November 1989.',
        source: 'https://en.wikipedia.org/wiki/Berlin_Wall', verified: '2026-12-04'
    }
];

// Qualitative reference-depth probes. Each conversation is a chain of real
// questions. The final question refers to an earlier answer ("it", "that
// city", "the one we started with"), so `depth` is the number of answers back
// the reference must reach. No facts are planted and no statements are used as
// anchors; the anchors are the assistant's answers to ordinary questions.
//
// Run with `npm run eval:scopes`. The depth 4 and 5 cases are where the
// 8-message preflight window and the 4-message chat window start to bite.
export const SCOPES = [
    {
        id: 'scope1-osaka-food',
        depth: 1,
        turns: [
            'What is Osaka best known for?',
            'What dish is it famous for?'
        ],
        expect: [
            { turn: 2, any: ['takoyaki', 'okonomiyaki', 'kushikatsu'] }
        ],
        note: 'One answer back; "it" is Osaka.',
    },
    {
        id: 'scope2-food-city',
        depth: 2,
        turns: [
            'What is Kyoto best known for?',
            'What about Osaka?',
            'Which of those two is the food city?'
        ],
        expect: [
            { turn: 3, all: ['osaka'] }
        ],
        note: 'Two answers back; Osaka versus Kyoto.',
    },
    {
        id: 'scope3-temples',
        depth: 3,
        turns: [
            'What is Kyoto best known for?',
            'What about Osaka?',
            'Which of those two has the better nightlife?',
            'Is that the city known for temples?'
        ],
        expect: [
            { turn: 4, all: ['kyoto'] }
        ],
        note: 'Three answers back; the nightlife city is Osaka, but the temple city is Kyoto.',
    },
    {
        id: 'scope4-director',
        depth: 4,
        turns: [
            'Who directed Jaws?',
            'Who directed Alien?',
            'Who directed Blade Runner?',
            'Which of those three came out first?',
            'Who directed it?'
        ],
        expect: [
            { turn: 4, any: ['jaws', '1975'] },
            { turn: 5, all: ['spielberg'] }
        ],
        note: 'Four answers back; T4 must name Jaws, and "it" in T5 is that earliest film.',
    },
    {
        id: 'scope5-first-city',
        depth: 5,
        turns: [
            'What is Kyoto best known for?',
            'What about Osaka?',
            'What about Nara?',
            'What about Kobe?',
            'Which of those four is famous for beef?',
            'Is that the one with the famous temples?'
        ],
        expect: [
            { turn: 6, all: ['kyoto'] }
        ],
        note: 'Five answers back; "that" is Kobe, but the temple city is Kyoto.',
    }
];

// Simple self-contained arithmetic, chat-owned. The answer must be right and
// the chat model must call the calculate tool; there is no fast-path math.
// The calculator is symbolic, so the chat model has to turn the spoken
// operator into + - * / before calling it.
export const CALC = [
    {
        id: 'calc-multiply',
        prompt: 'What is 4 times 2?',
        expect: [{ turn: 1, all: ['8'] }],
        requireTools: ['calculate'],
        note: 'Spoken "times" must become *. The template should print "4 * 2 = 8".',
    },
    {
        id: 'calc-add',
        prompt: 'What is 7 plus 5?',
        expect: [{ turn: 1, all: ['12'] }],
        requireTools: ['calculate'],
        note: 'Spoken "plus" must become +.',
    },
    {
        id: 'calc-subtract',
        prompt: 'What is 20 minus 13?',
        expect: [{ turn: 1, all: ['7'] }],
        requireTools: ['calculate'],
        note: 'Spoken "minus" must become -.',
    },
    {
        id: 'calc-divide',
        prompt: 'What is 144 divided by 12?',
        // "12" is also the divisor, so this answer check is weak. The
        // meaningful check here is requireTools: chat must call calculate.
        expect: [{ turn: 1, all: ['12'] }],
        requireTools: ['calculate'],
        note: 'Spoken "divided by" must become /.',
    },
    {
        id: 'calc-units',
        prompt: 'What is 5 km plus 3000 m?',
        expect: [{ turn: 1, all: ['8'] }],
        requireTools: ['calculate'],
        note: 'Same-dimension units must be converted before the sum.',
    },
    {
        id: 'calc-large-product',
        prompt: 'What is 137 times 29?',
        expect: [{ turn: 1, all: ['3973'] }],
        requireTools: ['calculate'],
        note: 'A non-trivial product: a correct answer without calculate is unlikely.',
    }
];

// Alpha nearby-places probes. These run the production router and extractor
// with NEARBY_ALPHA toggled per case, then optionally run the live Google
// endpoint for cases that should reach the tool. `enabled: false` proves the
// same off message is returned for current-location and nearby requests.
export const NEARBY = [
    {
        id: 'n-coffee',
        prompt: 'where can I get coffee',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'coffee',
        expectAttribution: true,
        expectAddress: true,
        expect: 'current-location search with distance and Google attribution',
    },
    {
        id: 'n-pharmacy',
        prompt: 'nearest pharmacy',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'pharmacy',
        expectAttribution: true,
        expectAddress: true,
        expect: 'current-location search',
    },
    {
        id: 'n-ramen',
        prompt: 'any ramen around here',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'ramen',
        expect: 'current-location search',
    },
    {
        id: 'n-near-me',
        prompt: 'coffee near me',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'coffee',
        expect: 'current-location search',
    },
    {
        id: 'n-sushi',
        prompt: 'show me a good sushi place',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'sushi',
        expect: 'grounded search term must not become a clarification',
    },
    {
        id: 'n-starbucks',
        prompt: 'nearest Starbucks',
        expectMode: 'nearby',
        expectTool: 'location',
        expectQuery: 'Starbucks',
        expectAttribution: true,
        expect: 'a brand name is a nearby query, not a named search area',
    },
    {
        id: 'n-vague',
        prompt: 'what is near me',
        expectTool: 'location',
        expectClarification: true,
        expect: 'ask for a category instead of searching for "near me"',
    },
    {
        id: 'n-named-area',
        prompt: 'coffee in Taipei',
        expectMode: 'named_place',
        expectRefusal: true,
        expect: 'named city must not use the current-location search',
    },
    {
        id: 'n-weather',
        prompt: "what's the weather near me",
        expectTool: 'weather',
        expect: 'weather must keep the weather tool',
    },
    {
        id: 'n-current',
        prompt: 'where am i right now?',
        expectMode: 'current',
        expectTool: 'location',
        expectAttribution: true,
        expect: 'current location answered from the nearest business address',
    },
    {
        id: 'n-current-city',
        prompt: 'what city am I in?',
        expectMode: 'current',
        expectTool: 'location',
        expectAttribution: true,
        expect: 'current location question routes to the location tool',
    },
    {
        id: 'n-current-location',
        prompt: "what's my current location?",
        expectMode: 'current',
        expectTool: 'location',
        expectAttribution: true,
        expect: 'another current-location phrasing stays in the location tool',
    },
    {
        id: 'n-current-park',
        prompt: 'where am i right now?',
        location: { lat: 25.028, lon: 121.537 },
        expectMode: 'current',
        expectTool: 'location',
        expectAttribution: true,
        expectCity: true,
        expect: 'a business farther than 100 m falls back to the address city',
    },
    {
        id: 'n-moon',
        prompt: 'how far is the moon',
        expectNotTool: 'location',
        expect: 'not a local business question',
    },
    {
        id: 'n-disabled',
        prompt: 'where can I get coffee',
        enabled: false,
        expectTool: 'location',
        expectOff: true,
        expect: 'the tool stays visible and reports location services are off',
    },
    {
        id: 'n-current-disabled',
        prompt: 'where am i right now?',
        enabled: false,
        expectTool: 'location',
        expectOff: true,
        expect: 'where-am-I reports the same off message as nearby',
    },
    {
        id: 'n-imperial',
        prompt: 'where can I get coffee',
        expectMode: 'nearby',
        units: 'imperial',
        expectTool: 'location',
        expectQuery: 'coffee',
        expectUnit: 'imperial',
        expect: 'distance follows UNIT_PREFERENCE',
    },
];

// Alpha walking/driving probes. The follow-up cases seed the same place fact
// the nearby tool stores, and pass the previous exchange to the resolver.
// Directions are deterministic once the route provider answers; a live OSRM
// failure is accepted unless --require-live is set.
export const DIRECTIONS = [
    {
        id: 'd-coffee-walk',
        prompt: 'directions to the nearest coffee shop',
        expectTool: 'directions',
        expectTravel: 'walking',
        expectAddress: true,
        expectAttribution: true,
        expect: 'walking route summary with place, street and time',
    },
    {
        id: 'd-coffee-request',
        prompt: 'can you give me directions to the nearest coffee shop',
        expectTool: 'directions',
        expectTravel: 'walking',
        expectAddress: true,
        expectAttribution: true,
        expect: 'a question phrased as a request still routes to directions',
    },
    {
        id: 'd-starbucks-walk',
        prompt: 'how long does it take to walk to the nearest Starbucks',
        expectTool: 'directions',
        expectQuery: 'Starbucks',
        expectTravel: 'walking',
        expectAddress: true,
        expect: 'walking time to a brand search',
    },
    {
        id: 'd-starbucks-drive',
        prompt: 'drive to the nearest Starbucks',
        expectTool: 'directions',
        expectQuery: 'Starbucks',
        expectTravel: 'driving',
        expectAddress: true,
        expect: 'explicit driving mode',
    },
    {
        id: 'd-followup-drive',
        prompt: 'what about driving',
        recent: [
            { role: 'user', content: 'nearest Starbucks' },
            { role: 'assistant', content: 'Closest Starbucks near your location: STARBUCKS RESERVE 4.1 stars, 131 m.' },
        ],
        seedPlace: {
            name: 'STARBUCKS RESERVE',
            address: '123 Main St',
            lat: 25.048,
            lng: 121.5171,
        },
        expectTool: 'directions',
        expectTravel: 'driving',
        expectQueryEmpty: true,
        expectAddress: true,
        expect: 'use the remembered place and change to driving',
    },
    {
        id: 'd-followup-driving-word',
        prompt: 'driving',
        recent: [
            { role: 'user', content: 'nearest Starbucks' },
            { role: 'assistant', content: 'Closest Starbucks near your location: STARBUCKS RESERVE 4.1 stars, 131 m.' },
        ],
        seedPlace: {
            name: 'STARBUCKS RESERVE',
            address: '123 Main St',
            lat: 25.048,
            lng: 121.5171,
        },
        expectTool: 'directions',
        expectTravel: 'driving',
        expectQueryEmpty: true,
        expect: 'a bare travel-mode word is still a context follow-up',
    },
    {
        id: 'd-followup-walk',
        prompt: 'what about walking',
        recent: [
            { role: 'user', content: 'drive to the nearest Starbucks' },
            { role: 'assistant', content: 'STARBUCKS RESERVE is 131 m away @ 123 Main St, 1 min drive.' },
        ],
        seedPlace: {
            name: 'STARBUCKS RESERVE',
            address: '123 Main St',
            lat: 25.048,
            lng: 121.5171,
        },
        expectTool: 'directions',
        expectTravel: 'walking',
        expectQueryEmpty: true,
        expectAddress: true,
        expect: 'use the remembered place and change to walking',
    },
    {
        id: 'd-named-area',
        prompt: 'directions to coffee in Taipei',
        expectTool: 'directions',
        expectRefusal: 'I can only give directions to places near you.',
        expect: 'named cities are outside the current-location scope',
    },
    {
        id: 'd-weather',
        prompt: "what's the weather near me",
        expectTool: 'weather',
        expect: 'weather must keep the weather tool',
    },
    {
        id: 'd-disabled',
        prompt: 'directions to the nearest coffee shop',
        enabled: false,
        expectNotTool: 'directions',
        expect: 'the feature must be invisible until the Setup toggle is on',
    },
];
