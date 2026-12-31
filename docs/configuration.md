# Configuration

Open **Settings → Plugins → Factory** on the host that runs the workspace.
Values save through Paseo's settings store.

## Fields

| Setting | What it controls |
| --- | --- |
| **Host** | GitHub owner for fork discovery and visibility checks, and an absolute checkout root on the Paseo host |
| **Steer, worker and advisor priorities** | Ordered Paseo profile references and the optional sensitive marker |
| **Routing** | Routing strategy and the action to take when no steer is suitable |
| **Quota** | Window thresholds for warning and exhaustion, defaulting to 93% and 95% |
| **Idle agents** | Eligible providers and roles, cleanup mode, cost profile, idle and context thresholds, confirmation and daily cap |
| **Resume** | How long a steer counts as recently active for restart recovery |
| **Steer menu** | **Keep chat history** and the action after reset |
| **Chat and prompts** | Compact checkpoint display and the optional findings prompt for installations from a source checkout |

## Agent profiles

Choose **Open settings** in the Factory panel to reach the priority lists.
Create and edit profiles in **Paseo Settings → Agent profiles**. Add them
under the appropriate role and use the arrows to change their order. The
row menu lets you mark profiles **Sensitive** or remove them from a list.
Choose **Replace profile** on an unavailable row to keep its priority position.
A profile can serve both steers and workers. Advisor profiles are reserved for
that role. Muse profiles are sensitive by default. Provider-level safety checks
also apply when another profile of that provider is sensitive.

Factory reads Paseo on each routing operation and saves references by ID. A
rename takes effect automatically. A deleted or incomplete profile stays in its
list with an explanation and is skipped. A profile needs a name, provider and
model. If the Paseo catalog cannot be read, native references are unavailable.
Factory can still read legacy routes. When a sensitivity marker cannot be
resolved during an outage, private routing waits for provider evidence.
Mode and thinking are optional. Factory checks selected values against the
live provider catalog. For example, Copilot's Claude models need
the thinking option unset. Existing tabs use their own live agent settings.

Use `/factory worker list` and `/factory steer list` to inspect routing.
The steer tools `factory_worker` and `factory_steer_add` accept a native ID or
name in `profile`. Use `id:<id>` to resolve duplicate names or a name that
matches another profile’s ID. An explicit selection reports why that profile
cannot start. To report a failure, pass the returned selector in `failed` and
the provider error in `reason` on the next `factory_worker` call. Use
`legacy:<name>` for a legacy profile still used in a priority list or slot
preset. A deleted native profile remains unresolved even if a legacy profile
has the same name.

Factory passes the selected mode, thinking, system prompt and provider options
to Paseo when creating an agent. The provider controls how it applies them.
Paseo folds older feature values into the provider options and gives the
current options precedence. For a native profile with no mode or thinking
value, Paseo chooses the default. Steers and advisors get their Factory system
instructions appended. Workers get their Factory instructions in the initial
task. Profile notes, icons and colors belong to the Paseo editor. Handover
uses the target steer's open session and includes the current worker route in
the brief.

### Upgrade and rollback

Before upgrading, keep the previous plugin package and copy
`plugin-settings/workspace-factory/factory-config.json` from your Paseo daemon
home to a separate backup. The default daemon home is `~/.paseo`. Use the
actual daemon home if it was set by `--home` or `PASEO_HOME`. Close Factory
settings before copying so no edit is in flight.

Upgrade the plugin and inspect the three priorities. Existing priority
entries and legacy slot presets still work, and running scopes and agents keep
their state. The unused bulk-setup fields `prepare` and `initialActive` are
removed from the current settings. Create profiles in Paseo, add them to the
Factory priority lists and remove the legacy rows when you have replacements. Factory
does not write or copy Paseo profiles. Existing account pins on legacy routes
remain readable during the transition. Native profiles use current account
routing, and an individual steer launch can still request an account.

Rollback requires the pre-upgrade `factory-config.json` backup because the
previous plugin version cannot read v5 settings. Disable Workspace Factory,
restore the backup in its original location, then install the previous
package or restore the previous directory files and enable the plugin.

## Scopes

Open the workspace natively before enrolling it. Use **Register workspace**
for the current workspace or `/factory plan` for explicit options. Confirm the
preview in Factory or use `/factory apply <hash>`. Enrollment adopts the
existing workspace, sets Factory metadata and may create its first steer.
The same confirmed plan can recover completed steps after a failure.

| Kind | Address or option | Default ID |
| --- | --- | --- |
| GitHub | `/factory plan owner/repo`, with an existing checkout and Main workspace | `owner/repo` |
| Local directory | `/factory plan --local <absolute-path>` | Folder name |
| Worktree workspace | `/factory plan workspace:<id>` or the worktree directory | `<parent>@<branch>` when available, otherwise folder name |
| Hub | `/factory plan --hub <path-or-workspace-id>` | `hub` |

An exact scope ID, workspace ID or absolute path resolves an existing scope.
A unique project or folder name also works. Use a workspace ID or full path
to disambiguate. Use `--name <id>` to set the ID at enrollment. For a GitHub
scope use `--main workspace:<id>` to choose an existing worktree as its main
workspace. For a hub there can be only one live scope per host. A domain
relationship is set on a child with `/factory plan <scope> --domain <id>` and
cleared with `--domain ""`. [Scope architecture](architecture.md#scopes-domains-and-hubs)

Use `--adopt B=<agent-id>` to adopt a steer. If the proposed steer has a parent,
the preview requires `--detach` before adopting it. Use
`--adopt-worker <agent-id>[@<slot>]` to register a helper in its existing tab.
A hub or domain can assign work to a member scope with
`/factory assign <scope> --task "…"`, then confirm the preview.

## Resume brief

`/factory resume --brief` shows the saved task and workers. In a steer tab,
`/factory resume` can save the checkpoint, renew context where supported and
deliver a continuation brief. Resuming an eligible standby can make it the
coordinator. A steer or worker can use `factory_resume` for its own brief.
Open the worker’s tab and use `/factory resume` or the Factory panel to recover
an interrupted worker.

Use the composer pill or the Factory panel to review interrupted work. The
brief includes the saved task, next step, blockers, relevant git state and
worker progress. [Context and recovery](saving-context.md)

## Steer menu

A steer pill shows its context state and opens its actions. The active steer
offers individual **Handover** destinations with context and routing facts.
**Activate Steer** restores the active title marker on the coordinator or
requests control from a standby. **Copy current brief** copies the saved work,
and **Open Factory** opens the panel alongside the chat.

**Reset Steer** previews the effect and may rewind the live tab when a usable
user message exists and **Keep chat history** is off. A replacement needs
confirmation to archive the outgoing tab and is blocked while agents remain
attached to it. The reset setting `afterReset` chooses between continuing,
staging the brief in the composer, and waiting. If the composer is unavailable,
the brief remains staged in Factory.

## Advisors and privacy

An advisor profile is for second opinions. Advisor steers answer explicit
questions and cannot coordinate a scope. Sensitive profiles receive sanitized
technical context for public work. Creation and adoption checks require verified
public repository visibility and delivery checks also evaluate the brief.
[Agent instructions](steer-instructions.md#advisor-policy)

## Quota pools

Open **Usage** for current account and context information. Use `/factory quota`
or **Diagnostics → Quota** for the quota report. `status` and `resume --brief`
show available quota facts for their steers. When ZeroSub is enabled, Factory
reads its account windows where available. Unbound routes can use an
unambiguous provider pool. Stale or missing reports are shown as such.
[Routing and usage](architecture.md#routing-and-usage)

## Diagnostics and maintenance

The `factory-supervision` host settings document holds the automation switch,
wake cadence, watchdog and stale thresholds. The workspace panel exposes its
pause control.

- **Pause Factory** defers automation. Select **Resume Factory** to allow it to
  continue with the queued work.
- `/factory cleanup` shows candidate scratch agents or workspaces, missing
  directories and redundant or empty projects, with an inventory of what
  archiving or deletion would affect. Review the report and use Paseo's native
  archive or delete action if appropriate.
- `/factory drain [--timeout 10m]` waits for Factory agents before a planned
  restart. If the wait times out, it marks the remaining turns as interrupted.
  Restart the daemon separately when ready.

## Agent tools

Paseo attaches seven tools to a scope steer, nine to a hub or domain
coordinator, and one to a worker. Advisors and
unrelated chats use their existing Paseo tools. The Factory panel shows a
warning when Paseo disables a Factory agent’s tools. Enable tools for the
provider in Paseo or use the Factory panel and composer yourself.

| Former terminal command | Agent tool or human action |
| --- | --- |
| `status`, `workers` | `factory_status` in the steer’s scope or **Factory → Activity** |
| `status --domain`, `scopes` | `/factory scopes` and the Factory panel |
| `resume` | `factory_resume` for your own brief, or `/factory resume` in the recipient’s tab |
| `checkpoint` | `factory_checkpoint` or `/factory checkpoint` |
| `switch` | Preview with `factory_handover`, then repeat with the same target and `confirm`, or use **Handover** in the Factory panel |
| `assign` | Preview and confirm `factory_assign` within the active steer’s scope, or use `/factory assign` in the composer |
| `worker pick`, `worker start` | `factory_worker` without or with a task |
| `worker list`, `steer add` | `/factory worker list` for priority order, `factory_steer_add` or **Add Steer** for creation |
| `plan --adopt … --detach` | `/factory plan`; confirm the plan in Paseo |
| `workers --prune`, `--help` | Manual register pruning removed. Composer help is available under `/factory`. |

A handover requested by the current steer during its turn can wait for that
turn's verified checkpoint and idle state. Use `factory_status` to check the
queue or confirm the new active holder. A standby that takes over its own
slot receives its continuation brief as the tool result.

### Coordinating from another project

Enroll the other project as a hub with `/factory plan --hub workspace:<id>`
and confirm the plan. To keep an existing coordinator tab, title it `Steer A`
and include `--adopt A=<agent-id>` in the plan. A domain can instead coordinate
its child scopes. Paseo attaches the coordinator toolset to the enrolled
steers when they open. Remote operations require the source to be the active
coordinator. Remote worker creation uses the destination's active steer as its
parent. A regular outside chat can draft a task for you to confirm in the
composer with `/factory assign <scope> --task "…"`.

| Coordinator's previous command | Tool in the coordinator tab |
| --- | --- |
| `status <scope> [--json]` | `factory_status` with `scope` and optional `json: true` |
| `workers <scope>`, `scopes`, `status --domain` | `factory_workers` with `scope`, or `factory_scopes` with optional `domain` |
| `worker pick/list/start <scope>` | `factory_worker` with `scope`, then `profile`, `list: true` or `task` as needed |
| `assign <scope> --to <slot> --expect-epoch <n>`, `assign --confirm <hash>` | `factory_assign` with `scope`, `task`, `to` and `expectEpoch`, then call again with only `confirm`. The receipt belongs to the requesting tab and can be used once. |
| `checkpoint <scope> --from-agent <id>` | `factory_checkpoint` with `scope` and `fromAgent` pointing to the active steer |
| `resume <scope> [--agent <id>] [--apply]` | `factory_resume` with `scope`, optional `agent`, and `resume: true` to continue an interrupted worker |
| `switch <scope> --to <slot>` or `--to-agent <id>` | `factory_handover` with `scope` and either `to` or `agent`, then repeat with `confirm` from the preview |
| `steer add <scope>` | `factory_steer_add` with `scope` and the desired `slot` and route |

For worker start and steer creation, pass a profile or `model` in
`provider/model` format. A model ID can contain slashes. For example,
`demo-local/demo-local/some-model` selects provider `demo-local` and model
`demo-local/some-model`.

When starting a worker, optionally pass `account` with its ZeroSub account ID
or a unique case-insensitive label. Choose a worker route for the same provider.
Factory verifies the account and pins it on creation. Omitting `account` keeps
automatic account selection.

### Tool rollout for running scopes

Keep the CLI-bearing build until every returning tab has successfully called its required Factory tools on its intended provider route, or its provider session has closed for a controlled reopen. A required tool disabled by provider policy blocks CLI removal for that route. Transfer its work to a verified tab or to a human in the Factory panel before cutover.

1. The native-profile build can ship independently. Run the Codex
   `dev/demo/acceptance tools-real` case and the cross-scope
   `dev/demo/acceptance scripted x` case on dedicated Paseo 0.23.0 daemons.
   Verify tool delivery for the production coordinator's Claude route on an
   isolated daemon, then walk through every operation in the coordinator
   table from its own tab. Keep the live CLI-bearing build until every
   replacement is verified. Back up the current plugin and settings as
   described under [Upgrade and rollback](#upgrade-and-rollback).
2. Pause Factory supervision. Save a checkpoint for each active steer,
   let turns and provider-owned background jobs finish, and resolve pending
   handovers and assignment confirmations. Enroll the authorized outside coordinator while its CLI still
   works. Record which project scopes it must reach.
3. Replace the whole installed plugin directory with the tool-enabled transitional build
   `7de3cab` and run `paseo plugin reload workspace-factory` against that
   daemon. This build still ships the terminal entry point. Send a short
   instruction in each returning tab to use Factory tools. Verify
   `factory_status` from the steer and `factory_resume` from the worker on
   the routes used by those tabs. Check the Factory panel for restrictions.
   This transitional build checks the base tools. The coordinator toolset
   must already have passed the separate demo in step 1. This transitional
   build alone cannot establish coordinator readiness for CLI removal.
4. At another idle boundary, replace that directory with the plugin-only build
   and reload again. Paseo can refresh a live MCP tool list on its next access.
   The next prompt after the turn and background work finish reopens a session
   whose launch instructions or tools changed. Tell returning agents to use
   the tools and update obsolete terminal instructions in managed projects.
   Verify the nine tools in the Claude coordinator tab before unpausing. If
   the coordinator cannot use a required tool, roll back while paused. For
   other routes that cannot use their tools, use the panel. Unpause once
   each continuing route has a working procedure. If a steer needs to start
   workers and its provider cannot use the tools, hand over to a tool-enabled
   standby before removing the old package. For any returning tab with no
   verified tool call, save its checkpoint and verify the provider session is
   closed before replacing the CLI-bearing build. Hold supervision, schedules and ordinary prompts
   while opening it for a tool probe. Verify its registration and, for workers,
   the native owner link. If the probe fails, restore the CLI-bearing package
   while the work remains paused.
5. To roll back, pause again and wait for an idle boundary. Disable the
   plugin, restore the previous package and its matching settings backup,
   then enable it. Restore the pre-v5 settings for the original build.
   The previous package restores the terminal entry point. Use a short prompt
   with the matching instructions in each returning tab before unpausing.
