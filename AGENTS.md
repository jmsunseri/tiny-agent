# Agent notes

## Regex requires individual approval

- Do not add or change a regular expression without Justin's explicit
  approval of that specific regex, obtained in advance.
- For each proposed regex, state individually: what it matches, why a
  non-regex alternative (structured data, a parser, `Number()`, string
  methods, or the model) is insufficient, and its behaviour for
  non-English input.
- This app is internationalized: language understanding belongs to
  Clef/Clairic and the chat model. Deterministic code must be
  language-neutral (numbers, dates, structured fields) or bail out to the
  model. English word patterns on user text — including number formats
  such as thousands separators and decimal commas, which differ by
  locale — are presumed wrong until justified.
- Existing regexes in the tree are legacy exceptions, not precedent for
  new ones.
