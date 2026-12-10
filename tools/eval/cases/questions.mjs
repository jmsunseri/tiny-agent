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
