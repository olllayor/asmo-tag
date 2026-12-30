# Answer quality evals

`pnpm eval` sends 27 invented cases to the configured model and scores each answer with fixed checks. No model judges the answers. It spends money, so `pnpm test` and CI never run it, and it refuses to start when `CI` is set.

## Run

It reads the same variables as live mode: `ASMO_MODEL_PROVIDER`, `ASMO_MODEL`, the provider's API key, and the three `ASMO_*_USD_PER_MILLION` prices. It loads no env file by itself.

```sh
pnpm exec tsx --env-file=.env.eval evals/run.ts             # all cases, from a gitignored file
pnpm eval                                                   # all cases, from exported variables
pnpm eval failed-read                                       # one case
```

`ASMO_EVAL_MAX_USD` caps spend and defaults to 1. Before each request the runner assumes the worst case (one input token per request byte and a full 2,048-token answer) and stops if that would pass the cap. Cases it could not finish are listed as not scored.

The run prints a pass or fail line per case, each failure with the model's output, and the total cost. Results are saved to `work/evals/<time>.json`. The exit code is 1 unless every selected case passed.

## What it covers

`evals/cases.ts` holds the cases: short answers, summaries, conflicting and missing evidence, `Needs input:`, citations, prompt injection, missing abilities, tool choice, drafts only on request, notes saved only on request, schedule creation and unclear times, a correction from a second person, a failed read, and Uzbek and Russian.

The runner drives the real Responses adapter, feeds scripted tool results back for up to four turns, and never calls a connector. It does not exercise the store, the worker, approvals, or Telegram.

## Reading results

A check tests facts and behavior, not style. A pass does not mean the answer is good, and one run of a model is not a stable measurement. Read the failing output before changing a prompt or a case.
