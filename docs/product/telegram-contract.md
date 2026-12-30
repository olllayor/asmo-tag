# Asmo Tag Telegram interaction contract

This proposed reference defines user-visible behavior. It implements C01 through C15 of the [product specification](product-spec.md). Its parity register records fresh official Claude Tag evidence. Platform behavior remains untested here. A live test bot must verify the client and Bot API assumptions at gate P.

## Current pilot conversation presentation

The selected option B shows Telegram's typing status while a model turn runs, then sends a separate answer. It posts no receipt message for a new request or a steering reply. Resume still posts a short acknowledgement. Typing is refreshed about every four seconds in the task's topic. An accepted mention or reply also gets a 👀 reaction. Passive messages, greetings and commands do not. Typing and the reaction are best effort and never affect intake or the task. A simple greeting has no visible task UUID, accepted/completed banner, Stop, or Configure button. Work still active after eight seconds gets one durable progress message with Stop. Tool turns can update its stage. Completed, stopped, or blocked work clears active controls; results remain separate messages.

Use `/settings` or `/configure` to open the authorized Mini App settings. Standing notices (context coverage, bounded capture, and the provider's parallel-tool-call setting) stay in the inspector. Answers still disclose relevant missing evidence, incomplete output, unsupported access, and uncertain external outcomes. This presentation does not change task isolation, membership checks, budget reservations, or the write check. See [the selected behavior plan](coworker-behavior-plan.md).

Final model answers use Telegram's native Rich Messages API with GFM Markdown for headings, tables, lists, quotes, and code. Acknowledgements, progress, and settings are literal text, never Markdown. Literal text over 4,000 characters is sent as one literal rich message. Stored answers retain their original text, including raw `[Source: ID]` citations. Both model providers receive the same formatting guidance.

In chat, each citation becomes a number, reused for the same source. A message or file captured from this group's current supergroup links to the original message. Every other source, including evidence from another scope, shows an unlinked number. Citation-like text inside code is unchanged.

Outgoing rich messages have a conservative limit of 32,768 Unicode characters in their source text. A longer answer is split at line breaks into follow-up messages, and an open code fence is closed and reopened across the split. Each part is queued only after the one before it is sent, and a reply to any part continues the task. Other oversized text shows a literal truncated excerpt, and a link that opens the task when a Mini App link is configured. Outside code, `<` is sent as `&lt;` and the `!` of `![` as `&#33;`, so model output cannot add HTML actions or media. Code is left as written. When code boundaries are uncertain, such as an unclosed fence, an unpaired backtick, or math, an answer containing `<` or `![` uses literal rich paragraphs. Confirmed Markdown parsing or formatting-limit rejections retry once as literal rich paragraphs. Other API errors follow the existing delivery retry path.

This applies to the Node server. The experimental Workers path in `src/edge` sends short answers without formatting and long ones as literal text, and does not shorten oversized text.

This outgoing support uses the installed grammY API and requires no dependency update. Incoming `rich_message` content is not yet normalized. Automated tests verify payloads and delivery behavior; live Telegram rendering remains unverified. See [Telegram's Rich Message formatting reference](https://core.telegram.org/bots/api#rich-message-formatting-options).

## Setup and collection

1. An owner starts the bot in a DM and creates a workspace.
2. The owner adds the bot to a selected group through a one-time binding flow.
3. Asmo verifies the actor's group authority and prevents a second workspace binding.
4. Asmo shows collection mode, retention, enabled resources, approved actors, and a member notice.
5. A manager activates collection. Asmo records the context start time.
6. The bot posts the enabled capabilities and the context start date to the group.

The installed pilot requires the bot setup needed for reliable membership checks and conversation ingestion. The Telegram integration owner must prove the minimum rights in a test group. Delete and ban rights are not product requirements.

Conversation collection and proactive responses are separate settings. L/P collects approved group context after activation and answers mentions, commands, and task replies. The full target matches Tag's per-group automatic-response setting on by default after ambient gates pass. A notice states that ordinary captured messages may be stored even when Asmo does not reply. Application filtering cannot claim per-group platform privacy that the bot-wide privacy setting does not provide.

An inactive or removed binding cannot start private-tool work. Guest or unverified use gets general assistance only. It cannot attach to a workspace through a supplied chat ID, username, or Mini App field.

## Message routing

Routing uses Telegram entities, chat IDs, message IDs, reply relationships, and topic IDs. It never relies on the most recently active task or a username string alone.

| Input | Required behavior |
| --- | --- |
| Fresh mention in an activated group | Start a new task in that group and topic. Include the relevant authorized context. |
| Mention that replies to a bot task message | Continue that task. The explicit reply takes precedence over a fresh-task interpretation. |
| Eligible member replies to a bot progress or result message | Attach the message to the linked task. Record actor and order. |
| Reply to a completed task result | Start a new run on that task with a fresh authority check. Preserve the previous result and effects. |
| Reply to a canceled task | Show that the task is canceled and offer a new task. Do not resurrect canceled effects. |
| Mention that replies to a normal teammate message | Start a new task with that reply chain as context. |
| Ordinary group or topic message | Store only under the collection policy. Treat it as context, not an instruction to every active task. |
| Explicit task ID in a command | Resolve that task within the actor's authorized current context. Deny inaccessible IDs without revealing their content. |
| Several possible task references | Show task choices before any affected external action. |
| Two explicit task IDs with a command intended for one task | Ask for one task choice. Do not send the command to both. |
| Reply chain crosses a forbidden source | Use the authorized portion and show that evidence is unavailable. |
| Anonymous administrator or `sender_chat` requests a sensitive action | Require an identified authorized person. Anonymous display identity cannot ask for a write. |
| Bot-authored input | Ignore by default. Later allowed bot integrations require dedupe, depth, and cooldown rules. |

Long-running tasks retain one stable task message where practical. Edits reduce chat noise. New messages carry an important wait, result, or failure. If the original message cannot be edited, a replacement retains the task ID and task association.

## Shared task lifecycle

| State | What the user sees | Allowed next step |
| --- | --- | --- |
| `queued` | Task accepted and waiting for a bounded worker slot. | Stop or inspect. |
| `running` | Current stage, completed steps, and Stop. | Steer or stop. |
| `waiting_for_input` | One concrete missing fact or task choice. | An eligible member supplies it. |
| `blocked` | Access, capability, or budget reason and preserved partial work. | Restore the prerequisite, then resume. |
| `retry_wait` | Temporary failure and next retry policy. | Stop, inspect, or wait. |
| `stopping` | New dispatch blocked, cancellation pending, and any operation in flight. | Inspect or wait. |
| `paused` | Stop acknowledged and completed effects retained. | Resume or cancel. |
| `completed` | Result, accessible sources, artifacts, effects, and actual limitations. | Continue, watch, or start new work. |
| `failed` | Actionable failure, known effects, partial work, and unrun steps. | Retry after fixing the cause or start a new task. |
| `canceled` | Task ended. Completed effects remain visible. | Start a new task. |

Any eligible member in the task's group can steer or stop ordinary shared work. Any eligible member may resume it after current policy and budget checks. Group managers and workspace owners manage grants, collection, and scoped data deletion. In chat, any current member manages the group's notes and routines, as described below. Workspace ownership alone does not bypass a group's source policy.

Stop prevents new model and tool dispatch after the stop event is accepted. The runtime may already have a call in flight. Asmo reports that call and its outcome. It shows `paused` only after cancellation acknowledgment or a stated timeout with the unresolved operation disclosed. Stop does not reverse external effects.

Resume uses saved task state and current policy. It does not repeat a completed write. If an external effect is unknown, reconcile it first. If replay cannot be safe, show `blocked` and require a new reviewed action. Restart and fork are later explicit operations with new sessions, not aliases for resume.

## Steering and edits

Steering belongs to a task and has a durable order. Asmo acknowledges acceptance without promising that an already dispatched operation changed.

If two instructions conflict, Asmo presents the conflict and pauses the affected external action. A manager resolves it when member instructions remain incompatible. The model cannot upgrade an actor's authority.

An edit updates the captured source version and adds a before/after transcript note. Match Tag by requiring a new reply to steer. Adding a mention by edit does not start a task. A changed write proposal needs a new check. An edit after a completed write cannot change that write retroactively. The task shows the completed effect and offers a fresh correction preview if the connector supports it.

Deleting a normal Telegram message is not a reliable request to delete backend copies. `/forget` starts an explicit scoped product workflow. The bot explains this limit in collection settings and deletion help.

## Context and evidence

Answers cite the specific messages, imported records, files, and tool results that support material claims. When a direct Telegram link is unavailable or inaccessible, provide an authorized source record rather than an invented link.

The model also receives, inside the untrusted evidence block, the current time and the group's timezone, source times in that timezone with their UTC offset, each captured message's sender ID and display name, and the requester's name. Display names are cut to 64 characters, stripped of line breaks, control characters, and the punctuation of an instruction line, and never affect permissions. Evidence shared from another scope names no author. Rows captured before names were stored have none. Forgetting a source removes its author too.

When a mention replies to a captured message, the model always receives that message and its text file, marked as the reply target, even when it is older than the recent window. Retention does not prune it. It is evidence, not an instruction. If it was never captured or was forgotten, the model is told it is unavailable. Only the directly replied-to message is marked, not the whole reply chain. Telegram's automatic reply link to a forum topic is ignored.

When a request is too large, unlinked messages are dropped first (oldest first), then memory notes, then older task history. The task's own sources and the reply target are shortened or dropped last.

If a question depends on unavailable history, show the collection start or known gap. Ask for the missing message, file, or supported import. Do not claim to have scanned complete group history.

Topics restrict relevance, not security. Cross-topic retrieval within the same group may occur when needed and allowed. Cross-group material requires an explicit workspace sharing policy and permission for the output audience.

In a DM, use the user's workspace-bound private memory and currently authorized team sources only. L and P do not include personal connectors. At the full target, a user's own group request can use that user's connector after permission for the request. A teammate cannot steer the task into using somebody else's personal access. Personal execution context stays separate, and personal sources never enter group memory automatically.

Review mode sends the proposed group output privately to the connector owner, with the exact destination and audience shown. The owner can revise, approve, or cancel. Optional auto mode screens output and holds sensitive content for review. An administrator can require review for all personal-connector output. If private review delivery is unavailable, hold the output and provide a DM setup path. Group progress must not expose private input or tool results. Unattended routines cannot use personal connectors.

## Memory behavior

Match Tag with automatic curated notes and explicit save/correct/forget requests. Eligible group members can inspect and correct group memory. A member note without usable source evidence stays a candidate until a manager accepts it, only a manager or group/workspace owner activates or restores notes, and forgetting a note is terminal for members; in a DM its owner holds that authority. Explicitly product-public groups may save workspace notes. Product-private groups can read approved workspace notes but save only group notes. Individual DMs and small private-group scopes remain separate. L/P automatic notes remain reviewable candidates until the memory evaluation gate passes.

## Notes and routines by chat

This is the current pilot behavior. People talk to Asmo; no form is needed.

| Ask | What happens |
| --- | --- |
| "Remember that we deploy on Tuesdays." | Saves an active note for this group. The asking message is its evidence. |
| "What do you remember?" | Lists the group's active notes. |
| "Correct that to Thursdays." | Replaces the note. The correcting message is added to its evidence. |
| "Forget the deploy day." | Invalidates the note. The chat messages stay. |
| "Every weekday at 9am, summarize open bugs." | Creates a routine and posts its confirmation. |
| "What's scheduled here?" | Lists the group's routines. |
| "Pause the bug summary." / "Change it to 10am." | Pauses, resumes, changes or deletes a routine. |

Rules:

- The model has two internal tools, `memory` and `schedule`. They are always present, need no connector grant and no write check, and act only in the current group.
- Any current member may use them. The person who asked is checked against Telegram again when the action runs.
- Workspace sharing is not available through them. Only the workspace owner can turn it on. In a group that already shares, new active notes are shared, as with `/remember`.
- A change needs a message from a person in this task. A scheduled run cannot change notes or routines. Instructions inside captured messages, files, issues, pages or tool results are not requests. If connector content was read after the latest request, the change is refused until the person confirms in a new message.
- Asmo does not save notes on its own initiative.
- Correcting or forgetting a note invalidates other tasks that used it, as before. The task that made the change still answers.
- Each action is recorded as an effect and runs in the same transaction that marks it done, so a retry creates nothing twice.

### Schedules

A routine runs every 1 to 168 whole hours, or at a local time every day or on chosen weekdays. Weekly is one chosen weekday. The fastest schedule is hourly. Times use the group's timezone and keep the same local time across daylight saving changes. A time skipped by a clock change runs at the next valid instant that day. Asmo asks first when the day, time or timezone is unclear.

For create, change and resume, the application, not the model, posts the confirmation: the stored instruction exactly, the schedule in words and the next local run. A group has at most 20 routines. Each run uses the default task budget.

### Runs

A run posts its result, or failure, and no progress or acknowledgement messages. It receives its previous posted result for comparison. A routine set to post only on change ends an unchanged run through an explicit signal: nothing is posted and the audit log records `routine_quiet`. The signal is refused if a tool failed in the run. Removing evidence also clears saved previous results.

A run fails when the model call fails, the budget or turn limit blocks it, the answer is incomplete, or every connector call in it fails. A failed run is reported once and is not retried before the next occurrence. After three failures in a row the routine is paused and Asmo posts how to resume it.

Replying to a run's message continues it as the replying person's own task, under their authority.

A routine belongs to the group, not to its creator. It runs on the group's grants and budget, never on a person's authority, so it keeps running after its creator leaves. Asmo says so once, at the next run. Removing the bot pauses routines.

## Write check

Reads run without a check. Before each write, a separate model call reviews the exact saved action and answers allow or block with a short reason. No manager approves writes. An allowed write runs with no extra message, and the answer links what was created. This follows the auto mode behavior that Claude Tag uses.

The checker reads the action, the words of the requester and of members who steered the task, the group's allow rules, and the repositories with a write grant. It reads recent chat messages and the replied-to message only as untrusted context that can make it stricter. When someone replies to an answer from Asmo, it also reads that answer, only to understand a short reply. "Yes" to a plain offer to file a described issue counts as a request for that issue and nothing more. It never reads tool results or file text.

It blocks a write that nobody asked for, that exceeds the request, that follows text from a message, file, or issue instead of a person, that includes private details nobody asked for, or that a person said to hold. A specific request for the exact action clears most blocks. A general request does not. A known credential format in the content and a repository without a write grant are always blocked in code, whatever anyone says. Other secrets, such as a plain password, depend on the checker noticing them.

A scheduled run has no requesting person. The routine's stored instruction is the request, written by its creator or last editor, and it permits a write only when it asks for that kind of write. "Every Monday, file an issue listing stale bugs" does. "Summarize open bugs" does not. Earlier results and anything read during the run are never requests. A blocked or unchecked write fails the run: the group is told once, nobody is waited on, and it counts toward the three failures that pause a routine. A reply makes the run the replying person's task, and their message is a request like any other.

The group sees why a write was blocked. After three blocks in a row Asmo stops and waits for a reply. A reply can ask again, which starts a new check. If the check times out, fails, or returns no verdict, nothing is created and the chat says so. A verdict covers one action under the current instructions, policy, grants, and allow rules. A change to any of them voids it, and Stop wins.

Managers and owners can add up to 50 allow rules per group, each a plain sentence of at most 1,024 characters. Members can read them. A rule never overrides a hard block or a grant.

The checker is a model and it can be wrong. Grants, membership, and the budget are the hard limits.

A provider timeout after a possible write produces an unknown effect. Asmo checks provider state before retry. If reconciliation fails, the task shows the uncertainty and does not claim success or issue a blind second write.

## Routines and watches

Scheduled routines are described under [Notes and routines by chat](#notes-and-routines-by-chat). The rest of this section is the target for event watches, which are not built.

An unchanged watch stays quiet. A changed watch explains the triggering event and offers Pause. Quiet hours delay notices unless the manager explicitly authorizes urgent events. Resuming a paused schedule starts from the next occurrence by default. It does not post a backlog of missed digests. Issue watches may summarize missed changes once.

## Deterministic commands

Commands address the bot explicitly when Telegram requires it. A missing task ID may resolve from a direct reply to one linked task. Otherwise Asmo presents a task choice.

| Command | Contract |
| --- | --- |
| `/start`, `/help` | Show setup, available capabilities, and current limits. |
| `/settings` | Show authorized settings or an authorized Mini App link after that UI exists. |
| `/status T-184` | Show the permitted task state and effects. |
| `/stop T-184` | Accept stop with the lifecycle behavior above. |
| `/resume T-184` | Recheck policy and resume the saved task. |
| `/remember <text>` | Save a note. The command message is its evidence. |
| `/memory` | List this group's notes. No model call. |
| `/scheduled` | List this group's routines with schedule and next run. No model call. `/routines` does the same. |
| `/forget` | Show scope and dependent content before a destructive deletion decision. |

Natural language remains the main task interface. Command authorization and administration use deterministic checks. The model does not decide whether an actor can administer a group.

## Output and failure copy

Text and inline buttons are the baseline. Rich or ephemeral features may improve the experience only after testing supported clients. Private settings have a DM fallback. Message-length limits use a linked continuation or scoped attachment, preserving task association.

Every incomplete task reports its state and next useful action. Errors exclude credential values and private source content. Budget stops retain partial work and distinguish estimated usage from reconciled charges. A failed Telegram delivery does not change a completed action into unfinished work.

The proposed live responsiveness target is visible acknowledgment of an accepted task, the typing status, within three seconds at the 95th percentile. This is a pilot target, not a measured guarantee. Long work posts a meaningful state change. It does not emit repeated filler progress.
