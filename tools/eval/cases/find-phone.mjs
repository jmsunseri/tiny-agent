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
