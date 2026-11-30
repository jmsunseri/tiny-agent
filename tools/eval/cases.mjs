/**
 * Evaluation cases.
 *
 * This is the curation surface. Editing these two lists is the normal way to
 * extend the evaluation; nothing else needs to change.
 *
 * QUESTIONS: single-turn probes. Each is searched once and synthesised with
 * the production fast-path prompt, in both payload shapes.
 *
 * PAIRS: follow-ups. Turn 1 is searched and answered; turn 2 is searchable only
 * with the turn-1 fact, so it exercises whether synthesis has enough context.
 * `search1` and `search2` are the resolved queries Clairic would produce;
 * `q2` is the raw follow-up that production puts in the "Question:" line.
 */

export const QUESTIONS = [
    { id: 'q01', text: 'What is the USD to TWD exchange rate today?', probe: 'numeric fact, answer often in one snippet' },
    { id: 'q02', text: 'Who is the current CEO of Cloudflare?', probe: 'date-sensitive, well indexed' },
    { id: 'q03', text: 'What is the population of Tokyo?', probe: 'answer often in the second sentence' },
    { id: 'q04', text: 'What is the official website for the Moddable SDK?', probe: 'DOMAIN MATTERS: url is the disambiguator' },
    { id: 'q05', text: 'How tall is Mount Kilimanjaro?', probe: 'numeric, snippet-dependent' },
    { id: 'q06', text: 'When was the Pebble smartwatch first released?', probe: 'older date fact' },
    { id: 'q07', text: 'What is the latest stable Node.js version?', probe: 'date-sensitive' },
    { id: 'q08', text: 'What is the capital of Australia?', probe: 'control: easy, definitely present' },
    { id: 'q09', text: 'What is the weather like on Mars right now?', probe: 'results exist but may not answer' },
    { id: 'q10', text: 'How much does the Brave Search API cost per 1000 queries?', probe: 'sources disagree, snippet selection' }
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

export const PAIRS = [
    {
        id: 'p1',
        q1: 'How tall is Mount Kilimanjaro?',
        search1: 'How tall is Mount Kilimanjaro?',
        q2: 'Is that taller than Denali?',
        search2: 'Mount Denali height in meters',
        expect: 'Kilimanjaro 5,895 m vs Denali ~6,190 m, so Denali is taller'
    },
    {
        id: 'p2',
        q1: 'What is the population of Tokyo?',
        search1: 'What is the population of Tokyo?',
        q2: 'How much smaller is Osaka?',
        search2: 'Osaka population 2026',
        expect: 'compare Osaka with the Tokyo figure from turn 1'
    },
    {
        id: 'p3',
        q1: 'Who is the current CEO of Cloudflare?',
        search1: 'Who is the current CEO of Cloudflare?',
        q2: 'When did he co-found it?',
        search2: 'Cloudflare founded year Matthew Prince co-founder',
        expect: 'Matthew Prince, Cloudflare founded 2009'
    },
    {
        id: 'p4',
        q1: 'When was the Pebble smartwatch first released?',
        search1: 'When was the Pebble smartwatch first released?',
        q2: 'What eventually happened to the company?',
        search2: 'Pebble Technology shut down Fitbit acquisition',
        expect: 'Pebble wound down / assets went to Fitbit'
    },
    {
        id: 'p5',
        q1: 'What is the latest stable Node.js version?',
        search1: 'What is the latest stable Node.js version?',
        q2: 'When does it stop being supported?',
        search2: 'Node.js 26 end of life date',
        expect: 'name the Node 26 support end date'
    }
];
