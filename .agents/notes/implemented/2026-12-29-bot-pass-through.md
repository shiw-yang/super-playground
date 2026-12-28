# Bot and CI pass-through on a Ticket's own Thread

Status: implemented (2026-12-29)

## Context

The D12 obligation in [the design](../../../docs/design.md#32-event-driven-intake-and-routing-article-3) says that later events on a Thread owned by a Worker go to that Worker "without the Router spending a model decision on them". Before this change, fan-out already delivered every message on a subscribed Thread to its Tickets. However, only a person's message on a Ticket's own Thread skipped Eval. `followupOwners` returned no owner for a message no person wrote, so every bot or CI message was also queued for Eval on its Thread. A listed bot, and CI where the admission table admits it, then spent a Router assessment. An alert bot or a busy CI run on a Ticket's pull request could spend one Router assessment per batch while the Ticket's Executor already had the message. [Implementation status](../../../docs/status.md#design-obligations) recorded D12 as partial for this reason.

## Decision

`followupOwners` (`src/core/model.ts`) decides owners for every Trigger. A bot's or CI's message is owned by the live Tickets it reached on their own Threads that did not hand it back. It is never owned by an ended Ticket, since it resumes none. It has no owner once an Eval took it, which covers records an earlier version assessed and messages the main Session attached after their Eval, with no migration. The other machinery stays the same and now applies to these messages:

- Intake skips Eval.
- The main Session's routing is refused with `workerDecides`, except a stop.
- A hand-back by the last owner sends the message to Eval.
- `markUnrelated` hands back the bot messages on that Thread.
- A Ticket that ends releases the bot messages its Executor did not read.

Nothing that depends on a person changes. A bot's message still never clears an Attention, never lifts `waitsForPerson`, never resumes an ended Ticket and never creates a Mandate. Messages on Threads followed only for context still go to Eval. `followupNotice` (`src/app/notices.ts`) relays only a person's message, so a stream of automated messages does not wake the main Session. The panel offers no requeue for a bot's message. Fan-out is unchanged: it does not consult the bot list, as before.

## Alternatives considered

- **Gate fan-out by the Source's bot list.** This would stop unlisted bots from reaching Executors. It would also cut off senderless CI results and `[bot]` reviewer comments, which the team prompts rely on. Delivery grants no authority, so the bot list remains an Eval admission rule, not a delivery rule.
- **A separate predicate used only by Intake.** Smaller, but a bot's message could then never be handed back, and the messages a Ticket left unread at its end would be lost instead of reaching Eval.
- **Relay every passed-through bot message to the main Session as a follow-up notice.** This would keep the Router's view of every event, but it costs a Router turn per message. That is the cost D12 removes.
- **A policy setting to turn pass-through on.** D12 is an obligation, not an option, and a new setting would change `policyVersion` for every deployment.

## Consequences and cost

- The main Session no longer hears of a bot's or CI's message on a live Ticket's own Thread. It learns of it only through the Executor's reports or by reading the Thread. [Implementation status](../../../docs/status.md#design-obligations) records this under D13.
- A storm of new top-level alert messages still forms new, unowned Threads, so those messages still go to Eval. Pass-through helps only inside Threads a Ticket owns.
- When a Ticket ends, the bot messages its Executor did not read go to Eval together, one batch per Thread. This is at most the assessment cost of the earlier behavior.
- The main Session can no longer attach an owned bot message elsewhere until its owners hand it back.
- Revisit if the main Session needs a coalesced view of automated traffic on owned Threads, or if fan-out itself should consult the bot list.

## Links

- `src/core/model.ts` (`followupOwners`), `src/core/intake.ts`, `src/core/part.ts`, `src/core/tickets.ts`, `src/app/notices.ts`, `src/app/tools/executor.ts`, `prompts/work.md`, `prompts/subscriptions.md`
- `tests/core-engine.spec.ts` (`bot and CI pass-through`), `tests/runtime.spec.ts`, `tests/views.spec.ts`, `tests/panel-trigger.spec.tsx`
- [Authorization](../../../docs/subsystems/authorization.md#subscriptions-continuing-existing-work), [Architecture](../../../docs/architecture.md)
