# Workspace Factory architecture

Paseo owns workspaces, agent sessions, timelines, settings storage and native
operations. The Factory chooses eligible agents across models and accounts,
tracks which steer coordinates a scope, and carries the current work across
handoffs and interruptions. Provider harnesses manage the conversation context.

## Scopes, domains and hubs

A scope enrolls one existing Paseo workspace. Its kind is `github`, `dir`,
`workspace` or `hub`. A domain is an enrolled scope referenced by its children.
A hub can coordinate across the host. These relationships are metadata pointers.
A scope's steers are parent-free. Workers can have the steer as their native
parent and keep their identities when coordination passes to another steer.

Workspace metadata `wsf` records scope identity, active slot, holder binding,
epoch, previous holder and a queued switch. Live agent labels and titles resolve
slot membership. A guarded switch changes the authority for an epoch. A renamed,
closed or continued tab is resolved from current Paseo state before an effect.

## Handover and recovery

`wsf.checkpoint` holds task, tests, blockers and next step. `wsf.assignment` binds
the assigned work and report recipient. `wsf.workers` tracks helper tasks,
progress and reports. `wsf.agents` holds per-agent recovery and delivery state,
including prior sessions, actions and effect receipts. A brief combines the
checkpoint, open workers and relevant git state.

Enrollment, assignment, handover and replacement previews bind the intended
operation to live identities and state. Writes recheck the binding under the scope
lock. Durable actions and Paseo creation receipts let recovery reconcile work
after a restart or a lost response. The boot check and supervision hooks recover
interrupted turns and deferred reports. The drain marker and supervision pause
defer automation while retaining the queued work.

The permission hook denies worker questions before Paseo publishes them. The
worker register keeps the question and its options by request ID until the
active steer receives the wake. Other approvals stay pending in Paseo and wake
the steer with the request details. At startup Factory also checks already
pending requests. It uses Paseo's permission response API to deny pending worker
questions and includes the pending state in the wake if denial is unavailable.
If Factory cannot determine the role within the hook deadline, Paseo keeps the
request and Factory checks it again during supervision.

## Routing and usage

Factory host settings store profile references, steer, advisor and worker
priorities, routing strategy and quota thresholds. Paseo owns native profile
launch settings. Routing combines the live profiles and provider catalog,
provider usage and optional ZeroSub account evidence with role and privacy
checks. Advisors can give second opinions. Sensitive profiles need public
technical context that meets the admission checks.

## Plugin surfaces

The client entry registers the one-page workspace panel, composer commands and
pills, and settings. The server entry binds the same RPC contracts to handlers,
native hooks and subscriptions. At interactive agent open, the server attaches a small
native tool set for the Factory role and binds each invocation to the agent
and workspace. Live registration, role, privacy and worker ownership determine
whether Factory can expose or run a tool. The same RPC handlers enforce authority, freshness and privacy
for the composer, panel and tools. Hub and domain steers receive the coordinator
toolset. It resolves remote scopes from live Paseo state and requires the source
steer to be active. A confirmed assignment binds the preview to the requesting
tab, destination holder, epoch and checkpoint. Provider restrictions apply
through Paseo’s tool policy. [Agent tools](configuration.md#agent-tools)

Paseo hosts the settings documents. The Factory package also holds local plan
authorizations, journals, locks, boot markers and the optional efficiency ledger.
The ledger attributes sampled usage and completed work to the corresponding
agent and turn. [Testing](testing.md)

## Compatibility and open checks

Keep the readers for older settings, membership and recovery records while
upgrading live scopes. Inventory legacy slot presets, titles, labels and
unsettled records before retiring readers. Exercise all scope kinds, active
and vacant bindings, running workers, deferred delivery and repeated migration.
The isolated upgrade case verifies continuity through reload and rollback.
Older baselines can lose bulleted checkpoint lists when manual resume reparses
the latest reply after rollback. [Upgrade case](testing.md#update-after-simplification)

The remaining simplification candidates need usage or parity evidence. These
include cleanup and drain usage, advisor requests,
findings, knowledge-file and quota overrides, batching when debounce is zero,
legacy provider exceptions, and overlapping feed, sweep and supervision reads. Keep account-move and
renewal recovery until their native guarantees and persisted records have been
checked. Verify that native background work is excluded from incomplete-turn
reminders before removing any handling in that area. Keep write commands until
the equivalent UI can preview and verify them.
