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
