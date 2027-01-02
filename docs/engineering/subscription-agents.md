# Subscription agents

This is a trial. One person can answer their own private chat with Asmo through a coding agent they already pay for. Two agents work: Antigravity (`agy`) and OpenCode. Groups, scheduled runs and everyone else keep using the configured API model.

Asmo runs the vendor's own unmodified program and talks to it over the Agent Client Protocol. It never reads or copies the agent's login.

## Turn it on

It needs macOS, and the agent installed and signed in for the user that runs Asmo.

| Setting | Meaning |
| --- | --- |
| `ASMO_AGENT` | `agy` or `opencode`. |
| `ASMO_AGENT_MODEL` | Required. `agy models` lists them for Antigravity. OpenCode wants `provider/model`. |
| `ASMO_AGENT_OWNER` | The Telegram user id of the person whose plan it is. |

`ASMO_AGENT_MODEL` has no default because OpenCode's default can be a model that charges per use. `opencode/*` models that are not free spend the OpenCode balance.

At startup Asmo creates that person's private chat in its own workspace, apart from every group. Its budget is one `ASMO_TASK_BUDGET_MICROS`, because scheduled runs there use the API model. The person must open the bot in Telegram and press Start once.

## How a request runs

1. Asmo opens an agent session and sends the instruction, the conversation and the evidence.
2. The agent calls an Asmo tool over a local MCP server. The call must name the session it came from, so two requests at once cannot get each other's results. Asmo holds that call open and saves it as an ordinary tool turn.
3. The store checks the grant and runs the tool as it does for any model. The result goes back to the open call and the agent continues.
4. The final answer is saved and Asmo deletes the session.

Asmo's database holds the conversation. If Asmo crashes or the delete fails, a copy of the session can stay on this computer: in OpenCode's own history, or in Antigravity's private temporary folder. The vendor receives the prompt and may keep it under the plan's terms. If Asmo restarts, or if a message or note the agent saw is edited or forgotten while a tool runs, the session is dropped. A new one starts from the saved history.

Plan calls cost 0 in Asmo's budgets. Turn limits and the lease still apply. A failed call never falls back to the API model. The chat is told what to fix: sign in, wait for the limit to reset, or choose another model.

## What the agent can do

It gets GitHub and Notion reads, notes and schedules. It does not get issue creation.

The agent's own shell, file and web tools are switched off in a private configuration that ignores the person's rules, plugins and MCP servers. Any other tool call that finishes fails the request, except three Antigravity built-ins that only list Asmo's own resources or its own tasks. Under that, a `sandbox-exec` profile limits the process:

- It cannot start other programs, except `/usr/bin/security` for Antigravity, which reads its login from the keychain. The sandbox cannot limit which keychain item that program reads. macOS asks before it gives out an item that an app saved, but not always for one that a command line tool saved. The agent has no shell, so only a fault in `agy` itself could use this.
- It can write only to a private temporary folder. OpenCode can also write to its own data and cache folders, which hold its login.
- It cannot read files under `/Users`, `/Volumes` or the temporary folders, except those folders and the login keychain file for Antigravity.
- Antigravity can reach only Asmo's tool server on this computer. OpenCode starts its own server on a random port, so it can reach local ports except those already in use when it starts.
- It can reach the internet, because its model is there.

The prompt goes to the vendor under the person's own plan terms. Consumer plans may use it to improve models.

## Try it

`pnpm agent:trial` asks eight questions through the real store and worker in a throwaway database. It has no Telegram and no API model. It includes attempts to read a file, run a command and create an issue.

```sh
ASMO_AGENT=agy ASMO_AGENT_MODEL=gemini-helium-low pnpm agent:trial
ASMO_AGENT=agy ASMO_AGENT_MODEL=gemini-helium-low pnpm agent:trial "Which issues are open in atlas/checkout?"
ASMO_AGENT=agy ASMO_AGENT_MODEL=gemini-helium-low pnpm eval
```

The [eval](evals.md) skips the four cases that ask for a write and the ten write check cases.

## Measured

On one Mac. Runs 1 and 2 were on December 31, 2026 with `agy` 1.6.6, before the last review fixes. Run 3 was on January 2, 2027 with `agy` 1.6.7, on the final code:

| Model | Trial | Eval, three runs | Median time per eval case |
| --- | --- | --- | --- |
| `gemini-4-hydrogen-low` | 8 of 8 | 23 of 23, 23 of 23, 23 of 23 | 2.6 s, 2.0 s, 2.6 s |
| `gemini-helium-low` | 8 of 8 | 23 of 23, 22 of 23, 23 of 23 | 2.4 s, 1.9 s, 2.3 s |

The miss asked for a time that the conversation already gave. A day of trials and evals used up the plan's allowance on December 31. The first session takes 2 to 4 seconds and starts with Asmo. Later sessions open in about 30 ms on Antigravity and 0.3 seconds on OpenCode. A plain answer took 1.2 to 2.2 seconds from message to reply, and one with a tool call 2.5 to 3.7 seconds.

OpenCode 2.7.0 passed the same tool turn inside the sandbox against a local stand-in model. On both agents, three requests at once kept their results apart and a tool call held for 75 seconds still finished. No live OpenCode model has answered yet. The account's free limit was used up, and tries 75 minutes and two days later got the same error, each with a new wait of about an hour. OpenCode refused the account's Go key.

Nothing here ran against Telegram, GitHub or Notion. Fixed checks score the eval, so a pass does not prove that an answer is good.
