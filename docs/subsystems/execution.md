# Execution

This page is the execution reference for the implementation: it follows an accepted Ticket through execution, delivery and recovery. It builds on the [Domain model](domain-model.md) and [Authorization](authorization.md), and the design it implements is [the design](../design.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready`, and the worker is not currently working | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting` and the worker is not currently working, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

The panel combines stored Reports with the Executor's current activity: an active turn or background work holding a worker slot takes precedence over `ready` and `waiting`. This applies to the overview, lists and filters, details, Thread tickets and search. It covers follow-up messages, CI notices and turns started directly in the Session, without waiting for another Report. A preview server left running after handoff holds no slot and does not make the Ticket working. This is a presentation rule only: it does not rewrite Reports, verification history, or the Ticket's open/ended lifecycle; model-facing cards without live activity retain their report-based state.

A `person` stage means the Ticket needs human input. Delivery failures, an open Attention, and a `blocked` or `failed` Report that still waits for a person retain priority even while a turn is active. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

A new message from a person that reaches the Ticket, by fan-out on one of its own Threads or by attachment, clears an open Attention: the person answered the question or superseded it, so the Ticket leaves `person / answer`, and an unsent question is withdrawn. A bot's or CI's message, and one read on a Thread the Ticket follows only for context, is no answer.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Acceptance binds it to one named local execution environment and an immutable configuration revision. Directories are created under that environment's root: the `default` environment defaults to `<stateDir>/work`, and another environment to `<stateDir>/work/<environment id>`.

The binding records the environment id and revision, selected integration Source ids, selection mode, originating Source, routing revision and optional reason. Configuration and resolved account facts are stored separately from the Ticket; neither stores credentials. Account facts are persisted once against the captured CLI references, not replaced by later Source settings. Execution validates observed identities against those saved facts and refuses a mismatch rather than adopting another account. The main Session has no ambient execution repository or Worker account.

The Router and owning Worker can read the saved selection audit through `ticket/<id>/execution`; it does not expose raw connection configuration or credentials. An attachment, resume, retry or restart keeps the same binding, directory and Session. Changes to environment configuration or Source routing apply to new Tickets only; there is no live migration. An explicitly disabled environment refuses execution, including resumed work and later Worker tool calls. This is a launch/tool admission check, not an OS kill switch for processes already running. Re-enabling it permits the old snapshot again; it does not upgrade that Ticket to the newest configuration.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work (including `apply_patch`, `web_fetch`, spawned and forked subagents, Agent Teams, document tools, read-only `cordis_inspect`, and built-in Computer Use on macOS and Windows) and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Spawned worker subagents use DeepSeek Harness's `standard` preset; forked subagents reuse KV cache under `dsh-superagent-worker`.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are stopped, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment launches, the bound snapshot's prepare command runs with `sh` in its execution root. It has ten minutes to finish. A durable prepared marker is written only after the command and directory checks succeed; directory existence by itself is not success. Without a prepare command, the host creates an empty Ticket directory, checks it and records success. On a later launch, a matching marker permits reuse only while the directory exists; the directory checks run again. If the directory is missing or the marker does not match, the host first removes the old marker and then runs preparation again. A failed re-preparation cannot make its partial directory look ready using an earlier marker.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries the same captured command again, even if the failed attempt left a directory. Make preparation retry-safe. Fixing an external prerequisite can unblock that retry; changing the saved command affects a new Ticket, not this one. A typical command uses `git worktree` to create a checkout.

Migration preserves old directory paths and grants one-time legacy adoption only when historical Assignments show that execution actually started or used the workspace. A matching directory then passes the git checks before the legacy flag is consumed into a normal prepared marker. A pending Ticket or one that failed before execution started does not earn adoption merely because a partial directory exists; its pinned prepare command must succeed. New Tickets never use an existence-only shortcut.

### Workspace retention

By default a Ticket's directory stays after the Ticket ends, so a person's later message can resume work in the same checkout. An environment whose `retentionHours` is set removes each ended Ticket's directory that many hours after the Ticket ended. The setting is read from current settings on every sweep, so it also applies to Tickets that ended before it was set; it is not part of the bound snapshot and changes no revision (see [Configuration](configuration.md#named-local-environments)).

The Executor sweeps a minute after start and then every ten minutes, removing at most 20 directories per sweep. While processing is paused or the host stops it does nothing, and while no environment sets `retentionHours` it reads no marker and touches no file. Its candidates are the Tickets with a preparation marker, which are the directories this host prepared and has not removed. A directory is removed only when all of these hold:

- the Ticket has ended, and its environment still exists and sets `retentionHours`, which have passed since the end;
- its marker is not a legacy marker from migration, and names the Ticket's own directory;
- no person's message waits to resume it;
- nothing of its worker runs: no launch or wake, no stop of background work, no shell job left to a person, no turn in its Session and no shell job of its Session;
- the directory is the entry named after the Ticket directly inside the bound snapshot's root, by path, and its parent resolves to the root's canonical path; a directory prepared since retention existed must also still resolve to the canonical path recorded at its preparation, so a root swapped for a symbolic link elsewhere is refused.

A removal never follows a symbolic link: a link in the directory's place is unlinked, and links inside it, such as one to a shared knowledge base, are removed themselves and never what they point to. A linked git worktree, whose `.git` is a file, is first removed with `git worktree remove --force` under the Ticket's pinned environment, so the repository forgets it; its branch stays. While that environment refuses execution, such as when it is disabled, a worktree waits for a later sweep; a plain directory does not need the environment and is removed anyway.

The directory goes first; then one transaction replaces the preparation marker with a record of the removal. A crash in between leaves a marker whose directory is missing, which both preparation and the next sweep treat as missing. A marker whose directory is already gone is cleared without a removal record. A directory that cannot be removed keeps its marker and is tried again on each sweep; after three failures in a row, the `workspaces` health entry reports it.

A person's message resumes the ended Ticket as usual. Its launch waits for a removal that is running, finds no marker and runs the pinned prepare command again, as for a missing directory. The worker's first message of the new Assignment then carries a `workspace_note` saying that the directory was prepared again and unpushed files are gone, and the removal record is cleared. A prepare command that cannot repeat, such as `git worktree add -b` for a branch that already exists, fails the resumed Ticket with its output, so enable retention only for environments whose prepare command is safe to run again. The Ticket page shows when the directory was removed until it is prepared again. Worker Sessions, revision state directories, branches and database records are not removed. The reasons for this design, and its cost, are in [the design note](../../.agents/notes/implemented/2026-12-29-workspace-retention.md).

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_ENVIRONMENT` | Executor | The id of the Ticket's bound environment |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Integration values come from the bound snapshot's selected Source instances and resolved accounts, not from current global settings. Only management saves can change environment profiles and Source execution selection; text sent to the main Session cannot change a captured shell command.

The same immutable subprocess overlay reaches preparation, actual Worker tools and nested subagents, including shell tools registered through a shared preset. It selects revision-specific `gh`, `git` and `lark-cli` shims and git configuration without changing `process.env`. A missing integration fails closed instead of falling back to the operator's account. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path and has the operator's OS permissions. Ordinary subprocess environments support explicit variable removal; the current PTY API accepts strings only. A bound terminal request fails closed if required ambient removals cannot be honored. The Worker model's tool set does not include terminal tools.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## Verification evidence

Workers can include `verification` in `orchestrator_report`: an optional tested `revision` (omit it when unknown), one to 50 `checks` (each with an acceptance `criterion`, `passed` / `failed` / `not_run` status, actual `method`, optional HTTP(S) `evidence` links and `notes`), and optional `unverified` items. The tool validates the snapshot, including nonempty criteria and methods and HTTP(S)-only evidence URLs; invalid verification is refused rather than saved as a pass. The work prompt asks for this snapshot on readiness and when meaningful check results change. It guides repair and rechecking, not a new approval gate.

Reports may also include `brief`: `conclusion` (one sentence, 1–80 characters), `blockers` and `next_steps` (each at most three nonempty items of 100 characters). The tool trims these strings and stores `next_steps` as `nextSteps`. Full technical detail remains in `summary` and verification fields. A brief that violates presentation limits is preserved verbatim in the full summary instead of shown compactly; the tool returns `brief_warning` while still saving the report and evidence. A brief is not a human-attention request; the existing `human_action` mechanism remains separate.

Each supplied snapshot is appended to the Ticket with its Assignment, report state, summary, optional brief and timestamp. A later report that omits verification does not erase or refresh older evidence. Existing Tickets and callers without verification remain supported; absence is never treated as a passed check. The SQLite Ticket record stores this optional history without a schema migration.

The Ticket page labels the last verification separately from the Ticket's current state and shows its brief first. Legacy summaries use a bounded verbatim preview with expansion to the original. Checks show counts and put failures and unperformed checks first; methods, notes and evidence expand per check. Passed checks with notes are marked as having limitations. Unverified items remain visible with expandable long text. Full revision and Assignment IDs live in collapsible technical details with copy actions; historical reports remain expandable, newest submission first even if timestamps tie or move backwards. These are **worker-reported observations**, not host-verified CI or human acceptance. The host does not compare the reported revision with the current branch head. After changes the worker must submit a new snapshot; an earlier snapshot is not proof about newer code.

The Router and owning Worker can read `ticket/<id>/verification` through `orchestrator_read`; it returns bounded text pages, newest snapshot first. Ticket details and result relays link to it without inlining the entire history.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket may follow its originating pull request when that PR belongs to its bound GitHub Source, once its Executor reports it. A newly opened PR must match the bound Source and repository, be opened by that environment's agent account from a branch in that repository (not a fork), and have a branch whose last path segment is the Ticket's short name. The Executor can report it, or the Source can associate it when exactly one matching Ticket is found. One PR can belong to only one open Ticket within that Source; equal PR numbers or branch names on other Sources do not collide. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [Authorization](authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

A live Ticket's GitHub Thread is checked on every poll; a Thread without one is checked at most every ten minutes, and human activity on it normally arrives through a notification as well. Each GitHub round asks in batched GraphQL calls, which draw on the account's separate GraphQL budget, which of its subscribed Threads and open-Ticket pull requests changed, then reads only those through REST; an unchanged Thread or pull request costs no REST read.

The same answer carries a pull request's update time, state, head commit and overall check result; an open Ticket's pull request, its conversation and its full CI snapshot are read only when one of them changed, and a check that finishes while the overall result is still pending is not reported until that result changes. A failed batch check falls back to reading every target on its own and is named in the Source's state rather than failing the poll by itself. The reasons for this read layer, and its cost, are in [the design note](../../.agents/notes/implemented/2026-11-27-github-batch-change-check.md).

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A GitHub rate limit is not a failed read. The Source stops the pass at once and waits until the reset GitHub reports — the `x-ratelimit-reset` of a response that carried it, `retry-after` for a secondary limit, and otherwise `gh api rate_limit`, which does not spend the primary budget — and its health says about how many minutes the next poll waits; the wait does not count towards the poll failures, and a minute is waited when no reset is available. A notifications response whose headers report no budget left ends the pass before its reads. The deployment check reports the same limit as its own setup problem rather than as a sign-in problem.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

Feishu chat and active-topic history recovery retries a read-only page twice, after 1 and 2 seconds, when the bot CLI reports a transport failure without an API error code (such as a reset connection, EOF or timeout). It repeats only that page with the same time range and page token; message ingestion, response validation and pagination checks are outside the retry. Cancellation interrupts the backoff. API errors, including missing permissions or chat membership, are not retried within the round. If recovery still fails, that chat keeps its cursor, other chats continue, and the history health entry reports the error. A later successful round advances the cursor and clears that entry; rounds wait one minute before starting again.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.

Related: [Subsystems](README.md), [the design](../design.md), [implementation status](../status.md).
