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
