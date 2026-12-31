# Getting started

A **steer** coordinates a workspace and delegates bounded tasks to **workers**.
Factory records the task, tests, blockers and next step as a **checkpoint**.
Another steer can take over from that checkpoint when the coordinator hits a
provider limit or needs a fresh context.

## Quickstart in Paseo

Factory requires Paseo 0.23.0 or later. These installation commands are for a
Linux host with Node.js 22 or later, git and `flock`. GitHub scope discovery
uses the authenticated GitHub CLI. Turn on **Enable plugins** in **Settings →
Plugins** on the target host before installing.

### Install from source

Run on the host that runs Paseo.

```sh
clear
git clone https://github.com/Tomblarom/paseo-workspace-factory.git &&
  cd paseo-workspace-factory &&
  paseo plugin install "$PWD/plugin" &&
  paseo plugin ls workspace-factory
```

Paseo compiles the plugin when it loads. Update from the same checkout with
`git pull` followed by `paseo plugin reload workspace-factory`. Reload keeps
host settings. [Paseo plugin documentation](https://paseo.sh/docs/plugins)

### Install a built release

A maintainer can run `npm run build-snapshot` from the source checkout to create
a self-contained `workspace-factory-<hash12>` directory. Install the prepared
directory on the Paseo host.

```sh
clear
paseo plugin install /path/to/workspace-factory-0123456789ab &&
  paseo plugin ls workspace-factory
```

Paseo skips directory installs during `plugin update`. If you remove a
directory install before installing a newer one, record the values from
**Settings → Plugins → Factory** first. Removal deletes the plugin settings,
and reinstalling starts with defaults.
[Paseo settings persistence](https://paseo.sh/docs/plugins/reference.md#persisted-values)

### Register and use a workspace

1. Open a project workspace in Paseo. Open the Command Center with
   **Cmd/Ctrl+K** and select **Factory: open panel**.
2. Select **Register workspace**. If prompted, configure the GitHub owner and
   checkout root under **Host** and choose a Paseo profile under **Steer priority**.
   Choose the profile for the first steer and select **Register**.
3. Open the coordinator's chat from the Factory page and give it the task.
   The page shows the current work, items that need you, workers and standby
   steers. Ask the coordinator to save a `CHECKPOINT` at the end of its turn.
4. To prepare another coordinator, select **Create Steer**, review the selected
   profile and confirm. Use **Hand over** from the current coordinator when
   you want to pass control. Review the destination, context and checkpoint
   before confirming. [Provider limit walkthrough](workflow-provider-limit.md)

For **Create Steer**, `steer add`, and `worker start`, an explicit mode wins,
followed by the chosen Paseo profile’s mode. If the profile leaves the mode
unset, Paseo uses its provider default.

The Factory page shows the current work, workers and available steers. Open
Paseo's **Usage** for account usage, and **Settings** at the top of the panel for Factory controls.
The steer pill in the composer opens actions for the current agent, including
**Open Factory** and **Reset Steer**.

## Composer commands

Command results open in a dialog. Use `/factory help` for the live command list and `/factory help <command>`
for options. Common entry points include the following.

| To do this | Use |
| --- | --- |
| Inspect local work or all scopes | `/factory status`, `/factory scopes` |
| Preview enrollment or adopt a tab | `/factory plan`, `/factory plan --adopt B=<agent-id>`, then confirm |
| Save work and preview a handover | `/factory checkpoint --from-agent <id>`, `/factory switch --to B` |
| Read or resume saved work | `/factory resume --brief` to read, `/factory resume` in the steer tab to resume |
| Preview context renewal | `/factory fresh` or **Reset Steer** |
| Assign across scopes | `/factory assign <scope> --task "…"`, then confirm |
| Inspect workers, routes or quota | `/factory workers`, `/factory worker list`, `/factory quota` |
| Review maintenance | `/factory cleanup` for a report or `/factory drain` before a planned restart |

An omitted scope uses the current workspace where the command supports it.
When work is interrupted, start with the steer's composer pill or the
**Needs you** section. If a confirmation is refused, refresh and review the new
preview. [Configuration and CLI reference](configuration.md)
