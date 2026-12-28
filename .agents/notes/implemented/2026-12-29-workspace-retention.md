# Per-environment workspace retention

Status: implemented (2026-12-29)

## Context

Every Ticket gets a directory under its environment's root, and nothing removed it. A coding environment wants that: a person's later message resumes work in the same checkout. A high-volume environment, such as one that triages alerts in lightweight scratch directories that link to a shared knowledge base, gathers one directory per alert and fills the disk. The operator asked for automatic cleanup that changes nothing for existing environments. The behavior is described in [Workspace retention](../../../docs/subsystems/execution.md#workspace-retention); this note records why it looks the way it does.

## Decision

- **An optional per-environment TTL.** `retentionHours` on `environment:<id>`, a whole number from 1 to 87600 or `null`. The default is `null`, which keeps directories forever.
- **Operational, not execution identity.** `executionIdentity(config)` in `src/app/environments.ts` strips `retentionHours` before the snapshot is stored and hashed. Existing revisions stay byte for byte the same (pinned in `tests/environments.spec.ts` with hashes captured before the change), and a retention edit never changes a revision, a routing revision or a revision state directory. The sweep reads the current setting, so it applies to Tickets that ended before it was set. This helper is also the seam for later non-identity fields.
- **The Executor owns the sweep.** DshExecutor already writes the preparation markers, so it also removes directories and replaces each marker with a removal record. One writer per state is kept, and a preparation can wait for a removal of its own Ticket.
- **Markers define the candidates.** The directories with a preparation marker are exactly the ones this host prepared and has not removed. That keeps the scan bounded without a new index, and leaves alone partial directories from failed preparation and legacy markers that this version never verified.
- **Built-in safe removal, not an operator command.** Node's `rm` uses `lstat`, so links are removed and never followed, and a link in the directory's place is unlinked. A linked git worktree is first removed by `git worktree remove --force` under the pinned environment, so the clone forgets it. The directory must be the Ticket's entry directly inside the snapshot root. Its realpath must match the canonical path recorded at preparation, which catches a root swapped for a link elsewhere.
- **Resume re-prepares.** A removed directory looks like a missing one, which preparation already handles by running the pinned prepare command again. The worker is told through `workspace_note`.
- **Quiet by default.** No environment with retention means no marker read and no file touched. The `workspaces` health entry appears only after a directory has failed three sweeps in a row.

## Alternatives considered

- **Hash `retentionHours` into the snapshot**, like `prepare`. Rejected for two reasons. A schema default would have changed every existing revision on upgrade, giving every in-flight Eval one `environmentSelectionStale` and new revision state directories. And a TTL edit would pin to new Tickets only, while the operator's goal is reclaiming disk now.
- **An operator-defined `cleanup` command.** Flexible, but it puts arbitrary shell commands in the deletion path, still needs every containment and liveness check around it, and needs a retry-safety story of its own. Deferred until a real environment needs more than directory removal.
- **Scan every ended Ticket.** Ended Tickets are never pruned (see [Persistence](../../../docs/subsystems/persistence.md)), so the scan would grow without bound. Markers already name exactly the directories that still exist.
- **Refuse to resume a Ticket whose directory was removed.** Simpler to explain, but it breaks the design's promise that a person's message on a Ticket's Thread continues it. Re-preparation reuses a path that is already tested.
- **Run the sweep from Passes.** Passes run every two seconds for intake and effects. Deletion needs the Executor's knowledge of live workers, slots and stops, and markers have a single writer.

## Consequences and cost

- A prepare command that cannot repeat, such as `git worktree add -b` for an existing branch, fails a resumed Ticket. Operators must enable retention only where preparation is safe to repeat. Unpushed changes in a removed directory are gone.
- Branches of removed worktrees, worker Sessions, revision state directories and database records stay. Removal records and markers of environments without retention still accumulate in `kv`.
- Preparation markers written before this change have no canonical path and are checked by path only.
- The checks are default-path guardrails in a trusted single-user deployment (D24 in [Implementation status](../../../docs/status.md)), not protection against a process that races a swap in between the check and the removal.
- Revisit if an environment needs custom teardown (an operator cleanup command), if database growth matters too, or if retention must be pinned per Ticket.

## Links

- `src/executor/retention.ts`, `src/executor/dsh.ts`, `src/app/environments.ts`, `src/policy.ts`, `src/limits.ts`, `src/kv.ts`, `src/app/runtime.ts`, `src/app/views/tickets.ts`, `src/client/execution.tsx`, `src/client/ticket.tsx`, `src/client/locales.ts`
- `tests/retention.spec.ts`, `tests/execution-environments.spec.ts` (`workspace retention`), `tests/environments.spec.ts`, `tests/runtime.spec.ts`, `tests/panel-execution.spec.tsx`, `tests/model-surface.spec.ts`
- [Execution](../../../docs/subsystems/execution.md#workspace-retention), [Configuration](../../../docs/subsystems/configuration.md), [Persistence](../../../docs/subsystems/persistence.md), [Architecture](../../../docs/architecture.md)
