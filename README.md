<p align="center">
  <img src="plugin/assets/icon.png" width="72" height="72" alt="">
</p>

<h1 align="center">Workspace Factory</h1>

<p align="center">
  <strong>Hand off coding work without replaying the chat.</strong><br>
  A Paseo plugin for coordinating workers and switching between models and accounts.
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#how-handoffs-work">How handoffs work</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

A provider hits its limit while two workers are still running. In Workspace
Factory, another coordinator picks up the task, test results, blockers and next
step from a saved checkpoint. The workers stay in their sessions, and their
next reports go to the active coordinator.

![Workspace Factory dashboard showing the controlling steer, two workers and a saved checkpoint in a sample workspace](plugin/assets/factory-dashboard.png)

## Quickstart

**Early preview** · On the Linux host running your
[Paseo](https://paseo.sh/) daemon, you need Paseo 0.17.1 or later, Node.js 22 or
later, Git, `flock`, and the GitHub CLI (`gh`) signed in.

1. In Paseo, open **Settings → Plugins** for the target host and enable plugins.
2. On that host, install the plugin from the checkout.

   ```sh
   clear
   git clone https://github.com/Tomblarom/paseo-workspace-factory.git &&
     cd paseo-workspace-factory &&
     paseo plugin install "$PWD/plugin" &&
     paseo plugin ls workspace-factory
   ```

3. Once the plugin shows `running`, open **Settings → Plugins → Workspace Factory**.
   Enter your GitHub owner and an absolute checkout root, then choose a profile
   for the first coordinator.
4. Open an existing project workspace in Paseo. In an agent tab, enter
   `/factory plan`, review the preview and confirm it in the Factory panel.
5. Enter `/factory status`, then give the active coordinator a task in its chat.

The [getting-started guide](docs/getting-started.md) walks through adding a second
coordinator, trying your first handoff and updating the plugin.

| Register a workspace | Confirm a handoff |
| --- | --- |
| <img src="plugin/assets/factory-register-workspace.png" width="390" alt="Registration dialog previews creating Steer A and making it the active coordinator"> | <img src="plugin/assets/factory-handoff.png" width="390" alt="Handoff dialog previews transferring control from Steer A to Steer B and sending the continuation brief"> |

## How handoffs work

Each enrolled workspace has one active coordinator, called a **steer**. The steer
delegates bounded tasks to workers and saves a short **checkpoint** in the
workspace. At handoff, the next steer gets a brief with that checkpoint, the Git
state and the worker register. The workers can keep running throughout the switch.

```mermaid
flowchart LR
    A["Active steer"] -->|Delegates| W["Workers"]
    A -->|Saves| C["Workspace checkpoint"]
    C -->|Handoff brief| B["Next steer"]
    W -->|Reports after handoff| B
```

| What you can do | Where to start |
| --- | --- |
| Hand over when a provider hits its limit. | Add a second steer with `/factory steer add B`, then preview a switch with `/factory switch --to B`. [Provider limit walkthrough](docs/workflow-provider-limit.md) |
| Resume after a restart or a long break. | Run `/factory resume --brief` to see the saved next step and worker state. [Context and recovery](docs/saving-context.md) |
| Choose worker models using the quota available on your host. | See usage windows with `/factory quota`. [Routing and quota settings](docs/configuration.md#quota-pools) |
| See which projects need attention. | Run `/factory scopes` for an overview. [Scopes, domains and hubs](docs/design/scopes-design.md) |

Paseo runs the agents and owns their sessions, worktrees and timelines. Factory
stores coordination state and supervises workers on the same daemon.

## Integrations and related projects

- [ZeroSub](https://github.com/kapybara-org/zerosub) adds account switching and
  account-level quota data. When available, Factory uses those readings to route
  work and follows continuation agents across account switches.
- [Paseo SLP](https://github.com/duongvm57/paseo-slp-plugin) inspired Factory's
  approach to worker briefs, review based on risk and tying results to the
  revision that was checked.

## Development

From the repository root, install the plugin's development dependencies and run
the checks.

```sh
clear
npm ci --prefix plugin &&
  npm run typecheck --prefix plugin &&
  npm test
```

[Plugin design](docs/design/plugin-design.md) ·
[Worker supervision](docs/design/supervision-design.md) ·
[Efficiency measurement plan](docs/design/efficiency-metrics.md) ·
[MIT license](LICENSE)
