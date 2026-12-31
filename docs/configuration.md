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

| Former terminal command and options | Factory replacement |
| --- | --- |
| `plan [scope] --adopt slot=id --detach [--source-checkpoint scope] [--json]` | Same enrollment flags in `/factory plan`, then confirm with `/factory apply <hash>`. Paseo displays the plan. |
| `status [scope] [--json]` | `factory_status` with `json: true` for JSON. A coordinator can pass `scope`. The composer has `/factory status [scope]`. |
| `status --domain [domain] [--json]`, `scopes [--json]` | `factory_scopes` in the coordinator tab, with optional `domain` to show the domain and its child scopes. `/factory scopes` displays all registered scopes. |
| `resume [scope] [--agent id] [--json]` | `factory_resume` for your own brief. A coordinator can pass `scope` and `agent` for another tab. The composer has `/factory resume --brief [--agent id]`. |
| `resume [scope] --agent worker --apply [--json]` | A coordinator uses `factory_resume` with `scope`, `agent`, and `resume: true`. A human can use `/factory resume --agent <worker-id>` and confirm recovery in Paseo. |
| `checkpoint [scope] --task text [--test text]… [--blocker text]… [--next text]` | `factory_checkpoint` with `task`, `tests` and `blockers` arrays, and `next`, or the same flags in `/factory checkpoint`. |
| `checkpoint [scope] --from-agent id [--next text]`, `--from-steer slot` | `factory_checkpoint` with `fromAgent` or `fromSteer` and optional `next`. Tool writes require the selected steer to be active. A coordinator can pass `scope`. |
| `switch` with a scope, `--to slot` or `--to-agent id`, `--language` (`en` or `de`), and `--apply` | Preview with `factory_handover` using `to` or `agent` and optional `language`. Repeat the same options with `confirm` to apply. A coordinator can pass `scope`. The Factory panel offers **Handover**. |
| `switch --no-send`, `--wait`, `--notify-previous` | The panel can stage the handoff for review. Check completion with `factory_status` and send any separate notification in Paseo. The tool returns without waiting for a reply. |
| `assign <scope> --task text [--to slot] [--test text]… [--blocker text]… [--next text] [--expect-epoch n] [--no-send]` | `factory_assign` with `scope`, `task`, `to`, `tests`, `blockers`, `next`, `expectEpoch`, and `send: false` to record without delivery. Humans can preview and confirm `/factory assign`. |
| `assign --confirm hash [--json]`, `assign --apply`, `--report-to id` | Repeat `factory_assign` with only `confirm`. The preview always precedes application. Factory sends the report back to the requesting tab when it differs from the recipient. |
| `workers [scope] [--json]` | `factory_workers` for coordinators, `factory_status` for an individual scope, or `/factory workers [scope]` and **Factory → Activity**. |
| `workers --prune [--apply] [--json]` | Manual register pruning is retired. Archive the agent in Paseo to use Factory's normal cleanup and reporting lifecycle. |
| `worker pick [scope] [--profile name-or-id] [--failed profile --reason text] [--json]` | `factory_worker` without `task`. Pass `profile` to select, or `failed` and `reason` to record a failed route. The tool reports the route and profile selector. |
| `worker list [scope] [--json]` | `factory_worker` with `list: true`, or `/factory worker list [scope]`. |
| `worker start` with a scope, `--task`, `--profile` or `--model`, `--thinking`, `--mode`, `--title`, `--apply`, and `--json` | `factory_worker` with `task` and optional `profile` or `model`, `thinking`, `mode`, and `title`. Use `dryRun: true` to preview. A coordinator can pass `scope`. |
| `steer add` with a scope, `--slot`, `--model` or `--profile`, `--thinking`, `--mode`, `--apply`, and `--json` | `factory_steer_add` with `slot`, `model` or `profile`, `thinking`, `mode`, and optional `dryRun: true`. A coordinator can pass `scope`. **Add Steer** and `/factory steer add` offer a human preview. Map the old `--spec` spelling to `model` or `profile`. |
| `help`, `--help`, `-h` | `/factory help` or `/factory help <command>`. |

Except for status, the tool replacements return model-readable text. Resolve
automated consumers of the former CLI JSON formats before removing the CLI
package.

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

Use `factory_scopes` to verify the hub or domain can see the intended
destinations. Close and reopen an idle tab if it was open before enrollment or
before adding the first child scope. Its scope and role determine the toolset
when Paseo opens the session.

For worker start and steer creation, pass a profile or `model` in
`provider/model` format. A model ID can contain slashes. For example,
`demo-local/demo-local/some-model` selects provider `demo-local` and model
`demo-local/some-model`.

When starting a worker, optionally pass `account` with its ZeroSub account ID
or a unique case-insensitive label. Choose a worker route for the same provider.
Factory verifies the account and pins it on creation. Omitting `account` keeps
automatic account selection.

### Tool rollout for running scopes

Keep the CLI-bearing build until every returning tab has successfully called its required Factory tools on its intended provider route, or the tab is ready for a controlled idle reopen with the previous package available for rollback.
A required tool disabled by provider policy blocks CLI removal for that route.
Transfer its work to a verified tab or to a human in the Factory panel before cutover.

1. Run the isolated Sol, Claude, scripted coordinator, and upgrade checks
   in [Testing](testing.md#native-agent-tools). Back up the current
   CLI-bearing plugin and matching settings as described under
   [Upgrade and rollback](#upgrade-and-rollback).
2. In every enrolled workspace, record the returning steers and workers,
   their provider tool settings, active holder, epoch and worker owner.
   Finish in-flight turns and provider-owned work. Save checkpoints,
   settle pending handovers and assignments, and pause supervision and other
   scheduled prompts. Enroll the outside coordinator as a hub or domain
   while the old package is installed. Record the scopes it should reach.
3. At the idle boundary, install the candidate and reload the plugin.
   Paseo refreshes attachment definitions on the next MCP access and reopens
   a stale provider session on the next safe idle prompt when its launch
   contract changed. Send one probe per returning tab. In a steer tab, verify
   `factory_status` and `factory_resume`. In a worker tab, verify
   `factory_resume`, the worker’s assignment and its owner. Confirm the
   outside coordinator sees the expected scopes and workers. A tab with
   provider-owned work, pending permissions, or disabled tools requires
   explicit resolution before regular work resumes.
4. If the idle probe returns without its required tools, verify the provider's
   tool settings and trace the reopen. Reopen the idle session natively and
   repeat the probe. For Claude, give the current tool instruction in the
   first resumed message. Paseo 0.23.0 uses Claude's saved prompt snapshot
   when the append is unchanged and requests a fresh prompt for a changed
   append. Review any native permission prompt under the tab's current
   policy and check the Factory panel for unavailable tools.
5. Roll back while paused if any continuing route fails its probe and has
   no verified alternative. Disable the candidate, restore the original
   directory and matching settings backup, and enable the original plugin.
   Check its health, workspace registrations, epochs, checkpoints and
   pending reports. Reopen idle returning tabs with the previous instructions.
   The original package provides the CLI during recovery. On success, resume
   supervision and scheduled work after the new tool calls succeed.
