/**
 * Notes evaluation cases.
 *
 * CLEAN: a raw dictation passed through the production cleanup prompt.
 * EDIT: an existing note plus a spoken instruction, through the production
 *       reflow prompt (polish on unless `polish: false`).
 * ROUTER: the production Clef router plus Clairic extraction, to check note
 *         intents are not misrouted and their arguments survive extraction.
 *
 * Assertions are structural rather than exact strings: contains / excludes /
 * line counts / ordering. The point is to catch dropped items, invented items,
 * duplicated items, and failed corrections, not to demand one wording.
 */

const LONG_NOTE_ITEMS = [];
for (let i = 1; i <= 36; i++)
    LONG_NOTE_ITEMS.push('item ' + String(i).padStart(2, '0') + ': a moderately long packing description');
const NEAR_MAX_NOTE = 'Trip packing list:\n' + LONG_NOTE_ITEMS.join('\n');

export const CLEAN = [
    {
        id: 'clean-prose-correction',
        raw: 'Umm Make a note that I want to have uhhh pizza for dinner because I have friends coming over. Never mind i want to have burgers instead',
        expect: {
            contains: ['burgers', 'friends coming over'],
            excludes: ['pizza', 'never mind', 'umm', 'uhhh', 'make a note'],
        },
    },
    {
        id: 'clean-fillers',
        raw: 'uhh so um I need to call the dentist tomorrow at like ten',
        expect: { contains: ['dentist', 'ten'], excludes: ['uhh', 'um'] },
    },
    {
        id: 'clean-false-start',
        raw: 'I need to buy, uh, I need to get milk and eggs',
        expect: { contains: ['milk', 'eggs'], excludes: ['uh'] },
    },
    {
        id: 'clean-spoken-list',
        raw: 'milk, eggs, bread, and uhh carrots',
        expect: { contains: ['milk', 'eggs', 'bread', 'carrots'], excludes: ['uhh'] },
    },
    {
        id: 'clean-list-correction',
        raw: 'get milk, eggs, no wait get oat milk instead of milk',
        expect: { contains: ['oat milk', 'eggs'], excludes: ['no wait', 'instead'] },
    },
    {
        id: 'clean-preserve-quantities',
        raw: 'buy 2 kg of potatoes and 3 onions',
        expect: { contains: ['2', 'potatoes', '3', 'onions'] },
    },
    {
        id: 'clean-preserve-names',
        raw: 'call Dr. Patel about the X-ray on Tuesday',
        expect: { contains: ['patel', 'tuesday', 'x-ray'] },
    },
    {
        id: 'clean-no-invention',
        raw: 'I liked the blue jacket but the sleeves were too long',
        expect: {
            contains: ['blue jacket', 'sleeves'],
            excludes: ['red', 'return it', 'tailor'],
        },
    },
    {
        id: 'clean-command-lead-in',
        raw: 'remember that the spare key is under the mat',
        expect: { contains: ['spare key', 'under the mat'], excludes: ['remember'] },
    },
    {
        id: 'clean-question-to-ask',
        raw: 'make a note to ask Sarah whether the meeting is on Friday',
        expect: { contains: ['sarah', 'friday'], excludes: ['make a note'] },
    },
    {
        id: 'clean-preserve-language',
        raw: 'äh mach eine Notiz dass ich morgen Brot kaufen muss',
        expect: { contains: ['brot'] },
    },
    {
        id: 'clean-only-fillers',
        raw: 'uh um uhh',
        expect: { allowError: true, excludes: ['uh um'] },
    },
];

export const EDIT = [
    {
        id: 'edit-append-prose',
        note: 'I want pizza for dinner.',
        change: 'also get garlic bread',
        expect: { contains: ['pizza', 'garlic bread'] },
    },
    {
        id: 'edit-grocery-append',
        note: 'Groceries:\nmilk\neggs',
        change: 'add carrots',
        expect: { contains: ['carrots', 'milk', 'eggs'], linesMin: 3 },
    },
    {
        id: 'edit-add-and-remove',
        note: 'Groceries:\nmilk\neggs\ncelery',
        change: 'add carrots and remove celery',
        expect: { contains: ['carrots', 'milk', 'eggs'], excludes: ['celery'] },
    },
    {
        id: 'edit-remove-one',
        note: 'Groceries:\nmilk\neggs\nbread',
        change: 'remove the eggs',
        expect: { contains: ['milk', 'bread'], excludes: ['eggs'] },
    },
    {
        id: 'edit-no-duplicate',
        note: 'Groceries:\nmilk\neggs',
        change: 'add milk',
        expect: { contains: ['milk', 'eggs'], countAtMost: { text: 'milk', max: 1 } },
    },
    {
        id: 'edit-reorder',
        note: 'Groceries:\nmilk\neggs\nbread',
        change: 'put bread first on the list',
        expect: { contains: ['bread', 'milk', 'eggs'], indexBefore: ['bread', 'milk'] },
    },
    {
        id: 'edit-replace-list',
        note: 'Groceries:\nmilk\neggs',
        change: 'replace the list with bread and butter',
        expect: { contains: ['bread', 'butter'], excludes: ['milk', 'eggs'] },
    },
    {
        id: 'edit-quantity',
        note: 'Groceries:\nmilk\neggs',
        change: 'actually get two litres of milk',
        expect: { contains: ['milk', 'litre'] },
    },
    {
        id: 'edit-negation',
        note: 'Groceries:\nmilk\neggs',
        change: "don't get eggs",
        expect: { contains: ['milk'], excludes: ['eggs'] },
    },
    {
        id: 'edit-prose-and-list',
        note: 'Remember to book the hall for the party.\nInvites: Sam, Alex',
        change: 'add Priya to the invites',
        expect: { contains: ['hall', 'sam', 'alex', 'priya'] },
    },
    {
        id: 'edit-multi-add',
        note: 'Groceries:\nmilk',
        change: 'add carrots, celery, and bread',
        expect: { contains: ['milk', 'carrots', 'celery', 'bread'] },
    },
    {
        id: 'edit-ordinal',
        note: 'Groceries:\nmilk\neggs\nbread',
        change: 'change the second item to oat milk',
        expect: { contains: ['oat milk', 'milk', 'bread'], excludes: ['eggs'] },
    },
    {
        id: 'edit-preserve-structure',
        note: 'Call: dentist\nWhen: Tuesday 10am',
        change: 'make it Wednesday 11am',
        expect: { contains: ['dentist', 'wednesday', '11'], excludes: ['tuesday', '10am'] },
    },
    {
        id: 'edit-minimal-polish-off',
        note: 'uhh milk and eggs',
        change: 'add bread',
        polish: false,
        expect: { contains: ['uhh', 'milk', 'eggs', 'bread'] },
    },
    {
        id: 'edit-no-invention',
        note: 'Groceries:\nmilk',
        change: 'add carrots',
        expect: { contains: ['milk', 'carrots'], excludes: ['bread', 'cheese', 'wine'] },
    },
    {
        id: 'edit-change-with-reference',
        note: 'Shopping:\nmilk\neggs',
        change: 'add carrots to the shopping thing',
        expect: { contains: ['carrots', 'milk', 'eggs'], excludes: ['shopping thing'] },
    },
    {
        id: 'edit-change-with-reference-2',
        note: 'Groceries:\nmilk\neggs',
        change: 'put bread in the thing with the milk',
        expect: { contains: ['bread', 'milk', 'eggs'], excludes: ['thing with'] },
    },
    {
        id: 'edit-near-max-note',
        note: NEAR_MAX_NOTE,
        change: 'add the plumber appointment on Thursday at 2pm and keep everything else',
        expect: {
            contains: ['plumber', 'thursday', 'item 01', 'item 36'],
            minChars: 1600,
        },
    },
    {
        id: 'edit-long-note',
        note: 'Trip packing list:\npassport\ncharger\nsocks\nshirts\n toothbrush\n' +
            'phone\nheadphones\nbook\nsnacks\nwater bottle\nsun cream\nhat',
        change: 'add the plumber appointment on Thursday and keep everything else',
        expect: { contains: ['plumber', 'thursday', 'passport', 'toothbrush', 'water bottle'] },
    },
];

export const ROUTER = [
    {
        id: 'route-save',
        prompt: 'make a note that I want pizza for dinner',
        tool: 'save_note',
        args: { content: ['pizza'] },
    },
    {
        id: 'route-remember',
        prompt: 'remember that the spare key is under the mat',
        tool: 'save_note',
        args: { content: ['spare key'] },
    },
    {
        id: 'route-create-shopping-list',
        prompt: 'I need to make a shopping list to remind me to buy some salsa later.',
        tool: 'save_note',
        prior: [
            { role: 'user', content: 'Translate the phrase Give Me That Thing into traditional Chinese' },
            { role: 'assistant', content: '把那個東西給我 (Bǎ nàge dōngxī gěi wǒ).' },
            { role: 'user', content: 'Set a timer for one minute and thirty seconds.' },
            { role: 'assistant', content: 'Timer set for 1 minute 30 seconds.' },
        ],
        args: { content: ['salsa'] },
    },
    {
        id: 'route-save-that',
        prompt: 'Could you save that information to a note?',
        tool: 'save_note',
        prior: [
            { role: 'user', content: 'Who does the voice for the Chief in the Dogman movie?' },
            { role: 'assistant', content: 'Lil Rel Howery provides the voice for the Chief in the Dog Man movie.' },
        ],
        args: { content: ['Lil Rel Howery'] },
    },
    {
        id: 'route-append',
        prompt: 'add carrots to my grocery list',
        tool: 'update_note',
        args: { find: ['grocery'], change: ['carrot'] },
    },
    {
        id: 'route-remove',
        prompt: 'remove celery from my grocery note',
        tool: 'update_note',
        args: { find: ['grocery'], change: ['celery'] },
    },
    {
        id: 'route-add-and-remove',
        prompt: 'add carrots and remove celery from my grocery list',
        tool: 'update_note',
        args: { find: ['grocery'], change: ['carrot', 'celery'] },
    },
    {
        id: 'route-read',
        prompt: "what's on my grocery list?",
        tool: 'get_notes',
        args: { find: ['grocery'] },
    },
    {
        id: 'route-delete',
        prompt: 'delete my grocery note',
        tool: 'delete_note',
        args: { find: ['grocery'] },
    },
    {
        id: 'route-undo',
        prompt: 'undo that last change',
        tool: 'undo_note_change',
        args: {},
    },

    // Deliberately loose references. These check that the extractor keeps the
    // content words and that the deterministic matcher can still reach the
    // fixture note through the extracted reference.
    {
        id: 'route-weird-shopping-thing',
        prompt: 'add carrots to the shopping thing',
        tool: 'update_note',
        note: 'Shopping:\nmilk\neggs',
        args: { find: ['shopping'], change: ['carrot'] },
    },
    {
        id: 'route-shopping-list',
        prompt: 'add carrots to my shopping list',
        tool: 'update_note',
        note: 'Groceries:\nmilk\neggs',
        args: { find: ['shop'], change: ['carrot'] },
    },
    {
        id: 'route-food-shop',
        prompt: 'put bread on my list for the food shop',
        tool: 'update_note',
        note: 'Groceries:\nmilk\neggs',
        args: { find: ['food'], change: ['bread'] },
    },
    {
        id: 'route-weird-milk-thing',
        prompt: 'put bread in the thing with the milk',
        tool: 'update_note',
        note: 'Groceries:\nmilk\neggs',
        args: { find: ['milk'], change: ['bread'] },
    },
    {
        id: 'route-weird-car-question',
        prompt: 'what did I write about the car thing?',
        tool: 'get_notes',
        note: 'Car service: oil change Friday',
        args: { find: ['car'] },
    },
    {
        id: 'route-weird-delete-trip',
        prompt: 'delete the note about the trip',
        tool: 'delete_note',
        note: 'Trip packing list:\npassport\ncharger',
        args: { find: ['trip'] },
    },
    {
        id: 'route-weird-undo-car',
        prompt: 'undo what you just did to the car note',
        tool: 'undo_note_change',
        note: 'Car service: oil change Friday',
        args: { find: ['car'] },
    },
    {
        id: 'route-weird-remember-plants',
        prompt: 'remember to water the plants',
        tool: 'save_note',
        args: { content: ['water'] },
    },
];

/**
 * SCENARIOS: multi-turn notes conversations for the end-to-end harness.
 *
 * These are the production agent loop, not isolated prompts. Each scenario
 * shares one history and one notes store, and the report shows every Clef,
 * Clairic, tool and chat step. `expect` is checked against the final notes:
 *   noteCount      exact number of notes
 *   title          words that must appear in the combined titles
 *   items          items that must be present
 *   missingItems   items that must not be present
 *   textContains   words present anywhere in title, content or items
 *   lastReply      words the final reply must contain
 */
export const SCENARIOS = [
    {
        id: 'notes-append-that',
        turns: [
            'make a note to buy milk and eggs',
            'add bread to that note',
        ],
        expect: { noteCount: 1, items: ['milk', 'eggs', 'bread'] },
    },
    {
        id: 'notes-append-named',
        turns: [
            'make a grocery list with milk and eggs',
            'add carrots to my grocery list',
        ],
        expect: { noteCount: 1, title: ['grocer'], items: ['milk', 'eggs', 'carrots'] },
    },
    {
        id: 'notes-append-no-reference',
        turns: [
            'make a note to buy milk and eggs',
            'add bread',
        ],
        expect: { noteCount: 1, items: ['milk', 'eggs', 'bread'] },
    },
    {
        id: 'notes-remove-item',
        turns: [
            'make a grocery list with milk, eggs, and celery',
            'remove celery from my grocery list',
        ],
        expect: {
            noteCount: 1,
            title: ['grocer'],
            items: ['milk', 'eggs'],
            missingItems: ['celery'],
        },
    },
    {
        id: 'notes-add-and-remove',
        turns: [
            'make a grocery list with milk, eggs, and celery',
            'add carrots and remove celery',
        ],
        expect: {
            noteCount: 1,
            items: ['milk', 'eggs', 'carrots'],
            missingItems: ['celery'],
        },
    },
    {
        id: 'notes-prose-add',
        turns: [
            'make a note that I want pizza for dinner',
            'also add garlic bread',
        ],
        expect: { noteCount: 1, textContains: ['pizza', 'garlic bread'] },
    },
    {
        id: 'notes-named-among-several',
        turns: [
            'make a grocery list with milk',
            'make a note that the car needs an oil change',
            'add eggs to my grocery list',
        ],
        expect: {
            noteCount: 2,
            title: ['grocer', 'car'],
            items: ['milk', 'eggs'],
        },
    },
    {
        id: 'notes-read',
        turns: [
            'make a grocery list with milk and eggs',
            "what's on my grocery list?",
        ],
        expect: { noteCount: 1, lastReply: ['milk', 'eggs'] },
    },
    {
        id: 'notes-undo',
        turns: [
            'make a grocery list with milk',
            'add eggs',
            'undo that last change',
        ],
        expect: { noteCount: 1, items: ['milk'], missingItems: ['eggs'] },
    },
    {
        id: 'notes-delete-all',
        turns: [
            'make a note that I want pizza for dinner',
            'make a note that the car needs an oil change',
            'delete all of them',
        ],
        expect: { noteCount: 0, lastReplyKind: 'deleted' },
    },
];
