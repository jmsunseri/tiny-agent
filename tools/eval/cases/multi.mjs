// Mixed-action probes for the router. These are not synthesis cases: they ask
// whether Clef sends a request that needs more than one tool to `multi` rather
// than dropping half the request into a single-tool fast path. Production then
// rejects the turn with a short refusal such as "One thing at a time."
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
