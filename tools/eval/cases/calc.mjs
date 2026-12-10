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
