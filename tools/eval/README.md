# Evaluation tools

Model evaluation and question curation for Tiny Agent. These scripts call the
real Cloudflare and Brave APIs and reuse the app's own code:

- `src/pkjs/agent/models.js` for each model's reasoning controls and budget
- `src/pkjs/agent/tools/websearch.js` for the exact payload sent to synthesis
- `src/pkjs/agent/tools/index.js` and `router.js` for the router probe

So the harness cannot drift from production without a test failing or the
evaluation showing it.

## Credentials

Never stored in the repo. Resolution order:

1. `--config=<path>`
2. `TINY_AGENT_EVAL_CONFIG`
3. `BRAVE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`
4. `~/.config/tiny-agent/eval.json`

The config file is JSON:

```json
{
  "braveKey": "BSA...",
  "cloudflareAccountId": "0123456789abcdef0123456789abcdef",
  "cloudflareToken": "...",
  "model": "@cf/google/gemma-4-26b-a4b-it",
  "effort": "low",
  "repeats": 1,
  "paid": false
}
```

`model`, `effort`, `repeats` and `paid` are optional defaults; command-line
flags override them. Keep the file at mode 600 — the loader warns otherwise.

## Commands

```bash
npm run eval:dry      # Brave only: validate the key, size both payloads
npm run eval          # payload A/B, production synthesis effort (low), every question
npm run eval:pairs    # follow-up pairs: fast vs history shapes
npm run eval:analyze  # table of every report in tools/eval/out
npm run eval:router   # where the router sends each follow-up
npm run eval:multi    # where the router sends mixed-action prompts
npm run eval:preflight # one combined Clef call vs detect + router, same prompts
npm run eval:notes    # note cleanup, note updates, and note routing
npm run eval:catalog  # free, ZDR, Cloudflare-hosted models vs the registry
```

`npm run eval` defaults to the production synthesis effort, `low`. Use
`--effort=all` to run the none/low/high sweep manually.

Useful flags (all scripts accept `--config=`):

```bash
node tools/eval/run.mjs --effort=low --questions=q01,q08 --repeats=3
node tools/eval/run.mjs --model=@cf/zai-org/glm-5.3 --effort=all
node tools/eval/run.mjs --mode=pairs --model=@cf/deepseek-ai/deepseek-v4.1-flash-1017
node tools/eval/run.mjs --refresh          # refetch Brave instead of the cache
node tools/eval/notes.mjs --effort=low --only=edit-add-and-remove,edit-no-duplicate
```

## Evaluating notes

`notes.mjs` requires the app's own `cleanText` / `editText` / `router.decide`,
so it exercises the production prompts and validation rather than copies.
Cases live in `notes-cases.mjs`:

- `CLEAN` — raw dictations; checks fillers, false starts, mid-note corrections,
  spoken lists, names, numbers and language preservation.
- `EDIT` — an existing note plus an instruction; checks appends, removals,
  reorders, replacements, duplicates, quantities, negations and structure.
- `ROUTER` — note intents must reach the right tool, not chat, and Clairic
  must extract the note reference and the change from the request.

Assertions are structural (`contains`, `excludes`, line count, ordering), not
exact wording, because two good rewrites can differ. The Markdown report prints
every before/after pair for human review. It runs manually and spends neurons;
`--strict` makes failures exit non-zero.

Production uses effort `low` for cleanup and updates, which is also the default
here. `--effort=none` is still available for comparison, but DeepSeek at `none`
echoed a "no wait ... instead" correction instead of resolving it. The reply is
optimistic, so the extra background latency is not user-facing.

```bash
npm run eval:notes
npm run eval:notes -- --effort=none --model=@cf/google/gemma-4-26b-a4b-it
npm run eval:notes -- --only=clean-prose-correction,edit-add-and-remove --repeats=3
npm run eval:notes -- --dry
```

## Curating cases

Edit `cases.mjs`. It holds three lists:

- `QUESTIONS` — single-turn probes. `text` is searched (relative dates are
  anchored by `queryFor()`) and synthesised; `probe` is a note for whoever
  reads the report.
- `PAIRS` — follow-ups. Turn 1 is searched and answered, then turn 2 is
  searched separately. `search1`/`search2` are the resolved queries Clairic
  would produce, while `q2` is the raw follow-up that production puts in the
  synthesis "Question:" line. `expect` records what a correct answer needs.
- `MULTI` — mixed-action prompts for `eval:multi`. These check whether the
  router sends requests that need more than one tool to the `multi` path,
  which production rejects with "One thing at a time please."

Adding a case needs no other change. Reports and blind packets are named after
the model, effort, question count and repeat count.

## Monitoring the catalog

`npm run eval:catalog` fetches the Cloudflare model catalog, keeps the
Cloudflare-hosted, zero-data-retention, text-generation models, and checks each
model page for the free-tier notice and the deprecated badge. It then compares
that list with `models.js` and prints:

- **new free candidates** that are not in the registry,
- the registry with `ok`, `DEPRECATED <date>` or `PAID-ONLY` per model.

Pages are cached under `tools/eval/out/catalog`; pass `--refresh` after a
catalog change. `--json` dumps the parsed rows.

Models already tested and turned down go in `rejected.json` with a reason, so
the monitor stops suggesting them. Clef/Clairic (the router and extractor) and
LoRA adapters are excluded automatically.

## Output

Everything generated goes to `tools/eval/out/` (git-ignored):

- `brave-cache.json` — frozen Brave results, so A/B and shape comparisons see
  identical evidence and re-runs cost no search quota.
- `eval-report-*.json` — per-call tokens, latency, `finish_reason`, errors.
- `eval-blind-*.md` and `.key.json` — shuffled answers for scoring before
  unblinding.

Override the directory with `TINY_AGENT_EVAL_OUT`.

## Notes

- Workers AI rate-limits inference requests per minute. `run.mjs` backs off
  15s→480s on 429 and paces calls; without that, one limit event makes every
  later call fail in milliseconds and silently shrinks the sample. Check the
  `err` column in `analyze.mjs` before trusting a row.
- Prompt-token counts come from `usage.prompt_tokens` and are exact. Latency is
  a p50 over few samples and should be treated as indicative, not a benchmark.
- The `fast` shape in `--mode=pairs` is a control that reproduces the old
  history-less synthesis, so a difference between the shapes is attributable to
  the previous exchange and nothing else.
