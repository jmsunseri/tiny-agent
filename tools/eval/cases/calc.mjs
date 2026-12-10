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
    },
    {
        id: 'calc-convert-spoken-decimal',
        prompt: 'how many meters is one point seven miles',
        expect: [{ turn: 1, all: ['2,735.9'] }],
        requireTools: ['calculate'],
        note: 'A spoken decimal must reach calculate as 1.7 mi to m. Clairic used to return "one point seven" and the old convert tool answered with an error.',
    },
    {
        id: 'calc-convert-spoken-hundred',
        prompt: 'how many miles is a hundred kilometers',
        expect: [{ turn: 1, all: ['62.14'] }],
        requireTools: ['calculate'],
        note: 'A spoken hundred used to come back from Clairic as 10, a silent wrong answer.',
    },
    {
        id: 'calc-convert-mass',
        prompt: 'how many pounds is two point five kilograms',
        expect: [{ turn: 1, all: ['5.512'] }],
        requireTools: ['calculate'],
        note: 'A spoken decimal in mass: 2.5 kg is 5.5116 lb.',
    },
    {
        id: 'calc-convert-temperature',
        prompt: 'what is 72 fahrenheit in celsius',
        expect: [{ turn: 1, all: ['22.22'] }],
        requireTools: ['calculate'],
        note: 'Temperature conversion through the same conversion clause.',
    },
    {
        id: 'calc-convert-volume',
        prompt: 'how many cups in a gallon',
        expect: [{ turn: 1, all: ['16 cups'] }],
        requireTools: ['calculate'],
        note: 'No stated amount means one gallon.',
    },
    {
        id: 'calc-convert-hours',
        prompt: 'how many minutes are in two hours',
        expect: [{ turn: 1, all: ['120 min'] }],
        requireTools: ['calculate'],
        note: 'A spoken duration converts without reading as a timer request.',
    }
];
