// Alpha walking/driving probes. The follow-up cases seed the same place fact
// the nearby tool stores, and pass the previous exchange to the resolver.
// Directions are deterministic once the route provider answers; a live OSRM
// failure is accepted unless --require-live is set.
// Event lookup. These probes exercise the web-search pipeline's event mode:
// the router must choose websearch (there is no separate events tool), a
// structured schedule page should produce a future event, and a fallback
// snippet must never answer with a past date.
export const EVENTS = [
    {
        id: 'ev-saints-next',
        prompt: 'who do the Saints play next?',
        expectTool: 'websearch',
        expectEvent: true,
        // The opponent changes every week, so the case asserts only that the
        // reply carries a future date (and the structured event is future),
        // never a particular team's name.
        expectFutureReplyDate: true,
        followUp: 'where is that game?',
        expectFollowupAny: ['Stadium', 'Arena', 'at'],
        expect: 'a structured schedule produces a future-dated event and venue follow-up',
    },
    {
        id: 'ev-pelicans-next',
        prompt: 'when is the next New Orleans Pelicans game?',
        expectTool: 'websearch',
        expectEvent: true,
        expectNoPastDate: true,
        expect: 'a schedule table must produce a future event even without JSON-LD',
    },
    {
        id: 'ev-lakers-next',
        prompt: 'when do the Lakers play next?',
        expectTool: 'websearch',
        expectReplyAny: ['Lakers', 'December', 'January'],
        followUp: 'where is that game?',
        expectFollowupAny: ['Stadium', 'Arena', 'at', 'Los Angeles'],
        expect: 'a team without a readable schedule page still answers from snippets',
    },
    {
        id: 'ev-pearl-jam',
        prompt: 'when is the next Pearl Jam concert?',
        expectTool: 'websearch',
        expectNoPastDate: true,
        expectReplyAny: ['Pearl Jam', 'concert'],
        expect: 'a next-event answer must not use a date that has already passed',
    },
    {
        id: 'ev-calendar-control',
        prompt: 'any events tomorrow?',
        expectTool: 'get_agenda',
        expect: 'the user\'s own calendar stays in get_agenda, not websearch',
    },
];
