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
        expect: 'Osaka has about 2.6-2.8 million people against Tokyo\'s 13.1-14.3 million. A correct answer states both populations and either the difference (about 10.5-11.2 million fewer) or the ratio (roughly 5 times smaller).',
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
