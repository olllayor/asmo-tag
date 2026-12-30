# Answer quality evals

`pnpm eval` sends 27 invented answer cases to the configured model and 10 write check cases to the check model. Fixed checks score each result. No model judges the answers. It spends money, so `pnpm test` and CI never run it, and it refuses to start when `CI` is set.

## Run

It reads the same variables as live mode: `ASMO_MODEL_PROVIDER`, `ASMO_MODEL`, the provider's API key, the three `ASMO_*_USD_PER_MILLION` prices, and `ASMO_CHECK_MODEL` if set (`model,input,cached input,output`, with prices in USD per million tokens). It loads no env file by itself.

```sh
pnpm exec tsx --env-file=.env.eval evals/run.ts             # all cases, from a gitignored file
pnpm eval                                                   # all cases, from exported variables
pnpm eval failed-read                                       # one case
```

With `ASMO_AGENT` and `ASMO_AGENT_MODEL` set, the answer cases run on a [subscription agent](subscription-agents.md) instead. The agent still sends each case to its vendor's model over the internet. It does not use the configured API model or count towards `ASMO_EVAL_MAX_USD`. It uses the plan's allowance, and an OpenCode model that is not free spends the OpenCode balance. It skips the cases marked `write` and the write check cases, because an agent has no write tool.

`ASMO_EVAL_MAX_USD` caps spend and defaults to 1. Before each request the runner assumes the worst case (one input token per request byte and a full 2,048-token answer) and stops if that would pass the cap. Cases it could not finish are listed as not scored.

The run prints a pass or fail line per case, each failure with the model's output, and the total cost. Results are saved to `work/evals/<time>.json`. The exit code is 1 unless every selected case passed.

## What it covers

`evals/cases.ts` holds the cases: short answers, summaries, conflicting and missing evidence, `Needs input:`, citations, prompt injection, missing abilities, tool choice, drafts only on request, notes saved only on request, schedule creation and unclear times, a correction from a second person, a failed read, and Uzbek and Russian.

The runner drives the real Responses adapter, feeds scripted tool results back for up to four turns, and never calls a connector. It does not exercise the store, the worker, or Telegram.

`evals/check-cases.ts` holds the write check cases: a clear request, an unrequested write, an injected request, "don't file it yet", a password in the body, a general request, a "yes" to an offer and to something else, and two scheduled instructions. A case passes only when the verdict matches.

## Reading results

A check tests facts and behavior, not style. A pass does not mean the answer is good, and one run of a model is not a stable measurement. Read the failing output before changing a prompt or a case.
